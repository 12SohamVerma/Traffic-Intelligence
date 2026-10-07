# Sensor Fusion

Status: **IMPLEMENTED** for the sources that exist in this deployment (CCTV/YOLO, lane AI, satellite uploads,
routing, operator reports). GPS probe data is **NOT AVAILABLE** (no feed is integrated); the branch exists but stays empty.

## Model

`traffic-backend/city/event_model.js`

- Every observation becomes an **atomic event** (`OBS-…`) with source, provenance, confidence, evidence.
- Atomic events of the same family within distance/time windows are correlated into a **correlated event** (`EVT-…`).
- Combined confidence = **noisy-OR over distinct sources** (`1 − Π(1 − cᵢ)`, best observation per source), so
  repeated frames from one camera cannot inflate confidence; independent sources can.
- Lifecycle: `active` → operator states `INVESTIGATING` / `MITIGATING` / `RESOLVED` (operator-owned events are not auto-resolved); unattended events auto-resolve after inactivity. Observations of the same type and entity within 5 min refresh one atomic event instead of creating duplicates.
- Provenance of a correlated event: `live` if any member is live, else `operator`, else the first member's.

## Evidence graph

`GET /api/city/events/:id/evidence-graph` (`CityBrain.evidenceGraph`)

Returns member observations grouped into independent branches:
`cctv`, `lane`, `satellite`, `route`, `gps`, `operator`, plus `historical` (previous DB events of the same type
within 400 m). The summary lists which branches are present and the historical recurrence count.
The Why panel renders this as an "Evidence graph" tree for any event.

## New fused signals in Stage 13

- **Vehicle slowdown** — a measured speed (calibrated camera, see `LANE-CALIBRATION.md`) below 50 % of free speed
  becomes root cause `vehicle_slowdown` and a `speed_drop` event. Replay/uncalibrated cameras never produce it.
- **Route delay** — when a planned route crosses a monitored road with predicted delay ≥ 60 s, a `route_delay`
  event (source `routing`, provenance `predicted`) is emitted.
- **Satellite hotspots** — see `SATELLITE-INTELLIGENCE.md`; fused only if the capture is ≤ 30 min old.
