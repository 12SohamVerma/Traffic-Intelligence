# Simulation Engines (Deterministic BPR + SUMO)

Status: deterministic engine **IMPLEMENTED** (default). SUMO provider **EXPERIMENTAL** — used only when SUMO is
installed; otherwise reported as "SUMO not installed". All outputs are labelled **SIMULATION**.

## Engines — `traffic-backend/city/sim_providers.js`

| Engine | Availability | Scenarios |
|---|---|---|
| `deterministic-bpr` | always | close_road, incident, surge, signal_strategy, diversion, ambulance, weather |
| `sumo` | `SUMO_BINARY`, `$SUMO_HOME/bin/sumo`, or `sumo` on PATH (+ `netconvert`) | incident, surge, signal_strategy, weather |

`GET /api/city/simulate/engines` reports availability, binary and version.
`POST /api/city/simulate { engine: 'deterministic' | 'sumo', scenario, baselineOverride? }`.
The twin's "Simulate what-if" dock has an Engine selector (SUMO disabled with the reason when not installed).

Install for local use: `pip install eclipse-sumo` (wheel ships sumo + netconvert) and set
`SUMO_BINARY=<site-packages>/sumo/bin/sumo(.exe)`, or install SUMO and set `SUMO_HOME`.

## SUMO model

- One isolated corridor per observed road: 500 m edge (observed lanes, free-flow speed from OSM class) + exit edge.
- Demand: `observed v/c × 1800 veh/h/lane`, capped at 1.5 × saturation, 900 s demand window, seed 42.
- Scenario edits: incident → lanes closed with `closingLaneReroute`; surge → flow ×; signal_strategy → fixed-time
  90 s cycle with the requested green ratio (baseline 0.45 at the same approach); weather → free-flow speed ×
  (explicit `speedFactor` or current weather estimate).
- Baseline and scenario are both simulated with teleporting disabled (jams stay jams). Per road: mean time in system
  (insertion delay + trip time, from `tripinfo` incl. unfinished trips), completed / unfinished vehicles, edge travel and
  waiting time (`edgeData`). Network: vehicle-hours and completed trips.

## Measured run (SUMO 1.27.1, declared TEST baseline: 2 roads × 2 lanes, v/c 0.75 and 0.375)

| Scenario | Vehicle-hours | Completed | cam1 mean time in system |
|---|---|---|---|
| incident (1 of 2 lanes closed on cam1) | 13.86 → 68.90 | 1014 → 996 (18 unfinished) | 50.4 s → 343.5 s |
| signal_strategy green 0.45 → 0.60 on cam1 | 81.03 → 44.26 | 951 → 1014 | 408.1 s → 212.3 s |
| weather speed × 0.85 | 13.86 → 16.65 | 1014 → 1014 | 50.4 s → 60.9 s |
| surge +30 % | 13.86 → 19.23 | 1014 → 1317 | 50.4 s → 55.1 s |

Untouched roads are identical between runs (same seed). Wall time 1–2.5 s per scenario.

## Limitations

- No rerouting between roads (close_road / diversion / ambulance need a connected network → use deterministic).
- Corridors are not connected to OSM topology; the model compares like-for-like conditions on each observed road,
  it does not reproduce the real network.
- Demand derived from camera-view density, not counted flows.
