# AI Modules – Integration Guide

## Folder structure (additions)

```
traffic-backend/
├── server.js                 # existing
├── ai_bridge.js              # Node bridge to Python (new)
├── ai_models/
│   ├── __init__.py
│   ├── config.py             # paths, thresholds, lane polygons
│   ├── detection.py          # YOLOv8 + lane count + density/congestion
│   ├── tracking.py           # SORT-style tracker (swap for DeepSORT)
│   ├── prediction.py         # LSTM flow prediction
│   ├── run_ai_bridge.py      # stdin/stdout JSON for Node
│   ├── requirements.txt
│   ├── weights/              # optional: yolov8n.pt, lstm_flow.pt
│   └── INTEGRATION.md        # this file
```

## Python setup

```bash
cd traffic-backend
python -m venv venv
# Windows: venv\Scripts\activate
# Linux/Mac: source venv/bin/activate
pip install -r ai_models/requirements.txt
# First run downloads YOLOv8 weights (yolov8n.pt) automatically
```

## Example function calls (Node → Python)

### 1. Detection on a saved frame (e.g. from CCTV snapshot)

```js
const aiBridge = require('./ai_bridge');

// Option A: frame file path (e.g. after saving a snapshot from camera)
const cam = { id: 'cam1', name: 'North - Junction A', lat: 28.6239, lng: 77.2090 };
aiBridge.runDetect('cam1', {
  framePath: '/tmp/cam1_snapshot.jpg',
  lat: cam.lat,
  lng: cam.lng,
}).then(result => {
  // result.lanes, result.priority_vehicles, result.congestion_segment match API shape
  console.log(result.lanes);
  console.log(result.priority_vehicles);
  console.log(result.density, result.congestion_level);
}).catch(err => console.error(err));
```

### 2. Detection with base64 frame (e.g. from buffer)

```js
const frameBase64 = buffer.toString('base64');
aiBridge.runDetect('cam1', { frameBase64, lat: 28.62, lng: 77.21 }).then(console.log);
```

### 3. Tracking (after you have detections)

```js
const detections = [
  { bbox: [100, 200, 180, 280], class_name: 'car', confidence: 0.9 },
];
aiBridge.runTrack('cam1', detections).then(result => {
  console.log(result.tracks); // [{ track_id, bbox, class_name, confidence, hits }]
});
```

### 4. LSTM prediction (GPS/historical series)

```js
aiBridge.runPredict('cam1').then(result => {
  console.log(result.flow_prediction, result.congestion_forecast);
});
// With explicit history (e.g. last N density values)
aiBridge.runPredict('R1', [0.2, 0.3, 0.5, 0.4, 0.6]).then(console.log);
```

### 5. Append density for LSTM history

```js
aiBridge.appendHistory('cam1', 0.45).then(() => {});
```

## Plugging into existing backend routes (no API change)

Keep `/api/ai/combined`, `/api/ai/lanes`, `/api/ai/priority`, `/api/ai/congestion` as they are. Optionally **merge** AI output into the in-memory `laneStatus`, `priorityVehicles`, `congestionSegments` when you have a real frame:

```js
// At top of server.js
const aiBridge = require('./ai_bridge');

// Example: when you have a frame path for a camera (e.g. from periodic snapshot)
async function updateAiFromFrame(cameraId, framePath) {
  if (!aiBridge.isAvailable()) return;
  const cam = CAMERAS.find(c => c.id === cameraId);
  try {
    const result = await aiBridge.runDetect(cameraId, {
      framePath,
      lat: cam?.lat,
      lng: cam?.lng,
    });
    if (result.lanes && laneStatus[cameraId]) {
      laneStatus[cameraId].lanes = result.lanes;
      laneStatus[cameraId].updatedAt = result.updatedAt;
    }
    if (result.priority_vehicles?.length) {
      priorityVehicles.push(...result.priority_vehicles);
    }
    if (result.congestion_segment) {
      const idx = congestionSegments.findIndex(s => s.id === result.congestion_segment.id);
      if (idx >= 0) congestionSegments[idx] = result.congestion_segment;
      else congestionSegments.push(result.congestion_segment);
    }
  } catch (e) {
    console.error('AI detect error', e);
  }
}
// Call from a cron/setInterval when you capture frames, or from /api/camera/:id/frame handler
```

## Minimal API response shapes (for dashboard)

Existing routes stay unchanged. AI bridge returns objects that **match** these shapes so you can assign directly:

| Route / usage | Shape (unchanged) |
|---------------|-------------------|
| `GET /api/ai/lanes` | `{ lanes: [{ junctionId, name, lanes: [{ id, direction, state, occupancy, suggested }], updatedAt }] }` |
| `GET /api/ai/priority` | `{ vehicles: [{ id, type, lat, lng, heading, priority, cameraId }] }` |
| `GET /api/ai/congestion` | `{ segments: [{ id, name, lat1, lng1, lat2, lng2, level, suggestion }] }` |
| `GET /api/ai/combined` | `{ timestamp, lanes, priorityVehicles, congestion, summary: { openLanes, priorityCount, avgCongestion, reliability } }` |

Detection result from Python already provides:
- `lanes` → one element per camera (use for `laneStatus[cameraId]`)
- `priority_vehicles` → list for `priorityVehicles`
- `congestion_segment` → one segment for `congestionSegments`

Prediction result (optional new field if you extend dashboard later):
- `{ flow_prediction: number[], congestion_forecast: number, segment_id: string }`

No frontend redesign required; only ensure the dashboard keeps consuming `lanes`, `priorityVehicles`, `congestion`, and `summary` as it does today.

## Agentic AI layer (`traffic_agent.js`)

Added on top of YOLO + combined state (does not replace detection):

| Route | Shape |
|-------|--------|
| `GET /api/ai/decisions` | `{ trafficLevel, decision, recommendation, emergency, decisions[], panel[] }` |
| `GET /api/ai/combined` | Same as before **plus** `agent`, `decisions`, `panel` |
| `POST /api/ai/decisions` | Merge custom YOLO payload into agent reasoning |

YOLO results from `/detect-json` are cached per camera and fed into agents automatically.
