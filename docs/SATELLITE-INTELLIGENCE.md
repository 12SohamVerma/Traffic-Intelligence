# Satellite / Aerial Intelligence

Status: **IMPLEMENTED** for operator-uploaded aerial/satellite images. There is **no live satellite feed**;
every result is labelled with its capture time and is never shown as LIVE.

## Flow

`satellite-prediction.html` → `POST /api/city/satellite/analyze` (operator/admin, audited `satellite_analyze`)
→ Flask `/detect-json?type=satellite&model=…` (YOLO: `Statellite_best.pt`, `Statellite_car_detection_best.pt`,
`Statellite_last.pt`) → `city/satellite_intel.js` → `satellite_analyses` table.

Request body (JSON, ≤ 20 MB): `imageBase64`, `model`, optional `bounds {north,south,east,west}`, optional `capturedAt` (ISO).

## Without geo-reference

If no (valid) bounds are supplied the response is `geolocated: false`, `message: "Geolocation unavailable"`.
Only the vehicle count, mean detector confidence and pixel boxes are returned — **no map coordinates, density or
hotspots are invented**. Analyses without geo-reference are stored but never drawn on the map.

## With geo-reference

- Assumes a north-up image; detection centres are projected linearly into the bounds (span ≤ 0.2°).
- Area from haversine width × height → `density.vehiclesPerKm2`.
- Detections are binned into `SATELLITE_CELL_M` (default 100 m) cells. A cell is hot if its count
  ≥ max(3, mean + 1σ of non-empty cells). Adjacent hot cells merge (4-neighbour) into one hotspot with
  vehicle count, radius, density/km² and mean confidence. The rule is returned as `hotspotRule`.
- `affectedRoads` — monitored roads within hotspot radius + 50 m (OSM geometry when available).
- `camerasInBounds` — registered cameras inside the image footprint (for cross-checking against CCTV).

## Fusion

Hotspots are ingested as `satellite_density` events (source `satellite_ai`, provenance `satellite`) **only when
`capturedAt` is within the last 30 minutes**. Older or undated imagery is kept as a map layer only
(`fusion` field explains which).

## UI

- Satellite page: geo-reference inputs; stats show vehicle count, density/km² (or "Geolocation unavailable"),
  hotspot count, mean detector confidence. The previous fixed formulas (`count/15`, `count/20`) and the hard-coded
  "activate diversion lanes" text were removed.
- Digital Twin: "Satellite Hotspots" layer (off by default) draws the image footprint and hotspot circles from
  `GET /api/city/satellite/hotspots`, labelled `SATELLITE (capture time …)`.
- AI Operations Center: latest geo-referenced analysis from the server (replaces the localStorage summary).

## Limitations

- No orthorectification / rotation: oblique or rotated imagery will be projected inaccurately.
- Model trained on drone (DJI) imagery; accuracy on true satellite resolution is not evaluated here.
