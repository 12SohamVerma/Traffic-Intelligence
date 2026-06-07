# Traffic Management Backend

Backend for the **AI-powered traffic control** app: lane management, priority vehicles, multimodal routing, congestion, **unlimited multi-stop routes with optimization**, CCTV, and animal crossing alerts.

## How we beat Google Maps limitations

| Google Maps limitation | Our solution |
|------------------------|-------------|
| 10-stop limit | **Unlimited stops** (up to 50) via `POST /api/route/multi` |
| No route optimization | **Optimize order** via `POST /api/route/optimize` (greedy TSP) |
| Offline only driving | **Offline-ready** app + service worker; all modes cacheable |
| Outdated data | **Data freshness** API; we own the pipeline (road closures, lanes) |
| Traffic gaps on low-volume roads | AI lane + congestion endpoints; plug in real sensors |
| Limited custom pins | **Unlimited pins** in frontend; export/import JSON |
| No scraping/caching | **We own the stack** — cache tiles and data as needed |
| URL length limits | **POST** for multi-stop; no URL length limit |
| No offline apps | **Service worker** caches app + tiles for offline use |
| Vehicle/embedded restrictions | **No policy** — use in-dashboard or any embedded context |
| Privacy / data collection | **Minimal** — location only when you submit; optional backend |

## Features

- **REST API**: cameras list, submit/read GPS location
- **Live CCTV**: 6 cameras (360° coverage), frame endpoint for each
- **Animal crossing alerts**: simulated detection, broadcast via Socket.io
- **Serves frontend** from `../traffic-public`

## Run

```bash
cd traffic-backend
npm install
npm start
```

Then open **http://localhost:3000** in the browser.

## API

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/cameras` | List all CCTV cameras (id, name, lat, lng) |
| POST | `/api/location` | Submit GPS `{ lat, lng, accuracy? }` |
| GET | `/api/location?userId=user` | Get latest submitted location |
| GET | `/api/camera/:id/frame` | Live CCTV frame (placeholder; replace with real stream) |
| GET | `/api/health` | Health check |

## Real-time (Socket.io)

- **Emit** `location` with `{ lat, lng, accuracy }` to send GPS.
- **On** `animal_alert`: `{ cameraId, cameraName, lat, lng, animal, message, timestamp }` when an animal crossing is detected.

## Replace with real CCTV

Point the frontend to real camera streams (RTSP/HTTP) or replace `/api/camera/:id/frame` with a proxy to your camera API or ML pipeline that returns frames.
