# Traffic Intelligence — City Operating System

*The AI brain for a moving city.* An evidence-driven traffic intelligence platform that observes the road network, fuses sensor evidence, predicts congestion, explains causes, simulates interventions and keeps a human operator in control of every safety-critical action.

**Branch:** `ui-redesign` (`main` is untouched). Checkpoints are tagged `checkpoint-phase-*`.

---

## Problem

Navigation apps optimise one driver's trip. Traffic operators need the opposite view: what is happening across the network, why, what happens next, what to do, and what that action would change — with evidence they can audit, and without automated systems quietly touching signals.

## Solution

A city operating system built around one loop:

```
OBSERVE → FUSE → UNDERSTAND → PREDICT → EXPLAIN → SIMULATE → OPTIMIZE → DECIDE → RESPOND → LEARN
```

Every number on screen carries its provenance (`LIVE`, `REPLAY`, `OPERATOR`, `GPS`, `PREDICTED`, `SIMULATION`) and a source chain. When data does not exist the interface says **No live data available** instead of inventing it.

## Architecture

```
Browser (City Command · Digital Twin · City Map · AI Command/Ops · CCTV SOC · Satellite · Logs)
   │ REST (+ domain aliases)  ·  Socket.IO push (combined_frame, city_event, corridor_update, city_observation)
nginx (rate limits, headers, WebSocket)                              [docker compose]
   │
Node / Express ── city brain (traffic-backend/city/)
   │   observer → perception → congestion pipeline → event fusion → world model
   │   prediction · root cause (WHY) · routing · simulation · green corridor · knowledge (RAG) · voice
   │   8 specialist agents → coordinator (correlate, conflicts, safety, simulate, rank, outcome)
   │   SQLite (users, sessions, audit, events, detections, observations, corridors, simulations…)
   │ HTTP
Flask ai_api.py ── YOLO: CCTVLAST.pt (vehicles/persons) · LaneMangement.pt (COCO, animal scan) · Statellite_*.pt
External: OSRM (routing) · OpenStreetMap Overpass (roads, hospitals) · Nominatim (place names) · optional OpenAI/Gemini/Ollama
```

Details: [docs/MASTER-ARCHITECTURE.md](docs/MASTER-ARCHITECTURE.md) · audit: [docs/MASTER-ARCHITECTURE-AUDIT.md](docs/MASTER-ARCHITECTURE-AUDIT.md)

## Capabilities

| Area | What it does | Doc |
|---|---|---|
| **AI brain** | Agents propose; the coordinator correlates, resolves conflicts, safety-checks, simulates, ranks and logs; outcomes are tracked | [AI-BRAIN](docs/AI-BRAIN.md) |
| **Data fusion** | Observations within 350 m / 15 min merge into one `EVT-YYYY-XXXXXX` event; confidence is noisy-OR over distinct sources | [DATA-FUSION](docs/DATA-FUSION.md) |
| **World model** | Roads (OSM geometry, lanes), intersections, lanes, cameras, GPS vehicles, hospitals, incidents, place hierarchy | [CITY-WORLD-MODEL](docs/CITY-WORLD-MODEL.md) |
| **CCTV / lane / satellite** | Real YOLO inference; per-camera frames, counts, detections feed; animal alerts only from real COCO detections | [MASTER-ARCHITECTURE](docs/MASTER-ARCHITECTURE.md) |
| **Traffic state & prediction** | PCU (IRC:106), density vs lane capacity, FREE…SEVERE/UNKNOWN; forecasts +5/15/30/60 min with probability and confidence from residual error | [AI-BRAIN](docs/AI-BRAIN.md) |
| **WHY engine** | Primary/contributing causes with evidence, prediction, confidence and actions — on roads, events, routes, corridors, decisions | [AI-BRAIN](docs/AI-BRAIN.md) |
| **Dynamic routing** | Fastest, shortest, low-congestion, safest, emergency, alternate — with written reasoning | [ROUTING](docs/ROUTING.md) |
| **Green corridor** | Ambulance → hospital → route → intersections → simulation → safety → operator approval; recommendation mode only | [EMERGENCY-GREEN-CORRIDOR](docs/EMERGENCY-GREEN-CORRIDOR.md) |
| **Digital twin** | LIVE / PREDICTED / SIMULATION modes, WHY everywhere, emergency and what-if docks, deep links | [DIGITAL-TWIN](docs/DIGITAL-TWIN.md) |
| **Simulation** | Deterministic BPR + HCM what-ifs: close road, incident, surge, signal strategy, diversion, ambulance | [SIMULATION](docs/SIMULATION.md) |
| **Voice** | "Where am I", "Why is traffic bad here", "Show camera 3", "Find the fastest hospital route", policy questions; unsafe commands refused | [AI-BRAIN](docs/AI-BRAIN.md) |
| **Security** | JWT/RBAC, helmet, rate limits, CORS, no DB/source download, model allowlist, audit log, no secrets in images | [SECURITY](docs/SECURITY.md) |

## Quick start

### Docker (recommended)

```bash
cp .env.example .env            # set JWT_SECRET (≥ 32 random chars)
docker compose up -d --wait
# open http://localhost:8080  → login → City Command
```

Model weights (`traffic-backend/ai_models/*.pt`) and replay frames (`CCTV/valid/images`, …) must exist on the host; they are mounted read-only. See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

### Local

```powershell
# Flask AI (:5000)
cd traffic-backend; ..\.venv\Scripts\python.exe ai_api.py
# Node (:3000)
cd traffic-backend; npm ci; $env:JWT_SECRET="dev-secret-at-least-32-characters-long"; node server.js
```

Default seeded accounts on an empty database: `admin/admin123`, `operator/operator123`, `viewer/viewer123` — **change before any real deployment**.

## Demo script

1. Log in as `operator` → **City Command**: city health, AI brain (situation → prediction → decision → why → simulation), events.
2. Click a red road → **WHY**. Press **Ctrl+K**, search `nearest hospital` or `camera 3`.
3. **Simulation** tab → close a road → baseline vs scenario (labelled SIMULATION).
4. **Digital Twin** → *Emergency* → pick an ambulance position → *Plan corridor* → review safety checks → **Approve** → *Publish plan* (no signal is changed).
5. Voice panel: "Why is traffic bad here?", "Show ambulance corridor", "What is the procedure for a green corridor?".
6. Report an accident (operator) and watch it correlate with camera evidence into one EVT event; move it through INVESTIGATING → RESOLVED.

## Tests

```bash
cd traffic-backend
node city/tests/city_brain.test.js                         # 19 unit tests, no network (CI)
BASE_URL=http://127.0.0.1:8080 node tests/integration.test.js   # 82 end-to-end checks against a running stack
```

See [docs/TESTING.md](docs/TESTING.md) and [docs/API.md](docs/API.md).

## Limitations (honest)

- **No live sensors are connected.** Camera observations are YOLO inference on recorded dataset frames and are labelled **REPLAY**. Set `RTSP_CAM1…6` to switch a camera to LIVE.
- Speed is not observable from single frames; lane zones are uncalibrated; camera view length (60 m) is an assumption corrected by observed-p95 calibration.
- No model detects ambulances/police/fire — emergency vehicles exist only from GPS/operator reports.
- **No traffic-signal controller integration**: corridors and signal strategies are recommendations/simulations; the system never reports a signal change without controller confirmation.
- Forecasts need ≥ 6 minutes of contiguous history; replay frames are independent stills, so trends reflect the replay sequence, not real traffic dynamics.
- Shipped knowledge-base documents describe platform behaviour only; replace with city-approved SOPs.
- Public OSRM/Overpass/Nominatim services are rate-limited; OSM data includes some mis-tagged "hospitals".

## Future work

Live RTSP onboarding and lane-zone calibration · a signal-controller adapter (`EmergencyCorridorService.registerController`) · a trained temporal forecaster via `PredictionService.registerModel` · SUMO behind the simulation interface · tracking-based speed estimation · city-approved SOP corpus for RAG.
