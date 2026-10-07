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
