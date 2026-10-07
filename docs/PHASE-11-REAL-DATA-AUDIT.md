# Phase 11 — Step 1: Real Data Audit

**Branch:** `ui-redesign` · **Base:** `checkpoint-phase-9-complete` + uncommitted Phase 10  
**Scope:** every operational value that is simulated, hard-coded or fabricated, before any Phase 11 change.

---

## What is actually real today

| Source | Real? | Notes |
|--------|-------|-------|
| YOLO inference (`ai_api.py`) | **Yes** | Real models on real images. Images are dataset frames (CCTV / lane / satellite folders), i.e. **recorded replay**, not live street video. No RTSP camera is configured. |
| CCTV model classes | Real | `bicycle, bus, car, motorbike, person` — **no ambulance / police class** |
| Lane model classes | Real | COCO-80 — includes `dog, cat, cow, horse, sheep, bird, …` → **animal detection is genuinely possible** |
| Satellite models | Real | `car` only |
| OSRM routing | Real | Public router, real road graph |
| Operator GPS (`POST /api/location`, socket `location`) | Real | Browser geolocation |
| Camera inventory (`CAMERAS`) | Configuration | 6 positions near Connaught Place, Delhi. No stream URLs, so no live video. Treated as deployment config, not as observations. |
| Hospitals, road network, intersections | **None** | No dataset exists in the repo. |

---

## Simulated / fabricated sources

| # | Data | File · function / line | Current source | Replacement strategy |
|---|------|------------------------|----------------|----------------------|
| 1 | Ambulance `PV1` + police `PV2` | `server.js` `priorityVehicles` const (~L720) | Hard-coded objects | Removed. Emergency vehicles only from **GPS reports** (`POST /api/city/vehicles/:id/position`) or **operator reports**. No model can detect them. Empty list → `No live data available`. |
| 2 | Vehicle positions drift | `server.js` 3 s `setInterval` (~L1149) | `Math.random()` jitter on PV1/PV2 lat/lng | Removed. Positions only change when a GPS report arrives. |
| 3 | Congestion levels | `server.js` `congestionSegments` const + 3 s random walk (~L1146) | 3 fictional segments ("Ring Road N", "Highway E") with random-walk levels | Removed. Per-camera road segments; level computed from YOLO vehicle count / capacity with history and confidence (`city/congestion_pipeline.js`). Road names from OSRM `nearest`. |
| 4 | Lane status / occupancy | `server.js` `laneStatus` init + random walk (~L704, L1140) | Constant lanes, random occupancy | Removed. Occupancy derived from detection bounding boxes intersected with lane polygons (`ai_models/config.py` `DEFAULT_LANES`). No detection → lanes reported with `occupancy: null`. |
| 5 | Animal alerts | `server.js` `simulateAnimalDetection` (~L1212) every 25–45 s | Random animal at random camera, persisted to SQLite as real | Removed. Alerts only from **lane-model COCO animal detections** (class `bird…giraffe`, conf ≥ 0.5). Existing simulated rows in SQLite are no longer loaded as live alerts. |
| 6 | CCTV YOLO overlay | `server.js` `/api/camera/:id/frame` `randomDetections()` | Random boxes labelled "LIVE" | Replaced: no camera stream → honest "No live feed configured" frame; real stream → no fake boxes. Real annotated frames remain at `/detect-image`. |
| 7 | "LSTM" forecasts | `server.js` `refreshPredictions` → `prediction.py` `predict_flow` | **Untrained** LSTM (no weights file), zero-padded history (no CSV) → arbitrary output shown as HIGH/LOW forecast | Replaced by `city/prediction_service.js`: trend model over **observed** history, refuses to forecast with insufficient history; pluggable interface for a trained model. Python LSTM only used if trained weights exist. |
| 8 | Data freshness | `server.js` `/api/data-freshness` | Returns `new Date()` for every feed — always "fresh" | Report actual last-observation timestamps; `null` when never observed. |
| 9 | Road closure `rc1` | `server.js` `roadClosures` const | Fictional "Main St (Block 2)" construction | Removed. Closures only from operator reports (`POST /api/city/events`, type `road_closure`). |
| 10 | `summary.reliability: 'high'` | `server.js` `getCombinedFrame`, `getAgentInput` | Constant | Computed from observation coverage and freshness. |
| 11 | `avgCongestion` | same | Mean of random levels | Mean of observed segment levels; `null` when none. |
| 12 | Emergency state / "Activate emergency signal clearance" | `traffic_agent.js` `emergencyPriorityAgent`, agents | Driven by hard-coded PV1 | Driven by real emergency reports only; corridor actions are **recommendation / simulation** (no signal controller exists). |
| 13 | RL fallback green time | `server.js` `refreshAdvancedAi` | `20 + avg*25` from random congestion | Uses observed congestion; `null` input → no recommendation. RL remains **experimental**. |
| 14 | LLM template narrative | `traffic_llm.js` | Grounded in whatever the frame contains — currently the fake data above | Unchanged code; becomes grounded once inputs are real. |
| 15 | City Map stats cycling | `city-map.js` ~L405 `congestion[i % len]` | Assigns segments to cameras by index | Use per-camera segment from the pipeline. |

Cosmetic randomness that is **not** operational data (kept): particle speeds in `ai-operations-center.js` / `three-particles.js`, DOM id fallbacks (`Math.random()` in element ids), RL ε-greedy exploration.

---

## Replacement principles

1. Every value carries **provenance**: `live` (RTSP/GPS now), `replay` (YOLO on recorded dataset frames), `operator` (manual report), `derived`, `predicted`, `simulated`.
2. Replay is never labelled LIVE in the UI.
3. Missing data → `null` / empty array → UI shows **No live data available**.
4. Forecasts and simulations are deterministic and state their method and inputs.
5. Safety-critical actions (signal changes, corridors) are recommendation/simulation only; no controller integration exists.
