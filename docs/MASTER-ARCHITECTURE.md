# Master Architecture

## Layers

| Layer | Module(s) | Responsibility |
|---|---|---|
| Sensors | RTSP cameras (`RTSP_CAMx`), replay frames, GPS reports, operator reports, satellite uploads | Raw inputs. Replay is labelled REPLAY. |
| Perception | `ai_api.py` (YOLO), `city/observer.js`, `city/perception.js` | Inference, normalized detection records `{detectionId, source, model, timestamp, location, confidence, objectType, objectCount, metadata}` |
| Traffic state | `city/congestion_pipeline.js` | PCU, density, lane occupancy, level FREE…SEVERE / UNKNOWN, confidence, source chain |
| Data fusion | `city/event_model.js` | Atomic → correlated events, EVT ids, lifecycle, timeline, search |
| City memory | `database.js` (SQLite) | events, observations, detections, corridors, simulations, decisions, audit |
| World model | `city/world_model.js`, `city/osm_provider.js`, `city/geocode.js` | Roads, lanes, intersections, cameras, vehicles, hospitals, incidents, place hierarchy, spatial queries |
| Prediction | `city/prediction_service.js` | Pluggable models; Holt linear default; refuses without history |
| Reasoning | `city/root_cause.js`, `traffic_llm.js`, `city/knowledge.js` | WHY engine, guarded LLM narration, BM25 RAG with citations |
| Optimization | `city/routing_engine.js`, `city/emergency_corridor.js` | Strategy routing, corridor planning |
| Multi-agent brain | `agents/*`, `multi_agent_coordinator.js`, `agents/coordinator_pipeline.js` | Proposals with evidence → coordinator decision |
| Safety & simulation | `agents/policy_compliance_agent.js`, coordinator safety stage, `city/simulation.js` | Vetoes, recommendation-only actuation, deterministic what-ifs |
| Response | corridor state machine, operator overrides | Approve / reject / modify / simulate / escalate (audited) |
| Feedback | `OutcomeTracker` | Observed change after recommendations (not causal) |
| Observability | `monitoring.js`, `metrics.js` | Measured health HEALTHY/DEGRADED/OFFLINE/UNKNOWN |
| Presentation | `city-command.html`, `traffic-digital-twin.html` (+`twin-brain.js`), `why-panel.js`, other pages | Map-first HUD; every element bound to backend state |

## Data flow

```
frame ─► YOLO ─► perception records ─► congestion segment ─► atomic events ─► correlated EVT
                                          │                                      │
                                          ▼                                      ▼
                                   world model ◄──── GPS / operator ─────► priority, lifecycle
                                          │
          prediction ◄────────────────────┼──────────► WHY (root cause + LLM narration)
                                          ▼
                       agents ─► coordinator ─► recommendations ─► operator ─► corridor / action
                                          │
                                  simulation (deterministic) ─► expected impact
```

## Principles

1. Provenance on every value; replay never shown as live.
2. Deterministic numbers; the LLM only explains (numbers it adds are rejected).
3. Safety-critical actions are recommendations until a controller confirms execution.
4. Event-driven UI (Socket.IO) with slow polling fallback.
5. Backward compatible APIs; domain namespaces are aliases (`api_aliases.js`).
