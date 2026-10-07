# Public Transport (GTFS / GTFS-Realtime)

Status: **INTEGRATED (adapter)** — no public-transport feed is configured in this deployment, so the platform shows
**"Public transport data unavailable"** by default. With a feed configured it serves real stops, routes and vehicle
positions. Verified end-to-end only against a synthetic TEST DATA feed (`city/tests/fixtures/gtfs`).

## Configuration (server-side only)

| Variable | Meaning |
|---|---|
| `TRANSIT_GTFS_DIR` | unzipped GTFS static feed (`stops.txt`, `routes.txt`, `trips.txt`, `stop_times.txt`) |
| `TRANSIT_GTFS_RT_URL` | GTFS-RT VehiclePositions endpoint (protobuf) |
| `TRANSIT_GTFS_RT_HEADERS` | optional JSON headers (e.g. an API key) — never sent to the browser |
| `TRANSIT_RT_INTERVAL_MS` | realtime poll interval (default 30 s) |

For Delhi, the Open Transit Data portal (otd.delhi.gov.in) publishes DTC/cluster bus GTFS + GTFS-RT after
registration; its key would go in `TRANSIT_GTFS_RT_HEADERS` / URL on the server.

## Implementation — `traffic-backend/city/transit.js`

- GTFS static: streaming CSV reader (quoted fields, BOM); builds stop → route mapping from `stop_times` → `trips`.
- GTFS-RT: minimal protobuf wire-format decoder for `FeedMessage.entity[].vehicle` (trip/route id, position,
  speed m/s → km/h, timestamp, vehicle id/label). No extra npm dependency.
- Failures keep the last good realtime snapshot and report `lastError`; nothing is synthesized.

## API

| Path | Returns |
|---|---|
| `GET /api/city/transit` | status of static + realtime feeds (or unavailable + reason) |
| `GET /api/city/transit/stops?lat&lng&radius` | stops (≤ 2 km) with serving routes |
| `GET /api/city/transit/vehicles` | GTFS-RT vehicle positions with feed timestamp |
| `GET /api/city/transit/affected` | GTFS routes serving stops within 150 m of observed heavy/severe roads |

Also: `transit` in `/api/city/state`, Socket.IO `transit_vehicles`, Digital Twin layer "Public Transport (GTFS)".

## Not implemented

- Schedule adherence / delay prediction per trip (needs TripUpdates + calendar handling).
- Zipped feed ingestion (unzip before pointing `TRANSIT_GTFS_DIR`).
