# Phase 11 — Real City Intelligence Brain

**Branch:** `ui-redesign` · **Base:** `checkpoint-phase-9-complete` + uncommitted Phase 10  
**Status:** implemented and verified, **not committed**  
**Audit of simulated data:** [PHASE-11-REAL-DATA-AUDIT.md](PHASE-11-REAL-DATA-AUDIT.md)

---

## Summary

The platform previously drew lanes, congestion, emergency vehicles, animal alerts, CCTV overlays, closures and forecasts from hard-coded values and `Math.random()`. Phase 11 removes all of it and builds an evidence-driven pipeline:

```
OBSERVE → FUSE → UNDERSTAND → PREDICT → EXPLAIN → SIMULATE → OPTIMIZE → DECIDE → RESPOND → LEARN
observer   events   world model  holt-linear root cause BPR/HCM   routing  coordinator corridors outcomes
```

Every number carries provenance (`live`, `replay`, `operator`, `gps`, `predicted`, `simulation`) and a source chain. Missing data is `null` and the UI shows **No live data available**.

---

## Architecture

```mermaid
flowchart LR
  subgraph Sensors
    CCTV["Replay frames / RTSP"]
    GPS["GPS reports"]
    OP["Operator reports"]
    OSM["OpenStreetMap roads + hospitals"]
  end
  subgraph Flask["Flask YOLO"]
    C["CCTVLAST.pt vehicles/persons"]
    L["LaneMangement.pt COCO (animal scan)"]
  end
  CCTV --> OBS["city/observer.js"]
  OBS --> C & L
  C & L --> PIPE["congestion_pipeline.js PCU · density · lanes"]
  PIPE --> EV["event_model.js correlation"]
  GPS --> EV
  OP --> EV
  PIPE --> WM["world_model.js"]
  EV --> WM
  OSM --> WM
  PIPE --> PRED["prediction_service.js"]
  WM --> RC["root_cause.js WHY"]
  PRED --> RC
  WM --> RT["routing_engine.js"]
  WM --> SIM["simulation.js"]
  WM --> COR["emergency_corridor.js"]
  WM --> AG["8 agents → coordinator (+correlate, conflicts, safety, simulate, rank, outcomes)"]
  RC --> LLM["traffic_llm.explainEvidence (number-checked)"]
```

## Files

| Area | Files |
|------|-------|
| City brain (new) | `traffic-backend/city/` — `geo.js`, `osm_provider.js`, `event_model.js`, `congestion_pipeline.js`, `prediction_service.js`, `world_model.js`, `root_cause.js`, `routing_engine.js`, `emergency_corridor.js`, `simulation.js`, `observer.js`, `voice_intents.js`, `city_brain.js`, `routes.js`, `tests/city_brain.test.js` |
| Agents | `agents/agent_types.js` (evidence contract), `agents/coordinator_pipeline.js` (new), routing / emergency / prediction / incident / traffic-control agents, `multi_agent_coordinator.js`, `traffic_agent.js` |
| Backend | `server.js` (simulators removed, brain wired), `database.js` (3 tables), `traffic_llm.js` (`explainEvidence`), `ai_api.py` (class names, image size), `ai_models/prediction.py` (`model_trained`) |
| Frontend (new) | `css/city-brain.css`, `js/why-panel.js`, `js/twin-brain.js`, `js/data-state-badge.js` |
| Frontend (changed) | `api-client.js` (`TMSApi.city`, fabricated place names removed), `digital-twin.js` (layer hooks), `city-map.js` (strategies, real incidents), `voice-operations.js`, `cctv-preserved.js`, `ai-operations-center.js`, pages: twin, City Map, AI Command Center, AI Operations Center, dashboard, CCTV |
| Branding | "NEXUS Command" → "Traffic Intelligence" (`nav.js` shared header, `login.html`, `traffic-dashboard.html`) |

## Methods (all deterministic)

| Stage | Method |
|-------|--------|
| Vehicle load | PCU per IRC:106 (car 1, two-wheeler/bicycle 0.5, bus/truck 3) |
| Capacity | lanes (OSM `lanes` tag, else class default) × 133 PCU/km/lane × 60 m view; floored by observed p95 PCU after 30 frames |
| Congestion | 0.6·density + 0.4·max lane occupancy (default, uncalibrated lane zones) → free / moderate / heavy / severe |
| Correlation | same family, ≤ 350 m, ≤ 15 min; confidence = noisy-OR across **distinct** sources; ≥ 3 sources bumps severity |
| Prediction | Holt linear smoothing over 1-min buckets; needs ≥ 6 min history; never forecasts beyond observed span |
| Delay | BPR t0·(1 + 0.15·(v/c)⁴) |
| Incident capacity | HCM 2010 Exh. 10-17 factors |
| Corridor | Webster uniform delay (C = 90 s, g/C = 0.45) vs residual queue max(0, PCU/lane × 2.0 s − 15 s pre-clear lead) |
| Routing | OSRM alternatives (+ OSRM via-point detours when OSRM returns one route) + BPR delay with forecast at ETA |

## APIs added (`/api/city/*`)

`state`, `status`, `entities/:id`, `nearby`, `hospitals`, `vehicles`, `vehicles/:id/position`†, `events` (GET/POST†), `events/:id`, `events/:id/affected-roads`, `events/:id/resolve`†, `congestion`, `congestion/:id`, `predict`, `predict/:id`, `why/road/:id`, `why/event/:id`, `why/corridor/:id`, `why/decision`, `route`, `route/strategies`, `simulate`, `simulate/scenarios`, `corridors` (GET/POST†), `corridors/:id`, `corridors/:id/{approve,activate,complete,cancel}`†, `cameras/:id/frame.jpg`, `voice`.  
† operator/admin only. Socket.IO events added: `city_event`, `city_observation`, `city_vehicle`, `corridor_update`. Existing `/api/ai/*`, `/api/route/*`, `animal_alert`, `combined_frame` keep their shapes.

## Verification

| Suite | Result |
|-------|--------|
| `node city/tests/city_brain.test.js` (correlation, PCU/density, prediction refusal, determinism, root cause, corridor state machine, coordinator conflicts/safety, voice safety) | 12/12 |
| Legacy regression (auth, RBAC, SQLite, monitoring, AI, OSRM, YOLO ×4, Socket.IO, pages, security) | 46/46 |
| City regression (state, pipeline, no fake PV1/R1/rc1, correlation of YOLO + GPS, WHY, routing, simulation, corridor lifecycle + RBAC, voice, camera frame) | 50/50 |
| Headless Chrome: 9 pages + twin modes, simulation, WHY, emergency dock, City Map strategy routing, voice | no page errors (only `favicon.ico` 404) |
| Live run | 6/6 roads observed (REPLAY), 67 OSM hospitals, OSM geometry for 6 cameras, YOLO+GPS fused into one event (confidence 0.88), corridor DETECTED→…→COMPLETED on GPS arrival, `signalsChanged:false` throughout |

## Known limitations

- **No live cameras:** observations are YOLO on recorded dataset frames, labelled REPLAY. Frames are unrelated stills, so trends and forecasts reflect the replay sequence, not real temporal traffic.
- **Speed is not observable** from single frames (`speedKmh: null`); speed evidence comes only from GPS reports.
- **Lane zones are uncalibrated** image halves; camera field-of-view length (60 m) is an assumption, partly corrected by p95 calibration.
- **No model detects emergency vehicles**; they exist only when reported by GPS/operator.
- **No signal-controller integration:** corridors and signal actions are RECOMMENDATION only; `registerController()` is the extension point.
- OSM `amenity=hospital` includes clinics; places tagged `emergency=no` are excluded, others are not verified.
- Cross-street impact of corridors is not quantified (cross flows unobserved).
- Outcome tracking measures observed change after a recommendation — not causal effect.
- Cameras are 600 m+ apart and scattered; many routes cross no monitored road (then reasoning says so).
- Emergency "pick on map" can be intercepted by clicks on road lines.
- Public OSRM / Overpass servers are rate-limited; OSM data is cached on disk (`city/cache/`).
