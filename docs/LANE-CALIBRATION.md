# Lane Calibration & Speed Estimation

## Why manual calibration

`LaneMangement.pt` is a COCO **object detector** (vehicles, animals…), not a lane-segmentation model, so lane geometry cannot be inferred from it. Lanes are drawn by an operator on the camera's real frame; the screen overlays where the detector actually found vehicles (`vehiclePositions`) as a guide.

## Calibration record (`camera_calibrations`, versioned)

```
{ cameraId, version, status: CALIBRATED,
  lanes: [{ laneId, direction (N,S,E,W,NE,NW,SE,SW,IN,OUT), polygon: [[x,y]…] normalized 0..1, roadId? }],
  groundPlane?: { imagePoints: 4 × [x,y] normalized, worldPoints: 4 × [east_m, north_m] },
  calibratedBy, calibratedAt, notes }
```

- **Occupancy:** Σ area(vehicle box ∩ lane polygon) / area(polygon) via Sutherland–Hodgman clipping.
- **Capacity:** calibrated lane count × 133 PCU/km/lane × visible length (from the ground plane, else 60 m).
- **Ground plane:** a homography (DLT, 4 points) maps image → metres; degenerate points are rejected.
- Uncalibrated cameras keep the default image-half zones and say so (`zones: default (uncalibrated)`).

API: `GET/PUT/DELETE /api/city/cameras/:id/calibration` (PUT/DELETE admin, audited). UI: `/camera-setup.html`.

## Speed estimation

```
VIDEO / LIVE stream → /track-clip (AI service): consecutive frames over one connection
 → CCTV detector per frame → greedy IoU track linking (IoU ≥ 0.3) → bottom-centre per frame
 → (Node) homography → ground metres → net displacement / Δt → km/h per track
 → median over tracks → estimatedSpeed, speedConfidence, trackingDuration, source
```

| Condition | Result |
|---|---|
| REPLAY source | UNKNOWN — independent stills, no motion |
| no metric ground plane | UNKNOWN — "camera has no metric ground-plane calibration" |
| no track ≥ 4 frames over ≥ 0.8 s | UNKNOWN with frames/tracks seen |
| estimate older than 3 min | UNKNOWN (stale) |

`speedConfidence` = mean per-track evidence (points/10 × duration/2 s × speed consistency) × min(1, tracks/3). A tracked median below 10 km/h with ≥ 2 vehicles emits a CCTV `speed_drop` event into sensor fusion.

## Validation

Synthetic ground truth (test harness): a real car crop moving 80 px/s over a 0.1 m/px calibrated plane (true 28.8 km/h). `/track-clip` + estimator measured **28.7 km/h (0.3 % error)** directly and **28.8 km/h** through the city brain's speed loop. Without calibration the same tracks return UNKNOWN.

Limitation: CPU inference makes tracking slow (~3 s per frame with the 334 MB CCTV model); the loop processes one eligible camera per `SPEED_INTERVAL_MS` (default 60 s).
