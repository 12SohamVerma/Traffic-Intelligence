# Phase 10 — Docker Deployment & Production Hardening

**Branch:** `ui-redesign`  
**Base:** `checkpoint-phase-9-complete` (`4d42a38`)  
**Status:** Verified, **not yet committed** (awaiting review)

---

## Summary

Phase 10 makes the platform deployable with `docker compose` (nginx → Node → Flask/YOLO), fixes six configuration defects in the original Phase 10 files, and closes several production issues found during runtime verification: a static-file leak of the SQLite DB, a fresh-DB startup race, a monitoring probe that could not detect a dead Flask service, and AI rate limits that would have broken the dashboards.

---

## Architecture

```mermaid
flowchart LR
  B["Browser"] -->|":${HTTP_PORT:-8080}"| NGX["nginx\n(rate limits, security headers,\nSocket.IO upgrade)"]
  NGX -->|"node:3000"| NODE["Node backend\n(non-root, NODE_ENV=production)"]
  NODE -->|"PYTHON_AI_DETECT_URL\nhttp://flask-ai:5000"| FLASK["Flask ai_api.py\n(non-root, internal only)"]
  NODE --- VOL[("db-data volume\n/var/lib/traffic/traffic.db")]
  FEEDS[["Sample feed dirs (ro)"]] --> NODE
  MODELS[["YOLO *.pt (ro bind mounts)"]] --> FLASK
  NODE -->|"HTTPS"| OSRM["OSRM public router"]
```

Only nginx publishes a host port. Services address each other by compose service name, never `localhost`. Start order is gated by health checks: `flask-ai` healthy → `node` healthy → `nginx`.

---

## Docker fixes

| # | Problem | Fix |
|---|---------|-----|
| 1 | `Dockerfile.ai` copied non-existent `traffic-backend/requirements.txt` | Uses the real model requirements `traffic-backend/ai_models/requirements.txt` + `flask` (which no requirements file listed). `traffic-ai/requirements.txt` was **not** used: it belongs to a separate FastAPI skeleton (fastapi/uvicorn, no YOLO). CPU-only torch wheel. Optional LangChain via `--build-arg INSTALL_ADVANCED=true`. |
| 2 | Compose passed `FLASK_HOST`/`FLASK_PORT=5050`; Node reads `PYTHON_AI_DETECT_URL`, Flask reads `PORT` (5000) | Flask gets `PORT=${AI_PORT:-5000}` and binds `0.0.0.0`; Node gets `PYTHON_AI_DETECT_URL=http://flask-ai:${AI_PORT}/detect`. Unused `FLASK_*` vars removed. |
| 3 | Healthcheck called Flask `/health`, which did not exist | Added `GET /health` to `ai_api.py` (model-load state only, no inference). Used by Dockerfile and compose healthchecks, and by Node monitoring. |
| 4 | Rate limits / CORS hard-coded | `RATE_LIMIT_AI` (default 1500), `RATE_LIMIT_LOGIN` (20), `RATE_LIMIT_WINDOW_MS` (15 min), `CORS_ORIGIN` (comma list or `*`), `TRUST_PROXY`. CORS default: reflect origin in development (unchanged), **same-origin only in production**. Socket.IO uses the same CORS policy. |
| 5 | `Dockerfile` baked `.env.example` into the image as `.env` | Removed. `.dockerignore` excludes `.env`. `JWT_SECRET` is injected at runtime; compose refuses to start without it (`${JWT_SECRET:?}`), and Node exits in production if it is missing, a known placeholder, or < 32 chars. |
| 6 | AI image only copied `CCTV/` (a dataset, not weights) | All 6 weight files referenced by `ai_api.py`, `model_loader.py`, `rtsp_stream.py` and the UI model selectors are bind-mounted read-only into `/app/ai_models/` under their original names. Nothing copied into the image; nothing renamed. |

### Required model files

| File | Size | Used by |
|------|------|---------|
| `CCTVLAST.pt` | 334 MB | CCTV default (`ai_api.py`, `model_loader.py`, `rtsp_stream.py`) |
| `CCTVOB.pt` | 334 MB | CCTV fallback name, UI inventory — **byte-identical to `CCTVLAST.pt`** |
| `LaneMangement.pt` | 131 MB | Lane model |
| `Statellite_best.pt` | 50 MB | Satellite default |
| `Statellite_car_detection_best.pt` | 50 MB | Satellite `?model=` option — **byte-identical to `Statellite_best.pt`** |
| `Statellite_last.pt` | 50 MB | Satellite `?model=` option |

Not required: `ai_models/weights/` (empty), `yolov8n.pt` (only used by `/api/bridge/detect`, auto-downloaded by Ultralytics on first use).

---

## Additional issues found and fixed during verification

| Issue | Impact | Fix |
|-------|--------|-----|
| Compose mounted the DB volume over `/app/traffic-backend` | After the first run, rebuilt images would keep serving **stale code** from the volume | Volume now at `/var/lib/traffic`; `SQLITE_PATH=/var/lib/traffic/traffic.db` |
| Project root served by `express.static` | `/traffic-backend/traffic.db` (password hashes, sessions) and backend source were downloadable | Middleware returns 404 for backend/data dirs and `.db/.pt/.py/.env/.ipynb` files (also covers URL-encoded paths) |
| `?model=` joined into a file path unsanitised | Path traversal to arbitrary files | `basename()` + `.pt` allowlist; anything else falls back to the default model |
| AI limit 100 / 15 min | Digital Twin / Command Center poll every 4 s (~225 / 15 min) → 429s after ~7 min | Default 1500 / 15 min per client IP, configurable |
| No `trust proxy` behind nginx | All users shared one rate-limit bucket (nginx's IP) | `TRUST_PROXY=1` in compose; forged `X-Forwarded-For` does not bypass limits (verified) |
| nginx strict auth zone on `/api/auth/` (5 r/min) | Throttled the profile check, left `/api/login` unthrottled | Strict zone on `= /api/login`; `limit_req_status 429` (was 503) |
| `immutable` 7-day cache on non-hashed JS/CSS | Users would run stale JS for a week after a deploy | `expires 1h`; security headers no longer dropped in that block |
| Duplicate/conflicting security headers (helmet + nginx) | Two different `Referrer-Policy` values | nginx `proxy_hide_header` for the duplicated headers |
| Fresh-DB startup race (Phase 8) | 73 `no such table` errors and lost writes on first start | `database.js` gates all queries on schema readiness |
| Monitoring "Flask reachable" = file exists (Phase 8.1) | Reported `ok` with Flask down | Real `GET /health` probe; YOLO `ok` only if models loaded |
| `node:20-alpine` / `bookworm` + sqlite3 v6 | Native module failed (`GLIBC_2.38 not found`) → restart loop | `node:20-trixie-slim` |
| Build context had no `.dockerignore` | ~1 GB of weights, datasets, `.venv` and **Windows `node_modules`** sent to the build | `.dockerignore` |
| Containers ran as root; port 80 conflicts with Windows HTTP.sys; 443 published with no TLS | — | Node runs as `node`, Flask as `app`; host port `${HTTP_PORT:-8080}`; 443 removed |

---

## Important files

| File | Role |
|------|------|
| `docker-compose.yml` | Service graph, env, volumes, health-gated start order |
| `Dockerfile` / `Dockerfile.ai` / `.dockerignore` | Node and Flask images |
| `nginx.conf` | Reverse proxy, limits, headers, WebSocket |
| `.env.example` | Template only (no secrets); copy to `.env` |
| `traffic-backend/server.js` | JWT fail-fast, CORS/limit config, trust proxy, static blocklist |
| `traffic-backend/ai_api.py` | `/health`, model-name sanitising |
| `traffic-backend/database.js` | Schema-ready gate |
| `traffic-backend/monitoring.js` | Real Flask probe |

---

## Verification

```powershell
copy .env.example .env      # set JWT_SECRET
docker compose config -q
docker compose build
docker compose up -d --wait
docker compose ps
```

| Check | Result |
|-------|--------|
| `docker compose config` without `JWT_SECRET` | Refuses: `JWT_SECRET must be set` |
| `docker compose build` | Both images built (Node 377 MB, Flask 2.61 GB) |
| `docker compose up` | nginx, node, flask-ai running; node + flask-ai `healthy`; 0 restarts |
| Node → Flask by service name | `http://flask-ai:5000/health` → `modelsLoaded: 3`, no errors |
| SQLite | Fresh volume initialised + seeded; 0 `SQLITE_ERROR`; data survives `down`/`up` |
| Regression suite via nginx (`:8080`) | **45/45 pass**: auth 401/200, RBAC 403/200, config persistence, monitoring (health/summary/bridge/agents), cameras, GPS POST/GET, `/api/ai/combined · multi-agent · decisions · reasoning · rl-signal · voice`, OSRM single + alternatives + multi-stop, YOLO cctv/lane/satellite/alt-model JPEGs, Socket.IO polling, all 9 pages, DB/source download blocked, model traversal neutralised |
| Socket.IO WebSocket via nginx | `101 Switching Protocols` |
| Bridge metrics | 0 failures (Node waits for Flask health) |
| Production CORS | Foreign `Origin` gets no `Access-Control-Allow-Origin` |
| Rate limits | AI `RateLimit-Limit: 1500`; login → 429 after burst; `/api/auth/profile` not throttled |
| Monitoring with Flask stopped (local run) | `flask`, `yolo`, `advancedAi` → `degraded` |
| Production start without `JWT_SECRET` | Node exits with `FATAL` message |
| Third suite run (after a local non-Docker stack was started on :3000/:5000 on the same host) | 42/45: CCTV/lane detect exceeded the 30 s Node→Flask timeout, `/api/route/multi` hit nginx's 30 s timeout. Host had 1.6 GB RAM free with two YOLO stacks competing; direct re-checks then returned 200 in 3–34 s. Resource contention, not a code regression — the same suite passed 45/45 twice before. |

---

## Known limitations

- **Simulated data sources (pre-existing, not changed):** lane status, priority vehicles (ambulance/police), congestion segments and animal-crossing alerts in `server.js` are generated/static, not derived from YOLO. Because they are always non-empty, the UI's `No live data available` empty state never triggers for them. There is no dedicated Green Corridor engine; the coordinator's "emergency signal clearance" recommendation is driven by the static ambulance entry.
- Flask uses the Werkzeug development server (single process). Adequate for a demo; use gunicorn/waitress for real load.
- CPU-only inference; CCTV detection takes ~1 s per frame on an idle host but degrades sharply under memory/CPU pressure (the CCTV model is 334 MB). Node's 30 s Flask timeout and nginx's 30 s `/api/` timeout then surface as 502/504. Docker Desktop's VM had 7.4 GB; Flask alone uses ~3.5 GB.
- `/detect-image` and `/detect-json` are not behind authentication.
- Weights and datasets must exist on the host (they are git-ignored). A missing bind-mount source makes Docker create an empty directory, and that model then reports as not loaded in `/health`.
- `rl_qtable.json` is written inside the Flask container and is reset when the container is recreated. RL signal is **experimental**; LangChain is **optional** and not installed by default (see `FUTURE_AI.md`).
- Default seeded accounts (`admin/admin123` etc.) are created on an empty DB — change them before exposing the stack.
- No TLS termination; put a TLS proxy or certificate in front of nginx before public exposure. helmet's HSTS header only takes effect over HTTPS.
- IDE image scan flags CVEs in the Debian base layers; rebuild periodically to pick up patched bases.
- Ultralytics prints a harmless "config directory not writable" warning at Flask start-up and falls back to `/tmp`.
- `traffic-backend/Dockerfile` and `traffic-backend/Dockerfile.ai` are older, unused drafts (not referenced by compose).

---

## Rollback

```powershell
docker compose down          # add -v to also delete the SQLite volume
git checkout -- .            # discard uncommitted Phase 10 changes
git reset --hard checkpoint-phase-9-complete
```
