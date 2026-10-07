# City World Model

`city/world_model.js` — one queryable state built only from real inputs.

| Entity | Source | Notes |
|---|---|---|
| ROAD | OSM way nearest each camera (Overpass), clipped ±150 m | name, highway class, lanes, maxspeed, oneway; OSRM `nearest` name fallback |
| LANE | default lane zones per camera + detections | occupancy; zones are uncalibrated |
| INTERSECTION | monitored camera sites | `controller.integrated: false` |
| CAMERA | deployment config + feed status | provenance live/replay/none, last frame, place hierarchy |
| VEHICLE / AMBULANCE / POLICE / FIRE | `POST /api/city/vehicles/:id/position` | speed from GPS deltas; stale after 2 min, expire after 15 min |
| HOSPITAL | OSM `amenity=hospital` (≤ 6 km) | `emergency=no` excluded from corridor destinations |
| INCIDENT | correlated incident/hazard events | |
| SIGNAL | none integrated | listed as empty `signalControllers` |
| INFRASTRUCTURE | cameras, controllers | |

Place hierarchy (country → state → city → zone → road) comes from Nominatim, cached and throttled to 1 request/s.

## APIs

| Endpoint | Purpose |
|---|---|
| `GET /api/city/state` (`/api/digital-twin/state`) | full snapshot incl. dataState |
| `GET /api/city/entities/:id` | entity lookup |
| `GET /api/city/nearby?lat&lng&radius&types` | geospatial nearby query |
| `GET /api/city/events/:id` | relationships: members, linked events, affected roads, cameras, vehicles, hospitals, corridors |
| `GET /api/city/events/:id/affected-roads` | roads within reach of an event |
| `GET /api/city/search?q=` | global search across entities |

Caches: `traffic-backend/city/cache/osm-cache.json` (7-day TTL, git-ignored). Mirrors configurable via `OVERPASS_URLS`.
