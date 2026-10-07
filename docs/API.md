# API

† = operator/admin · ‡ = admin. All responses JSON unless noted.

## Auth
`POST /api/login` · `POST /api/logout` · `GET /api/me` · `GET /api/auth/profile` · `GET /api/config` · `POST /api/config`‡

## City brain (`/api/city/*`) and domain aliases

| Endpoint | Alias | Purpose |
|---|---|---|
| `GET state` | `/api/digital-twin/state` | world snapshot |
| `GET status` | | observer, OSM caches, models |
| `GET entities/:id` · `GET nearby` | `/api/digital-twin/entities`, `/api/digital-twin/nearby` | lookup |
| `GET congestion` · `GET congestion/:id` | `/api/traffic/state`, `/api/traffic/roads/:id` | traffic state |
| `GET detections` | `/api/perception/detections` | normalized perception records + volume |
| `GET events?q&status&family` · `POST events`† | `/api/events`, `/api/incidents` (GET → incident family) | fused events (priority, timeline) |
| `GET events/:id` · `GET events/:id/affected-roads` | | relationships |
| `POST events/:id/lifecycle`† · `POST events/:id/resolve`† | | INVESTIGATING / MITIGATING / RESOLVED |
| `GET predict` · `GET predict/:id?horizons=` | `/api/prediction` | forecasts |
| `GET why/road/:id` · `why/event/:id` · `why/corridor/:id` · `why/decision?action&target` | `/api/why/*` | WHY engine |
| `GET route?from&to&strategy` · `GET route/strategies` | `/api/routing/route`, `/api/routing/strategies` | strategy routing |
| `POST simulate` · `GET simulate/scenarios` · `GET simulate/history` | `/api/simulation/run`, `/api/simulation/*` | what-if |
| `GET corridors` · `GET corridors/:id` · `POST corridors`† | `/api/green-corridor`, `/api/emergency/corridors` | green corridor |
| `POST corridors/:id/{approve,reject,modify,simulate,escalate,activate,complete,cancel}`† | same aliases | operator control |
| `GET hospitals?lat&lng&n` · `GET vehicles` · `POST vehicles/:id/position`† | `/api/emergency/hospitals`, `/api/emergency/vehicles` | emergency mobility |
| `GET search?q&lat&lng` | `/api/search` | global search |
| `POST knowledge/ask` · `GET knowledge/sources` · `POST knowledge/reload`‡ | `/api/knowledge/*` | RAG |
| `POST voice` | `/api/voice` | voice intents |
| `GET cameras/:id/frame.jpg` | | camera's last annotated frame (JPEG) |

`/api/agents`, `/api/coordinator/decisions` → coordinator frame (`/api/ai/multi-agent`); `/api/lane/state` → `/api/ai/lanes`.

## Monitoring
`GET /api/health` · `/api/monitoring/{health,summary,logs,errors,agents,bridge,metrics}` — `metrics` returns measured components (node, python, yolo, observer, database, socketio, aiBridge, llm, routing) with HEALTHY/DEGRADED/OFFLINE/UNKNOWN, request rate/error rate/p50/p95, CPU, memory, event-loop delay, inference time.

## Legacy (unchanged)
`/api/ai/{combined,decisions,reasoning,multi-agent,rl-signal,voice,lanes,priority,congestion}` · `/api/route/{:profile,multi,optimize}` · `/api/cameras` · `/api/camera/:id/frame` (HTML) · `/api/location` · `/api/data-freshness` · `/api/road-closures` · `/detect`, `/detect-json`, `/detect-image`.

## Socket.IO
`combined_frame` (2 s) · `city_event` · `city_observation` · `city_vehicle` · `corridor_update` · `animal_alert` · `cameras`.
