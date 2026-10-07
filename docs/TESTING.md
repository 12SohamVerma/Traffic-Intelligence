# Testing

## Suites

| Suite | Command | Needs | Coverage |
|---|---|---|---|
| Unit (CI) | `cd traffic-backend && node city/tests/city_brain.test.js` | nothing | correlation, EVT ids/lifecycle/timeline/search, PCU/density/lanes, traffic levels, prediction refusal + probability/confidence, simulation determinism, root cause, corridor state machine + overrides + intersection plans, coordinator conflicts/safety, voice intents incl. unsafe refusal, RAG citations, API aliases — 19 tests |
| Integration | `BASE_URL=http://127.0.0.1:8080 node tests/integration.test.js` | running stack with models, replay frames, internet | auth/RBAC, SQLite, security (DB/source download, traversal, headers, rate-limit headers, malformed input), monitoring + metrics, legacy AI/routing/multi-stop, YOLO cctv/lane/satellite/alt model, Socket.IO, all pages, no fake data, city state, perception, prediction contract, event fusion + lifecycle, WHY, routing strategies, simulation persistence + determinism, corridor lifecycle + guards + overrides, search, RAG, voice, aliases, camera frames — 82 checks |
| Browser | headless Chrome over all pages and City Command / Twin interactions (console errors, search, tabs, WHY, docks) | Chrome | run during development |
| CI | `.github/workflows/ci.yml` | GitHub Actions | backend + frontend syntax, unit tests, coordinator smoke, Python compile, page presence, branding, secret/DB scan, npm audit (advisory), compose secret enforcement, Docker image builds |

## Latest results (2026-10-07)

- Unit: 19/19.
- Integration (local Node + Flask): 82/82, no server errors.
- Browser: all pages load; only console error was `favicon.ico` 404 (now served as 204).
- Docker (previous stage): legacy 46/46 and city 50/50 through nginx; restart persistence verified.

## Not covered

Physical signal control (does not exist), live RTSP cameras (none configured), external LLM providers (template default), load testing.
