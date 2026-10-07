# Master Architecture Audit — Traffic Intelligence → AURA City OS

**Branch:** `ui-redesign` (main untouched) · **Date:** 2026-10-07  
**Scope:** whole repository, after Phases 1–11. Detailed sub-audits: [PHASE-11-REAL-DATA-AUDIT.md](PHASE-11-REAL-DATA-AUDIT.md), [PHASE-10-DOCKER-HARDENING-REPORT.md](PHASE-10-DOCKER-HARDENING-REPORT.md), [PHASE-11-CITY-BRAIN-REPORT.md](PHASE-11-CITY-BRAIN-REPORT.md).

---

## 1. Current architecture

```
Browser (9 HTML pages, vanilla JS, Leaflet, Globe.gl, Three.js r128)
   │  REST + Socket.IO (combined_frame 2 s, city_event, corridor_update, animal_alert)
nginx :80 (rate limits, headers, WS)        [Docker]
   │
Node/Express :3000  server.js + city/ + agents/ + SQLite (database.js)
   │  HTTP (PYTHON_AI_DETECT_URL)
Flask :5000  ai_api.py — YOLO (3 families, 6 weight files), bridge endpoints (track/predict/llm/langchain/rl)
External: OSRM public router, Overpass (OSM roads/hospitals), Nominatim (reverse geocode), optional OpenAI/Gemini/Ollama
```

## 2. Existing capabilities (verified working)

| Capability | Where | State |
|---|---|---|
| Auth: JWT cookie, bcrypt, RBAC admin/operator/viewer, audit log | `server.js`, `database.js` | Real |
| YOLO CCTV / lane (COCO) / satellite + selectable satellite model | `ai_api.py`, `ai_models/` | Real (dataset frames) |
| Observation pipeline, correlation, world model, prediction, WHY, routing strategies, simulation, green corridor | `traffic-backend/city/` | Real logic; inputs are REPLAY frames + GPS/operator reports |
| 8-agent coordinator + policy veto + correlate/conflict/safety/simulate/rank/outcome | `agents/`, `multi_agent_coordinator.js` | Real |
| OSRM single / multi-stop / optimize routing | `server.js /api/route/*` | Real |
| Voice (spatial intents + city intents) | `voice-operations.js`, `city/voice_intents.js` | Real |
| Digital Twin LIVE/PREDICTED/SIMULATION, WHY panel, Emergency dock | `digital-twin.js`, `twin-brain.js`, `why-panel.js` | Real backend state |
| Monitoring (Flask probe, bridge metrics, logs, agent snapshot) | `monitoring.js` | Real |
| Docker (nginx/node/flask, non-root, health-gated, volume, model mounts) | `Dockerfile*`, `docker-compose.yml` | Verified |
| CI: syntax, Python compile, page presence | `.github/workflows/ci.yml` | Partial |

## 3. Existing models

| File | Classes | Used for |
|---|---|---|
| `CCTVLAST.pt` (= `CCTVOB.pt`, byte-identical) | bicycle, bus, car, motorbike, person | vehicle/person detection, congestion |
| `LaneMangement.pt` | COCO-80 | lane feed + **animal scan** |
| `Statellite_best.pt` (= `Statellite_car_detection_best.pt`), `Statellite_last.pt` | car | satellite counting |
| LSTM (`prediction.py`) | — | **untrained** (no weights); output ignored unless `model_trained` |
| RL Q-table (`rl_signal.py`) | — | experimental |
| No model detects ambulance/police/fire, accidents, or speed | | |

## 4. Existing APIs
`/api/{login,logout,me,auth/profile,config}`, `/api/cameras`, `/api/location`, `/api/camera/:id/frame`, `/api/health`, `/api/monitoring/*`, `/detect`, `/detect-json`, `/detect-image`, `/api/ai/{combined,decisions,reasoning,multi-agent,rl-signal,voice,lanes,priority,congestion}`, `/api/route/{:profile,multi,optimize}`, `/api/data-freshness`, `/api/road-closures`, `/api/city/*` (Phase 11, see report).

## 5–6. Frontend / backend
Frontend: static multi-page app, shared design tokens (`theme.css`), `nav.js` shell, per-page controllers, no build step. Backend: single Express process; city brain modular under `city/`; agents modular under `agents/`; SQLite via `sqlite3`.

## 7. Existing AI
YOLO perception; deterministic fusion/prediction/simulation; template + provider LLM explanation with number guard; LangChain optional; RL experimental.

## 8. Weaknesses
- No live sensors (REPLAY only); speed unobservable; lane zones uncalibrated.
- Coordinator runs every 2 s on every poll/emit; agent memory writes are high-volume.
- `server.js` is still a 1 200-line module; API namespaces not split (`/api/city/*` vs requested `/api/traffic/*` …).
- Frontend polls (4–5 s) alongside Socket.IO pushes.
- Flask uses the Werkzeug dev server; CPU inference.
- No RAG / document store; no policy corpus in repo.
- No real signal-controller adapter.
- CI does not run unit tests, Docker build, or security checks.

## 9. Technical debt
Unused `traffic-backend/Dockerfile*` drafts; `traffic-public/backups/`; duplicated model weights; `traffic-ai/` FastAPI skeleton unused; inline scripts in pages; mixed CRLF/LF.

## 10–12. Preserve / upgrade / missing (AURA modules)

| # | Module | Status after Phase 11 | Next |
|---|---|---|---|
| 1 | Perception | YOLO CCTV/lane/satellite real; normalized via pipeline | formal `detections` table + `{detectionId…}` schema |
| 2 | Data fusion | **Done** (spatial/temporal correlation, distinct-source confidence, dedupe, cross-links) | satellite geo-referencing |
| 3 | World model | **Done** (roads, intersections, lanes, cameras, vehicles, hospitals, incidents, infrastructure, nearby/affected/relationships) | historical state queries, S2 index reuse server-side |
| 4 | Traffic state | **Done** (count, PCU, density, occupancy, level, confidence, provenance); speed null | LIGHT/UNKNOWN level names per spec |
| 5 | Prediction | **Done** (pluggable, refuses without history) | time-of-day / incident factors, trained model |
| 6 | Root cause / WHY | **Done** | intersection-overload & route WHY server-side |
| 7 | Multi-agent | 8 agents + upgraded coordinator | Lane, Weather, Public Mobility, Simulation agents |
| 8 | LLM / RAG | providers + guarded explanations | **RAG missing** (needs policy/SOP corpus) |
| 9 | Routing | **Done** (6 strategies + reasoning) | road restrictions, reliability |
| 10 | Green corridor | **Done** (state machine, simulation, safety, approval, never claims signals) | PENDING_APPROVAL/REJECT/MODIFY states, per-intersection readiness/risk UI |
| 11 | Incident lifecycle | events + resolve | INVESTIGATING/MITIGATING states, EVT-YYYY ids |
| 12 | Digital Twin | **Done** (3 modes, entities, WHY, docks) | lane/intersection click targets, fly-to search |
| 13 | Simulation | **Done** (deterministic BPR/HCM, 6 scenarios) | SUMO adapter interface, persisted scenarios |
| 14 | Signal optimization | signal_strategy simulation only | optimizer over green splits |
| 15 | Voice | **Done** (city intents, unsafe refusal) | "Show camera 42", "show ambulance corridor" |
| 16–18, 44–47 | Command-center UI, AI Ops room, brain panel, nav | partial (twin brain bar, WHY, honest badges, rename to *Traffic Intelligence*) | main city command screen, agent room driven by real activity, global search |
| 19 | CCTV SOC | grid + real per-camera badges + per-camera frames | fullscreen, search, click-to-fly |
| 20 | Satellite | page exists, model selection, path-traversal fixed | hotspot/density from geo-referenced imagery |
| 22 | Event timeline | events persisted | searchable timeline UI |
| 23 | Observability | Flask/YOLO probe, bridge metrics | latency/error-rate/CPU metrics |
| 24 | Database | + `city_events`, `city_observations`, `emergency_corridors` | `detections`, `simulation_results` |
| 25 | Security | JWT/RBAC, helmet, rate limits, CORS, static blocklist, model allowlist, no secrets in images | input schemas, CSRF review |
| 26–27 | API namespaces / realtime | `/api/city/*` + socket events | namespace aliases, reduce polling |
| 32 | Docker | **Verified** | — |
| 33 | CI/CD | basic | add unit tests, Docker build, audit |
| 34 | Testing | 12 unit + 46 legacy + 50 city + browser suite (scratch) | move suites into repo `tests/` + CI |
| 39 | Voice location | Nominatim names (fabricated names removed) | fly-to + marker on twin |
| 42 | Learning loop | outcome tracker (observed, non-causal) | persist outcomes |

## 13. Target architecture
As specified in the AURA brief (perception → fusion → world model → state → prediction/reasoning/optimization → multi-agent → coordinator → safety → simulation → action → feedback). Phase 11 implements every layer of that chain at least minimally and honestly; the gaps above are breadth (more agents, RAG, UI surfaces), not missing layers.

## 14. Roadmap (remaining stages)
1. Commit Phases 10–11 after review; tag checkpoints.
2. API namespace aliases (`/api/traffic`, `/api/emergency`, `/api/simulation`, …) over existing handlers; move test suites into repo and CI.
3. Incident lifecycle + EVT ids + timeline/search UI; corridor PENDING_APPROVAL/REJECT/MODIFY.
4. Main city command screen + AI Brain panel + AI Ops room bound to coordinator events.
5. CCTV SOC upgrades; satellite hotspot view.
6. RAG over a policy/SOP corpus (requires documents to be supplied).
7. Observability metrics; event-driven UI to replace polling.
8. Live sensor onboarding (RTSP_CAMx), lane-zone calibration, signal-controller adapter.
