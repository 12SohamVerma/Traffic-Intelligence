# Deployment

## Docker compose

```bash
cp .env.example .env        # set JWT_SECRET; adjust HTTP_PORT, MODELS_DIR, *_FEED_DIR
docker compose config -q    # fails if JWT_SECRET is missing
docker compose up -d --build --wait
docker compose ps           # node + flask-ai healthy
```

| Service | Image | Notes |
|---|---|---|
| nginx | nginx:1.25-alpine | publishes `${HTTP_PORT:-8080}`; rate limits; WebSocket upgrade |
| node | `Dockerfile` (node:20-trixie-slim, user `node`) | SQLite at `/var/lib/traffic` (volume `db-data`); feeds mounted read-only; knowledge base baked in |
| flask-ai | `Dockerfile.ai` (python:3.11-slim, CPU torch, user `app`) | 6 weight files bind-mounted read-only into `/app/ai_models/` |

Start order is health-gated (flask-ai → node → nginx). Services use service names (`http://flask-ai:5000`), never localhost.

## Required host files (git-ignored)

`traffic-backend/ai_models/{CCTVLAST,CCTVOB,LaneMangement,Statellite_best,Statellite_car_detection_best,Statellite_last}.pt`, replay frames `CCTV/valid/images` (and lane/satellite folders for legacy feeds).

## Environment

| Variable | Default | Purpose |
|---|---|---|
| `JWT_SECRET` | — (required) | session signing |
| `HTTP_PORT` / `AI_PORT` | 8080 / 5000 | ports |
| `CORS_ORIGIN` | empty (same-origin) | allow-list |
| `RATE_LIMIT_WINDOW_MS`, `RATE_LIMIT_AI`, `RATE_LIMIT_LOGIN` | 900000, 1500, 20 | rate limits |
| `LLM_PROVIDER`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `OLLAMA_URL` | template | explanations |
| `RTSP_CAM1…6` | — | switch a camera to LIVE |
| `CITY_OBSERVER`, `CITY_OBSERVE_INTERVAL_MS`, `CITY_ANIMAL_SCAN` | on, 5000, on | observation loop |
| `OVERPASS_URLS`, `NOMINATIM_URL`, `OSRM_BASE` | public services | external data |
| `CAMERA_VIEW_LENGTH_M`, `JAM_PCU_PER_KM_LANE`, `CAPACITY_CALIBRATION_MIN_SAMPLES` | 60, 133, 30 | congestion calibration |
| `EVENT_CORRELATION_RADIUS_M`, `EVENT_CORRELATION_WINDOW_MS`, `EVENT_RESOLVE_AFTER_MS` | 350, 900000, 600000 | fusion |
| `DETECTION_RETENTION_DAYS`, `AGENT_MEMORY_RETENTION_DAYS` | 7, 7 | retention |
| `KNOWLEDGE_DIR` | `./knowledge` | RAG corpus |

`.env` is never committed or copied into images; `.env.example` holds placeholders only.

## Verified

Fresh deployment and restart: containers healthy, 0 restarts, SQLite schema upgraded in place, events/corridors restored after restart, full regression through nginx.
