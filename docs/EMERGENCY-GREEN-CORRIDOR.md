# Emergency Green Corridor

`city/emergency_corridor.js` — flagship emergency-mobility workflow.

```
AMBULANCE GPS → HOSPITAL (fastest of 3 nearest OSM, or operator choice) → EMERGENCY ROUTE (OSRM)
 → INTERSECTION DISCOVERY (monitored sites ≤ 60 m) → TRAFFIC ANALYSIS (current + forecast at ETA)
 → CORRIDOR PLAN → SIMULATION → SAFETY VALIDATION → OPERATOR APPROVAL → CORRIDOR STATE
```

## States

`DETECTED → ROUTING → PREPARING → SIMULATION → PENDING_APPROVAL → APPROVED → ACTIVE → COMPLETED` (+ `REJECTED`, `CANCELLED`, `FAILED`). ACTIVE completes automatically when the ambulance GPS is within 100 m of the destination.

## Operator control (all audited)

`approve` (blocked by failed blocking checks) · `reject` (reason) · `modify` (new hospital/destination → re-plan) · `simulate` (re-run against current traffic) · `escalate` (note) · `activate` · `complete` · `cancel`.

## Per intersection

current condition, forecast at ETA, expected queue (PCU/lane), recommended strategy (hold cross traffic ETA−15 s … ETA+10 s; light load → no early hold; no data → field unit), readiness (READY / NEEDS_FIELD_CONFIRMATION / UNKNOWN), risk (low/medium/high), plan status RECOMMENDED.

## Summary

ambulance id, destination, ETA with/without corridor, distance, intersections, estimated delay over free-flow, **confidence = observed-intersection coverage × mean observation confidence** (null when the route crosses no monitored intersection).

## Simulation

| Term | Formula |
|---|---|
| baseline signal delay | Webster uniform delay, C = 90 s, g/C = 0.45, x = forecast/current load |
| corridor residual queue | max(0, PCU/lane × 2.0 s − 15 s pre-clear lead) |
| link delay | BPR over 300 m (×0.5 with corridor) |
| cross-street impact | not quantified — cross flow is not observed |

## Safety validation

Blocking: route found, destination valid, ambulance GPS fresh, no conflicting approved/active corridor within ±60 s at a shared intersection, hold ≤ 30 s. Warnings: pedestrians ≥ 6 at an intersection, intersections without live data, no controller integration.

## Controller integration

None exists. `mode: RECOMMENDATION`, `signalsChanged: false`. A future adapter registers via `registerController({ name, applyCorridor(plan) → { confirmed, responses } })`; only a confirmed response sets `signalsChanged: true`.
