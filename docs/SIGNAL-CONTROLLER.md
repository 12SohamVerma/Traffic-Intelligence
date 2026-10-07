# Signal Controller Abstraction

Status: abstraction + plan lifecycle **IMPLEMENTED**. Physical controller **NOT AVAILABLE** in this deployment →
default `SimulationSignalController`: approved plans become **SIMULATED**, never EXECUTED.
The HTTP adapter is **EXPERIMENTAL** (tested only against a fake gateway in unit tests).

## Contract — `traffic-backend/city/signal_controller.js`

Controller provider: `info()`, `getIntersectionState(id)`, `sendPlan(plan)`, `getExecutionStatus(executionId)`.
`SignalPlanService` (lifecycle) exposes `getIntersectionState` (`state()`), `getSignalPlan` (`get()`),
`proposeSignalPlan` (`propose()`), `applySignalPlan` (`apply()`), `getExecutionStatus` (`executionStatus()`).

| Controller | Selected by | apply() result |
|---|---|---|
| `simulation` (default) | no `SIGNAL_CONTROLLER_URL` | **SIMULATED** + predicted effect (BPR `signal_strategy`); nothing leaves the server |
| `http` | `SIGNAL_CONTROLLER_URL` (+ `SIGNAL_CONTROLLER_TOKEN`) | POST `{url}/plans`; **EXECUTED only if** the gateway answers `{confirmed:true, executionId}` **and** `GET {url}/executions/:id` confirms; otherwise **FAILED** |

## Lifecycle

`RECOMMENDED` (operator proposes) → `APPROVED` (operator) → `SIMULATED` | `EXECUTED` (admin applies) — or `REJECTED` / `FAILED`.
Every transition is persisted (`signal_plans` table), audited (`signal_plan_*`), pushed over Socket.IO (`signal_plan`)
and kept in the plan's `history`.

## Safety validation (fixed-time plans)

- cycle 40–180 s; 2–8 phases; each green ≥ 7 s
- intergreen per phase: 3 s amber + 2 s all-red; Σ(green + intergreen) must equal the cycle
- offset within the cycle
- Pedestrian minimum greens and conflict matrices are **not** modelled → plans still require operator review.

## API

| Method | Path | Role |
|---|---|---|
| GET | `/api/city/signals` | controller info + intersections |
| GET | `/api/city/signals/:id` | intersection state, controller-confirmed active plan (or "unknown"), plan list |
| POST | `/api/city/signals/:id/plans` | operator |
| POST | `/api/city/signal-plans/:planId/approve` · `/reject` | operator |
| POST | `/api/city/signal-plans/:planId/apply` | admin |
| GET | `/api/city/signal-plans/:planId` | execution status (live check for HTTP controllers) |

The coordinator's `controllerIntegrated` flag and the intersections' `controller` field now come from this service,
so agent recommendations stay "recommendation" unless a real controller is configured.

UI: Digital Twin → **Signals** dock (controller mode banner, recommend / approve / reject / apply).
