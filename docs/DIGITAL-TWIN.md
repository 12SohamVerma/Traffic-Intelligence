# Digital Twin & City Command

## City Command (`/city-command.html`) — landing screen

- **Top strip:** data state (LIVE/REPLAY/NO DATA), AI brain (coordination status, agents, recommendations), measured system health, UTC clock, global search (Ctrl+K).
- **Left — city health:** roads per level (FREE…SEVERE, UNKNOWN), mean congestion with provenance, incidents by priority, emergencies, infrastructure component states.
- **Right — AI brain:** 1 what is happening (top-priority event or worst road) · 2 what happens next (forecast or the reason none exists) · 3 what we should do (top coordinator recommendation) · 4 why (evidence + WHY) · 5 if we do it (attached simulation) · operator actions (lifecycle, corridor approve/reject).
- **Bottom tabs:** events (search, timeline, WHY, fly-to), prediction, emergency corridors, routing (click start/end, strategy, reasoning), simulation (baseline vs scenario, map overlay).
- Updates from Socket.IO pushes; 30 s polling fallback.

## Digital Twin (`/traffic-digital-twin.html`)

Modes: **LIVE** (observed roads only), **PREDICTED** (forecast per horizon; roads without forecasts show the reason), **SIMULATION** (scenario v/c overlay). Layers: CCTV, roads (OSM geometry), junctions, correlated events, corridors (route + intersection plans), GPS vehicles, OSM hospitals, S2 cells. Docks: Emergency Mobility (create, approve, reject, re-simulate, escalate, publish, complete; per-intersection readiness/risk) and What-if. Camera panel shows that camera's own last annotated frame and observation.

Deep links: `?focus=camera:cam2`, `?focus=event:EVT-…`, `?focus=corridor:cor-…`, `?focus=hospital:osm:…`, `?mode=PREDICTED|SIMULATION`.

## WHY panel (`why-panel.js`)

Reusable drawer on roads, events, routes, corridors and AI decisions: primary cause, contributing factors, evidence, correlated sources, prediction, confidence, safety checks, recommended action, caveats. Any element with `data-why-road|event|corridor|decision` opens it.

## Honesty rules in the UI

No static LIVE badges (dynamic via `data-state-badge.js`); simulation always labelled; agent-graph links animate only for agents that submitted proposals; missing data renders *No live data available*.
