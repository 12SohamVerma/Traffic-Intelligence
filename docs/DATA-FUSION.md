# Data Fusion

## Canonical event

Atomic (`OBS-YYYY-XXXXXX`): one observation from one source. Correlated (`EVT-YYYY-XXXXXX`):

```
{ eventId, type, family, sources[], memberTypes[], latitude, longitude, timestamp, firstSeen,
  severity, confidence, objects[], evidence[], relatedEvents[] (atomic ids), crossLinks[] (other EVTs),
  status (active|resolved), lifecycle, timeline[], priority{label,score,factors,affectedRoads} }
```

Sources: `cctv, yolo, lane_ai, satellite_ai, routing, gps, operator, system`.

## Correlation rules

| Rule | Value |
|---|---|
| Families | congestion (density, lane occupancy, speed drop, satellite density, route delay) · incident (accident, closure, blockage) · hazard (animal, pedestrian) · emergency |
| Spatial | same family within 350 m (`EVENT_CORRELATION_RADIUS_M`) |
| Temporal | within 15 min (`EVENT_CORRELATION_WINDOW_MS`) |
| De-duplication | same type + same entity within 5 min refreshes the atomic event |
| Confidence | noisy-OR over **distinct** sources (max per source) — repeated frames do not inflate it |
| Severity | max member severity, +1 level when ≥ 3 distinct sources |
| Cross-family links | incidents/hazards within 700 m of congestion become candidate causes |
| Resolution | auto after 10 min without evidence unless an operator owns the event |

Example verified live: YOLO density event at camera 2 + slow GPS probe 100 m away → one congestion event, sources `yolo + gps`, confidence 0.88, lifecycle CORRELATED.

## Lifecycle and timeline

`DETECTED → CORRELATED (2nd source) → INVESTIGATING → MITIGATING → RESOLVED`; operator transitions via `POST /api/city/events/:id/lifecycle` (audited). Timeline stages: Detected, Correlated, Investigating, Mitigating, Decision (coordinator), Resolved.

## Priority (LOW / MEDIUM / HIGH / CRITICAL)

`0.35·severity + 0.25·confidence + 0.20·emergency relevance + 0.10·affected roads + 0.10·propagation risk`; ≥ 0.75 critical, ≥ 0.5 high, ≥ 0.3 medium; emergency events at least HIGH. Factors are returned with every event.
