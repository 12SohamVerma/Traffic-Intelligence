# Decision Memory

Status: **IMPLEMENTED**. Append-only record of what the platform observed, proposed, decided, did and saw afterwards,
queryable by place, time, entity and chain. Outcomes are **observed correlations, not causal claims**.

## Model — `traffic-backend/city/decision_memory.js`, table `decision_memory`

| kind | Written when | Actor |
|---|---|---|
| `event` | a correlated event is created or its status / lifecycle / severity changes (sources, confidence, evidence) | system |
| `proposal` | the coordinator recommends an action (once per action+target per 10 min; confidence, basis, contributors, execution mode) | coordinator |
| `decision` | an audited operator decision: approve / reject / lifecycle / modify / escalate / cancel / complete / propose / camera & calibration changes | user |
| `action` | an audited action: corridor activate, signal plan simulated / executed, simulation, retrain, satellite analysis … | user |
| `outcome` | coordinator outcome tracker result (score before → after), corridor COMPLETED / FAILED with ETAs and signal status | system |

Every row: `ts, kind, ref_id, chain_id, entity_id, lat, lng, actor, summary, json`. `chain_id` links an episode
(event id, corridor id, or recommendation target). Duplicate rows within 60 s are dropped. Retention:
`DECISION_MEMORY_RETENTION_DAYS` (default 90). Rows are never updated.

The memory is fed by hooks, not by the LLM: event store `onChange`, the audit wrapper (`brain.audit`),
corridor `onChange`, and `brain.recordCoordination()` after each coordinator cycle.

## API

| Path | Returns |
|---|---|
| `GET /api/city/memory?lat&lng&radius&from&to&kind&entityId&limit` | records (newest first) + count summary |
| `GET /api/city/memory/chain/:id` | one episode in time order (e.g. event → proposal → decision → action → outcome) |

## Voice

"What happened here yesterday?" / "What did the system do here today?" / "decisions here last 3 hours" →
intent `history_here`: records within 600 m of the operator's position for the requested window
(yesterday / today / last N hours|days; default last 24 h), summarized by counts and the most relevant lines.
Read-only (`executed: false`).
