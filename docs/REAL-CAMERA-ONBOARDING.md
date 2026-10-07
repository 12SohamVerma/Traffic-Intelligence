# Real Camera Onboarding

`traffic-backend/city/camera_registry.js` · UI: `/camera-setup.html` (admin) · table `cameras`

## Camera record

`cameraId, name, location, lat, lng, sourceType, streamUrl (admin/operator see it masked, viewers never), status, model, calibrationId, lastSeen, health { consecutiveFailures, lastError, nextRetryAt, lastLatencyMs }`

| sourceType | Source | Provenance |
|---|---|---|
| REPLAY | recorded dataset frames (`CITY_REPLAY_DIR`), each replay camera gets a disjoint slice | `replay` |
| LIVE_RTSP | `rtsp://`, `rtsps://` or `http(s)://` (MJPEG) stream read by the AI service | `live` |
| IMAGE | `http(s)://` snapshot URL, or file inside `MEDIA_DIR` | `image` |
| VIDEO | file inside `MEDIA_DIR`, read sequentially (position advances each tick) | `video` |

`RTSP_CAM1…6` still switch default cameras to LIVE_RTSP (environment wins over UI edits).

## Status — derived, never asserted

| Status | Meaning |
|---|---|
| LIVE | LIVE_RTSP camera with a frame actually read and inferred in the last 60 s |
| REPLAY | recorded source (REPLAY / VIDEO / IMAGE) with a successful frame in the last 5 min |
| OFFLINE | last attempts failed; reconnect with exponential backoff 5 s → 5 min |
| UNKNOWN | never attempted, disabled, or LIVE window expired without a fresh frame |

Configuring a stream does **not** make it LIVE. The AI service opens streams with 5 s open/read timeouts (`STREAM_TIMEOUT_MS`), so one dead camera cannot stall the round-robin observer.

## API

| Endpoint | Role | Purpose |
|---|---|---|
| `GET /api/city/cameras` | any | registry with status/health |
| `GET /api/city/cameras/:id` | any | camera, latest observation, place, recent events, recent detections |
| `POST /api/city/cameras` | admin | onboard / edit (validated, audited `camera_configure`) |
| `DELETE /api/city/cameras/:id` | admin | defaults are disabled, added cameras removed (audited) |
| `POST /api/city/cameras/:id/test` | admin | real read + inference; updates health (audited) |
| `GET /api/city/cameras/:id/frame.jpg` | any | last observed frame, annotated |

Validation: id `[a-z0-9_-]{1,32}`, coordinates in range, stream scheme per type, media files must resolve inside `MEDIA_DIR` (no traversal). The AI service independently refuses any `rtsp_url` that is not a network URL or a `MEDIA_DIR` file.

## Verified

Unreachable RTSP → OFFLINE in ~5.3 s with backoff while other cameras kept reporting; an MJPEG test stream → LIVE with real detections; configuration restored after restart; viewers 403; credentials masked in every response.
