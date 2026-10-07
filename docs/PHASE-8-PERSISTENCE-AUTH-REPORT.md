# Phase 8 — Persistent AI Bridge, SQLite Persistence & JWT/RBAC

**Branch:** `ui-redesign`  
**Checkpoints:** `checkpoint-phase-8.1-complete` (`526103d`), `checkpoint-phase-8.2-complete` / `checkpoint-phase-8.3-complete` / `checkpoint-phase-8-complete` (`bbd6110`)  
**Backup:** `checkpoint-phase-7-backup` (`94430fe`)

---

## Summary

Phase 8 replaces per-request Python process spawning with a persistent HTTP bridge into the Flask AI service (8.1), adds a SQLite persistence layer for agents, alerts, logs and config (8.2), and replaces the in-memory session store with signed JWT cookies backed by a `users` table with roles (8.3).

---

## Architecture

```mermaid
flowchart LR
  subgraph Node["Node Backend :3000"]
    API["REST + Socket.IO"]
    BR["ai_bridge.js / advanced_ai_bridge.js"]
    MON["monitoring.js (bridge metrics)"]
    DB["database.js (SQLite)"]
    AUTH["JWT cookie + requireRole()"]
  end

  subgraph Flask["Flask ai_api.py :5000 (persistent)"]
    BD["/api/bridge/detect · track · predict"]
    BA["/api/bridge/llm · langchain · rl"]
  end

  API --> AUTH
  AUTH --> DB
  API --> BR
  BR -->|HTTP JSON| BD
  BR -->|HTTP JSON| BA
  BR --> MON
  API --> DB
```

---

## 8.1 — Persistent Python worker bridge

| Item | Detail |
|------|--------|
| Transport | Node → Flask over HTTP (`PYTHON_AI_DETECT_URL` base), no process spawn per call |
| Endpoints | `/api/bridge/detect`, `/track`, `/predict`, `/llm`, `/langchain`, `/rl` |
| Metrics | `GET /api/monitoring/bridge` → `requestCount`, `averageLatency`, `failures`, `lastExecutionTime` |
| Files | `ai_bridge.js`, `advanced_ai_bridge.js`, `ai_api.py`, `monitoring.js` |

## 8.2 — SQLite persistence

**File:** `traffic-backend/database.js` (path: `SQLITE_PATH`, default `traffic-backend/traffic.db`, git-ignored)

| Table | Used by |
|-------|---------|
| `users`, `user_sessions`, `audit_log` | Auth (8.3) |
| `system_config` | `GET/POST /api/config` |
| `agent_memory`, `coordinator_decisions`, `health_snapshots` | Multi-agent coordinator, `agents/agent_memory.js` |
| `alerts` | Animal-crossing alerts (reloaded on startup) |
| `incidents`, `logs` | Monitoring log ring buffer (reloaded on startup) |

## 8.3 — JWT authentication & RBAC

| Item | Detail |
|------|--------|
| Cookie | `traffic_session` (httpOnly, sameSite=lax, 24h) holding a signed JWT |
| Secret | `JWT_SECRET` (random per-process fallback in development only — see Phase 10) |
| Roles | `admin` (`*`), `operator` (operational controls, incidents), `viewer` (read-only) |
| Guarded routes | `requireAuth` (`/api/auth/profile`, `GET /api/config`), `requireRole(['admin'])` (`POST /api/config`) |
| Seed accounts | `admin` / `operator` / `viewer` created on an empty DB with default passwords — **change before any real deployment** |

---

## Verification

```powershell
cd traffic-backend; node server.js
Invoke-RestMethod http://localhost:3000/api/monitoring/bridge
# Login, then RBAC: viewer → POST /api/config = 403, admin → 200
```

Re-verified during Phase 10 (fresh DB): login 200/401, viewer `POST /api/config` 403, admin 200, `/api/config` read-back from SQLite, bridge metrics populated.

---

## Known limitations

- **Startup race (fixed in Phase 10):** on a fresh DB, queries issued before table creation failed with `no such table` (73 errors in the first seconds of a fresh run). `database.js` now gates all queries on schema readiness.
- **Monitoring probe (fixed in Phase 10):** Flask/YOLO "reachable" was a file-existence check, not a network probe.
- Default seeded passwords are well known; there is no password-change UI yet.
- RL signal (`rl_signal.py`) is **experimental**; LangChain workflow is **optional** (see `FUTURE_AI.md`).

---

## Rollback

```powershell
git reset --hard checkpoint-phase-7-backup     # undo all of Phase 8
git reset --hard checkpoint-phase-8.1-complete # keep 8.1 only
```
