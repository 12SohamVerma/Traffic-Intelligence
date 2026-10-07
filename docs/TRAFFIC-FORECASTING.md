# Traffic Forecasting

Status: **IMPLEMENTED** (ridge autoregressive model with held-out evaluation; Holt fallback).
Every number in a forecast is **PREDICTED** and labelled as such. The LLM never produces forecast values.

## Pipeline

`traffic-backend/city/forecasting.js` → `ForecastingService`

1. **History** — rows from `city_observations` (score, vehicles, occupancy, speed_kmh) per monitored road, bucketed per minute.
2. **Features** (`FEATURE_NAMES`): bias, score_t, score_t-1, score_t-2, score_t-5, mean_10m, occupancy_t,
   vehicles_t/30, speed_t/60, speed_available, sin/cos hour-of-day, sin/cos day-of-week, incident_active
   (from incident windows in the event store).
3. **Target** — congestion score at t + h for horizons **5 / 15 / 30 / 60 min**.
4. **Split** — time-ordered 80 / 20 (no shuffling, no look-ahead).
5. **Candidates** — `persistence` (score_t+h = score_t) baseline and `ridge-ar` (closed-form ridge, λ = 1).
6. **Metrics on validation only** — MAE, RMSE, level accuracy, macro-F1 over levels
   free / light / moderate / heavy / severe.
7. **Serving rule** — ridge-AR is served for a horizon only if it beats persistence on validation RMSE and
   there are ≥ 40 training and ≥ 10 validation samples. Otherwise Holt linear extrapolation is served and the
   response carries `servedReason` explaining why.
8. **Probability / confidence** — Gaussian error model with σ = validation RMSE of the served model
   (no fixed confidence constants).

Retraining: at start-up and every `FORECAST_RETRAIN_MS` (default 30 min). Each run is persisted to
`model_evaluations`.

## API

| Method | Path | Notes |
|---|---|---|
| GET | `/api/city/predict/:entityId` | forecast per horizon with `features`, `modelVersion`, `forecastTimestamp`, `evaluation`, `servedReason` |
| GET | `/api/city/forecast/models` | per-horizon training/validation sizes, metrics, served model |
| POST | `/api/city/forecast/train` | admin; audited as `model_retrain` |

## Measured result (local run, 2026-10-07, replay footage)

| Horizon | Served | RMSE ridge-AR | RMSE persistence | macro-F1 ridge / persistence | Validation n |
|---|---|---|---|---|---|
| +5 min | ridge-ar | 0.208 | 0.321 | 0.175 / 0.067 | 16 |
| +15 / 30 / 60 min | holt-linear | — | — | — | insufficient history |

This is evidence from a small replay dataset, not a city-scale accuracy claim. Longer horizons need hours to days
of real observations before they can be evaluated.

## Limitations

- Inputs from REPLAY cameras produce forecasts of replay data; provenance is carried through.
- Live predictions need ~5 minutes of fresh observations before lag features exist.
- No external traffic feed is used; weather/events features are not yet in the model.
- When ridge-AR loses to persistence, the served fallback is Holt, which is **not itself scored on held-out data**
  (persistence won in that case). Example from a later retrain on the same replay data (411 observations):
  +5 min persistence RMSE 0.163 vs ridge-AR 0.193 → ridge not served, `servedReason` says so.
  Adding Holt as an evaluated third candidate is future work.
- Ridge horizons expose `factors`: the four largest weight × feature contributions to the predicted score.
