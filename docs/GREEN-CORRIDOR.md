# Green Corridor — Production Workflow

Status: workflow **INTEGRATED** with the signal-controller abstraction. With no controller configured (this deployment)
every per-intersection plan is **SIMULATED** and the UI states that no signal has been changed.
Background and the original planning model: `EMERGENCY-GREEN-CORRIDOR.md`.

## Lifecycle

`DETECTED → ROUTING → PREPARING → SIMULATION → PENDING_APPROVAL → APPROVED → ACTIVE → COMPLETED`
(+ `REJECTED`, `CANCELLED`, `FAILED`). Approval is blocked by the safety gate (route, destination, fresh GPS,
no conflicting corridor within 60 s at a shared intersection, hold ≤ policy).

## Activation → signal plans (`city/emergency_corridor.js` + `city/signal_controller.js`)

For each monitored intersection on the route a time-boxed preemption plan is created through `SignalPlanService`:

- 90 s cycle: corridor approach 73 s green, cross street 7 s minimum green, 2 × (3 s amber + 2 s all-red)
- `validFrom` = activation + (ETA − 15 s lead), `validUntil` = activation + (ETA + 10 s hold)
- proposed → approved under the corridor approval (recorded as such) → applied by the activating user
- result per intersection: `SIMULATED` (simulation controller), `EXECUTED` (controller confirmed) or `FAILED`
- `signalsChanged` is true **only if every plan is EXECUTED with controller confirmation**

With a real controller integrated (`SIGNAL_CONTROLLER_URL`), corridor activation requires the **admin** role,
the same as applying a signal plan directly.

## ETA tracking

| Field | Source |
|---|---|
| `eta.plannedEtaSec` | corridor simulation at activation (OSRM + BPR + residual queue) |
| `eta.baselineEtaSec` | modelled no-corridor ETA (Webster signal delay) |
| `eta.predictedEtaSec` | on every ambulance GPS update: observed pace once ≥ 300 m driven, otherwise planned pace |
| `eta.actualEtaSec` | activation → GPS arrival within the arrival radius |
| `eta.timeSavedSec` | baseline − actual, **only if plausible** (actual ≥ 50 % of free-flow time); otherwise `plausible:false` + note |

Time saved compares a measured trip against a *modelled* counterfactual; it is an estimate, labelled as such.
Manual completion without GPS arrival records no actual ETA.

## UI

- Digital Twin → Emergency dock: planned / predicted / actual ETA, signal status column per intersection,
  "Signals changed: No — n SIMULATED" until a controller confirms.
- City Command corridor list: predicted/actual ETA and signal statuses.

## Verified (local, 2026-10-08)

API end-to-end: create → approve → activate (1 intersection plan SIMULATED, validity window 25 s) → GPS points
along the route (predicted ETA from observed pace) → arrival → COMPLETED. A synthetic instant arrival was correctly
flagged implausible and no time saving was reported.
