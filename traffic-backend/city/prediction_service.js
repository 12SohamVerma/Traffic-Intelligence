/**
 * Prediction service with a pluggable model interface.
 *
 * A model is { name, method, predict(series, horizonsMin) -> Promise<result[]|null> } where
 * series = [{ t: epochMs, value: 0..1 }] (observed history only) and each result is
 * { horizonMin, value, lower, upper, confidence } or { horizonMin, available:false, reason }.
 *
 * The built-in model is Holt's linear exponential smoothing over 1-minute buckets of observed
 * congestion. It never forecasts further ahead than the length of observed history and
 * returns `available:false` with a reason instead of guessing.
 */
const { levelLabel } = require('./congestion_pipeline');

const HORIZONS = [5, 15, 30, 60];
const HEAVY_THRESHOLD = 0.6;
const LEVEL_BOUNDS = { free: [-Infinity, 0.2], light: [0.2, 0.4], moderate: [0.4, 0.6], heavy: [0.6, 0.8], severe: [0.8, Infinity] };

// Standard normal CDF (Abramowitz & Stegun 7.1.26 erf approximation, |error| < 1.5e-7).
function normCdf(z) {
  if (z === Infinity) return 1;
  if (z === -Infinity) return 0;
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const erf = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return z >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}
const BUCKET_MS = 60 * 1000;
const MIN_BUCKETS = 6;

function bucketize(series) {
  const buckets = new Map();
  series.forEach((p) => {
    if (p.value == null || !Number.isFinite(p.value)) return;
    const k = Math.floor(p.t / BUCKET_MS);
    const b = buckets.get(k) || { sum: 0, n: 0 };
    b.sum += p.value;
    b.n += 1;
    buckets.set(k, b);
  });
  const keys = [...buckets.keys()].sort((a, b) => a - b);
  if (!keys.length) return [];
  // carry last value across short gaps (≤ 3 min); longer gaps restart the series
  let out = [];
  let lastObservedK = null;
  for (let k = keys[0]; k <= keys[keys.length - 1]; k++) {
    if (buckets.has(k)) {
      const b = buckets.get(k);
      out.push({ k, value: b.sum / b.n, observed: true });
      lastObservedK = k;
    } else if (lastObservedK != null && k - lastObservedK <= 3) {
      out.push({ k, value: out[out.length - 1].value, observed: false });
    } else {
      out = [];
      lastObservedK = null;
    }
  }
  // drop trailing carried buckets so the series ends on a real observation
  while (out.length && !out[out.length - 1].observed) out.pop();
  return out;
}

const holtLinear = {
  name: 'holt-linear',
  method: "Holt's linear exponential smoothing (α=0.5, β=0.2) over 1-min buckets of observed congestion score",
  async predict(series, horizons) {
    const b = bucketize(series);
    if (b.length < MIN_BUCKETS) {
      return horizons.map((h) => ({
        horizonMin: h,
        available: false,
        reason: `insufficient history: need ≥ ${MIN_BUCKETS} min of contiguous observations, have ${b.length}`,
      }));
    }
    const alpha = 0.5;
    const beta = 0.2;
    let level = b[0].value;
    let trend = b[1].value - b[0].value;
    let sse = 0;
    for (let i = 1; i < b.length; i++) {
      const forecast = level + trend;
      sse += (b[i].value - forecast) ** 2;
      const prevLevel = level;
      level = alpha * b[i].value + (1 - alpha) * (level + trend);
      trend = beta * (level - prevLevel) + (1 - beta) * trend;
    }
    const rmse = Math.sqrt(sse / (b.length - 1));
    const spanMin = b.length;
    return horizons.map((h) => {
      if (h > spanMin) {
        return {
          horizonMin: h,
          available: false,
          reason: `horizon ${h} min exceeds observed history (${spanMin} min); not extrapolating`,
        };
      }
      const raw = level + trend * h;
      const value = Math.max(0, Math.min(1, raw));
      // Gaussian error model from in-sample one-step residuals, growing with √h.
      const sigma = Math.max(0.01, rmse * Math.sqrt(h));
      const band = 1.96 * sigma;
      const lvl = levelLabel(value);
      const [lo, hi] = LEVEL_BOUNDS[lvl];
      const confidence = normCdf((hi - value) / sigma) - normCdf((lo - value) / sigma);
      const probability = 1 - normCdf((HEAVY_THRESHOLD - value) / sigma);
      return {
        horizonMin: h,
        available: true,
        value: Math.round(value * 100) / 100,
        lower: Math.round(Math.max(0, value - band) * 100) / 100,
        upper: Math.round(Math.min(1, value + band) * 100) / 100,
        sigma: Math.round(sigma * 1000) / 1000,
        confidence: Math.round(confidence * 100) / 100,
        probability: Math.round(probability * 100) / 100,
        factors: [
          { factor: 'observed history', value: `${b.length} min of 1-min buckets` },
          { factor: 'trend', value: `${trend >= 0 ? '+' : ''}${(trend * 100).toFixed(2)} score-points/min` },
          { factor: 'in-sample error (rmse)', value: Math.round(rmse * 1000) / 1000 },
        ],
      };
    });
  },
};

class PredictionService {
  constructor({ seriesFor }) {
    this.seriesFor = seriesFor; // (entityId) -> { series:[{t,value}], provenance }
    this.models = [holtLinear];
  }

  /** Register a better model (e.g. a trained LSTM). Models registered later take precedence. */
  registerModel(model) {
    if (!model || typeof model.predict !== 'function' || !model.name) throw new Error('invalid model');
    this.models = [model, ...this.models.filter((m) => m.name !== model.name)];
  }

  async predict(entityId, horizons = HORIZONS) {
    const src = this.seriesFor(entityId);
    const generatedAt = new Date().toISOString();
    if (!src || !src.series || !src.series.length) {
      return {
        entityId,
        available: false,
        reason: 'No live data available',
        generatedAt,
        horizons: horizons.map((h) => ({ horizonMin: h, available: false, reason: 'No live data available' })),
      };
    }
    for (const model of this.models) {
      let results;
      try {
        results = await model.predict(src.series, horizons);
      } catch (_) {
        results = null;
      }
      if (!results) continue;
      const any = results.some((r) => r.available);
      const last = src.series[src.series.length - 1];
      return {
        entityId,
        available: any,
        model: model.name,
        method: model.method,
        provenance: src.provenance || 'derived',
        generatedAt,
        input: {
          observations: src.series.length,
          from: new Date(src.series[0].t).toISOString(),
          to: new Date(last.t).toISOString(),
          lastValue: Math.round(last.value * 100) / 100,
        },
        location: src.location || null,
        horizons: results.map((r) => (r.available ? {
          ...r,
          level: levelLabel(r.value),
          predictedLevel: levelLabel(r.value).toUpperCase(),
          horizon: `+${r.horizonMin}m`,
          location: src.location || null,
          timestamp: new Date(last.t + r.horizonMin * 60000).toISOString(),
          confidenceMethod: 'P(actual level in predicted band) under Gaussian residual error',
          probabilityMethod: 'P(score ≥ 0.6, heavy or worse) under Gaussian residual error',
        } : r)),
      };
    }
    return { entityId, available: false, reason: 'no prediction model produced a result', generatedAt, horizons: [] };
  }
}

module.exports = { PredictionService, holtLinear, bucketize, HORIZONS };
