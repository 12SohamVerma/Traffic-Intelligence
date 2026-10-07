# Simulation

`city/simulation.js` — deterministic what-if engine. `POST /api/city/simulate` (alias `/api/simulation/run`); every result carries `label: "SIMULATION"` and is stored in `simulation_results` (`GET /api/city/simulate/history`).

## Model

Each observed road i: demand Dᵢ = observed PCU in view, capacity Cᵢ = jam PCU in view.
`tᵢ = t0ᵢ · (1 + 0.15 · (Dᵢ/Cᵢ)⁴)` (BPR) over a 300 m link at free speed (OSM maxspeed or class default).

Metrics: mean v/c, roads over capacity, travel-time index Σt/Σt0, delay index Σ D·(t − t0).

## Scenarios

| type | params | effect |
|---|---|---|
| close_road | cameraId | capacity → 0; demand redistributed by inverse distance to open roads ≤ 1.5 km |
| incident | cameraId, lanesBlocked | capacity × HCM 2010 Exh. 10-17 factor (e.g. 1 of 2 lanes → 0.35) |
| surge | percent, cameraId? | demand × (1 + p/100) |
| signal_strategy | cameraId, greenRatio | capacity × g/0.45 (cross street not modelled) |
| diversion | fromCameraId, toCameraId, share | move demand share |
| ambulance | lat, lng, hospitalId \| destination | corridor dry run (no corridor created) |

Without observed roads the engine returns 409 *No live data available* unless `baselineOverride` (declared inputs) is supplied. Identical inputs always give identical outputs (unit-tested).

## Extension

A traffic simulator (e.g. SUMO) can replace `runNetwork` behind the same request/response contract.
