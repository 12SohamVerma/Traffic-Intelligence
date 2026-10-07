# Security

| Control | Implementation |
|---|---|
| Authentication | JWT in `traffic_session` cookie (httpOnly, sameSite=lax, 24 h); bcrypt password hashes |
| Secret | `JWT_SECRET` required in production (≥ 32 chars, not a placeholder) — Node exits otherwise; compose refuses to start without it |
| RBAC | admin / operator / viewer; all state-changing city endpoints require operator or admin; config writes admin-only |
| Audit | `audit_log` for login/logout, config, location, corridor create/approve/reject/modify/simulate/escalate/activate/complete/cancel, event lifecycle |
| Headers | helmet (Node) + nginx (`X-Frame-Options`, `nosniff`, `Referrer-Policy`, `Permissions-Policy`), duplicates stripped |
| Rate limits | `/api/ai/*` and `/api/city/*` (`RATE_LIMIT_AI`, default 1500 / 15 min / IP), login (`RATE_LIMIT_LOGIN`, 20) + nginx login zone 5 r/min → 429; `TRUST_PROXY` keys by real client IP (spoofed `X-Forwarded-For` ignored) |
| CORS | `CORS_ORIGIN` allow-list; same-origin only in production by default |
| Static exposure | project root is served statically, so `/traffic-backend`, `/data`, `.db`, `.py`, `.pt`, `.env`, `.ipynb` (incl. URL-encoded) return 404 |
| Model parameter | `?model=` reduced to a basename ending in `.pt`; anything else falls back to the default model |
| Input validation | event types allow-listed, search ≤ 120 chars, knowledge questions ≤ 500 chars, scenario types allow-listed, coordinates validated |
| Containers | non-root users (node, app), no secrets in images (`.dockerignore` excludes `.env`, DBs, weights), weights mounted read-only |
| Voice | never executes signal/corridor/closure actions |
| CI | secret/DB/key scan of tracked files, npm audit (advisory), compose refuses missing secret |

Known gaps: `/detect-image` and `/detect-json` are unauthenticated (kept for existing pages); default seeded passwords must be changed; no TLS termination (put TLS in front of nginx); CSRF relies on sameSite=lax cookies.

## Stage 13 hardening

| Control | Implementation |
|---|---|
| Detection proxies authenticated | `/detect-json`, `/detect-image`, `/detect` require a logged-in session (`requireAuth`); anonymous → 401 |
| Node → Flask service token | `AI_SERVICE_TOKEN` (server-side only). `traffic-backend/service_token.js` adds `X-Service-Token` to every axios request whose origin is the AI service; Flask `before_request` rejects requests without it (constant-time compare). `/health` stays open for container health checks. Flask is `expose`d only on the compose network. |
| No default credentials in production | With `NODE_ENV=production` and an empty `users` table nothing is seeded; `ADMIN_INITIAL_PASSWORD` (≥ 12 chars) creates one bootstrap admin. Development still seeds admin/operator/viewer. |
| Password change | `POST /api/account/password` (authenticated): requires the current password; new password ≥ 12 chars with letters + digits, not a default; audited `password_change` |
| Role gates for actuation | signal-plan apply = admin; corridor activation = admin when a real signal controller is integrated; satellite analysis = operator; camera / calibration / retrain = admin |
| Audit + decision memory | every audited action is also written to `decision_memory` with actor, location and chain id |
| Secrets in the browser | controller tokens, GTFS-RT headers, AI service token and RTSP credentials stay on the server; camera stream URLs are masked (`//***@`) and hidden from viewers |

Verified locally (2026-10-08): Flask `/detect-json` without/with wrong token → 401, `/health` → 200; observer and
detection proxies keep working with the token; production DB without bootstrap → no default login; bootstrap admin →
login, password change, old password rejected.
