# Dynamic Routing

`city/routing_engine.js` — `GET /api/city/route?from=lng,lat&to=lng,lat&strategy=` (alias `/api/routing/route`).

## Candidates

OSRM alternatives; when OSRM returns a single route, two OSRM detours through via-points offset ±30 % of the trip length from the midpoint are added (still real road-network routes, marked `osrm-via-detour`).

## Scoring per candidate

| Quantity | Method |
|---|---|
| free-flow time | OSRM duration |
| traffic delay | Σ BPR delay over 300 m for each monitored road within 60 m of the route, using the forecast at the vehicle's ETA when available |
| congestion exposure | Σ (forecast or current) scores of traversed roads |
| safety risk | hazards/incidents within 50 m (by severity) + pedestrian-heavy and severe roads |
| blocked | operator road closure within 50 m |

## Strategies

| Strategy | Ranks by |
|---|---|
| fastest | predicted duration |
| shortest | distance |
| low-congestion | congestion exposure |
| safest | safety risk |
| emergency | free-flow + 50 % of queue delay (assumed bypass), closures excluded |
| alternate | second-best predicted duration |

Responses include `selected`, all `candidates`, `ranking`, and `reasoning`, e.g. *"Route A selected because Route C is predicted to gain 0.1 more minutes of delay (worst: NE - Ring Road, heavy)."* When no candidate crosses a monitored road the reasoning says ranking used OSRM time only.

Legacy `/api/route/:profile`, `/api/route/multi`, `/api/route/optimize` are unchanged.
