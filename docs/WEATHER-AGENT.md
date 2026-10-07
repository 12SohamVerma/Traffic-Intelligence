# Weather Adapter & Weather Agent

Status: **INTEGRATED** (Open-Meteo, keyless). Weather values are **model-based current conditions** from the
provider, not a local weather station; every display carries provider and observation time.

## Adapter — `traffic-backend/city/weather.js`

| Provider | Select with | Notes |
|---|---|---|
| `open-meteo` (default) | `WEATHER_PROVIDER=open-meteo` | `api.open-meteo.com/v1/forecast` `current=` block, 15-min resolution, no API key |
| `none` | `WEATHER_PROVIDER=none` | always "Weather data unavailable" |

Location: centroid of enabled cameras. Refresh: `WEATHER_TTL_MS` (default 10 min); pushed over Socket.IO as `weather`.

Normalized snapshot (`GET /api/city/weather`, also `weather` in `/api/city/state`):
`provider, observedAt, fetchedAt, temperatureC, precipitationMmH` (interval precipitation scaled to mm/h)`,
visibilityM, windKmh, cloudCoverPct, weatherCode, condition, gridPoint, impact, label`.

Failure handling: on provider error the last good snapshot is kept; after 3 × TTL it becomes
`available: false` with the reason. No values are ever filled in when nothing was fetched.

## Traffic impact (estimate)

`trafficImpact()` — approximate multipliers in the spirit of HCM 2010 Ch. 10 (not calibrated locally):

| Condition | Capacity × | Free-flow speed × |
|---|---|---|
| light rain < 2.5 mm/h | 0.95 | 0.95 |
| moderate rain < 7.6 mm/h | 0.90 | 0.90 |
| heavy rain ≥ 7.6 mm/h | 0.85 | 0.85 |
| visibility < 1 km / < 500 m / < 200 m | 0.95 / 0.90 / 0.88 | 0.95 / 0.90 / 0.85 |
| fog code without visibility drop | 0.95 | 0.95 |
| wind ≥ 50 km/h | — | 0.95 |

## Consumers

- **Weather Agent** (`agents/weather_agent.js`, 10th operational agent): observation every cycle; a
  `weather_advisory` proposal only when conditions are adverse. Its confidence is `heuristic-default`
  (the impact estimate has no measured accuracy). Unavailable weather → observation only, no proposals.
- **Root cause**: `adverse_weather` contributing cause with the provider/time in its evidence.
- **Simulation**: scenario `weather` — `params.capacityFactor` for a what-if, otherwise the current estimate
  (409 if weather is unavailable). Labelled SIMULATION.
- **UI**: City Command top strip "Weather" (hover shows provider, observation time and method);
  AI Operations Center agent pill/graph node "Weather".
