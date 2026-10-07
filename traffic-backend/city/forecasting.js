/**
 * Forecasting engine — trained on actual observation history, evaluated on held-out data.
 *
 * Model interface (stable; an LSTM / TCN / Transformer / GNN can implement it later):
 *   { name, version, fit(samples) → { trained, reason? }, predict(featureRow) → value 0..1, residualStd }
 *
 * Pipeline per horizon h ∈ {5, 15, 30, 60} min:
 *   SQLite city_observations → 1-min buckets per road → feature rows → time-ordered split (80/20)
 *   → fit candidates (persistence baseline, ridge-AR) → MAE / RMSE / level accuracy / macro-F1 on
 *   the held-out 20 % → serve ridge-AR only if it beats persistence on that horizon.
 * Nothing is reported unless it was computed from real validation samples.
 */
const { levelLabel, LEVELS } = require('./congestion_pipeline');

const HORIZONS = [5, 15, 30, 60];
const MIN_TRAIN = 40;
const MIN_VALID = 10;
const LAGS = [0, 1, 2, 5];
const FEATURE_NAMES = ['bias', 'score_t', 'score_t-1', 'score_t-2', 'score_t-5', 'mean_10m', 'occupancy_t', 'vehicles_t/30',
  'speed_t/60', 'speed_available', 'sin_hour', 'cos_hour', 'sin_dow', 'cos_dow', 'incident_active'];
const HEAVY = 0.6;
const LEVEL_BOUNDS = { free: [-Infinity, 0.2], light: [0.2, 0.4], moderate: [0.4, 0.6], heavy: [0.6, 0.8], severe: [0.8, Infinity] };

function normCdf(z) {
  if (z === Infinity) return 1;
  if (z === -Infinity) return 0;
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const erf = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return z >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}

/** rows: [{t, score, vehicleCount, occupancy, speed}] → Map(minuteKey → bucket) */
function bucketize(rows) {
  const m = new Map();
  rows.forEach((r) => {
    const k = Math.floor(r.t / 60000);
    const b = m.get(k) || { k, n: 0, score: 0, veh: 0, occ: 0, occN: 0, spd: 0, spdN: 0 };
    b.n += 1;
    b.score += r.score;
    b.veh += r.vehicleCount || 0;
    if (r.occupancy != null) { b.occ += r.occupancy; b.occN += 1; }
    if (r.speed != null) { b.spd += r.speed; b.spdN += 1; }
    m.set(k, b);
  });
  m.forEach((b) => {
    b.score /= b.n;
    b.veh /= b.n;
    b.occ = b.occN ? b.occ / b.occN : null;
    b.spd = b.spdN ? b.spd / b.spdN : null;
  });
  return m;
}

/** Feature vector at minute k (null when required lags are missing). */
function featuresAt(buckets, k, incidentAt) {
  const lag = LAGS.map((l) => buckets.get(k - l));
  if (lag.some((b) => !b)) return null;
  const recent = [];
  for (let i = 0; i < 10; i++) { const b = buckets.get(k - i); if (b) recent.push(b.score); }
  const now = lag[0];
  const d = new Date(k * 60000);
  const hour = d.getHours() + d.getMinutes() / 60;
  const dow = d.getDay();
  return [
    1, now.score, lag[1].score, lag[2].score, lag[3].score,
    recent.reduce((a, b) => a + b, 0) / recent.length,
    now.occ == null ? 0 : now.occ,
    now.veh / 30,
    now.spd == null ? 0 : now.spd / 60,
    now.spd == null ? 0 : 1,
    Math.sin((2 * Math.PI * hour) / 24), Math.cos((2 * Math.PI * hour) / 24),
    Math.sin((2 * Math.PI * dow) / 7), Math.cos((2 * Math.PI * dow) / 7),
    incidentAt && incidentAt(k * 60000) ? 1 : 0,
  ];
}

// ---------- models ----------
const persistence = {
  name: 'persistence',
  version: '1.0',
  fit(samples) { this.residualStd = std(samples.map((s) => s.y - s.x[1])); return { trained: true }; },
  predict(x) { return x[1]; },
};

function std(a) {
  if (a.length < 2) return null;
  const m = a.reduce((s, v) => s + v, 0) / a.length;
  return Math.sqrt(a.reduce((s, v) => s + (v - m) ** 2, 0) / (a.length - 1));
}

/** Ridge regression (closed form, λ on non-bias terms) — deterministic, trained on real samples. */
function makeRidge(lambda = 1.0) {
  return {
    name: 'ridge-ar',
    version: '1.0',
    weights: null,
    fit(samples) {
      if (samples.length < MIN_TRAIN) return { trained: false, reason: `needs ≥ ${MIN_TRAIN} training samples, have ${samples.length}` };
      const p = samples[0].x.length;
      const A = Array.from({ length: p }, () => new Array(p).fill(0));
      const b = new Array(p).fill(0);
      samples.forEach(({ x, y }) => {
        for (let i = 0; i < p; i++) {
          b[i] += x[i] * y;
          for (let j = 0; j < p; j++) A[i][j] += x[i] * x[j];
        }
      });
      for (let i = 1; i < p; i++) A[i][i] += lambda;
      this.weights = solve(A, b);
      if (!this.weights) return { trained: false, reason: 'singular system' };
      this.residualStd = std(samples.map((s) => s.y - this.predict(s.x)));
      return { trained: true };
    },
    predict(x) {
      let v = 0;
      for (let i = 0; i < x.length; i++) v += this.weights[i] * x[i];
      return Math.max(0, Math.min(1, v));
    },
  };
}

function solve(A, b) {
  const n = b.length;
  const M = A.map((r, i) => r.concat([b[i]]));
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-12) return null;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c] / M[c][c];
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((r, i) => r[n] / r[i]);
}

// ---------- evaluation ----------
function evaluate(model, valid) {
  const err = valid.map((s) => model.predict(s.x) - s.y);
  const mae = err.reduce((a, e) => a + Math.abs(e), 0) / err.length;
  const rmse = Math.sqrt(err.reduce((a, e) => a + e * e, 0) / err.length);
  const truth = valid.map((s) => levelLabel(s.y));
  const pred = valid.map((s) => levelLabel(model.predict(s.x)));
  const accuracy = truth.filter((t, i) => t === pred[i]).length / truth.length;
  const f1s = LEVELS.filter((l) => truth.includes(l) || pred.includes(l)).map((l) => {
    const tp = truth.filter((t, i) => t === l && pred[i] === l).length;
    const fp = pred.filter((p, i) => p === l && truth[i] !== l).length;
    const fn = truth.filter((t, i) => t === l && pred[i] !== l).length;
    return tp ? (2 * tp) / (2 * tp + fp + fn) : 0;
  });
  const r = (v) => Math.round(v * 1000) / 1000;
  return { mae: r(mae), rmse: r(rmse), levelAccuracy: r(accuracy), macroF1: r(f1s.reduce((a, b) => a + b, 0) / Math.max(1, f1s.length)), samples: valid.length };
}

class ForecastingService {
  /**
   * @param {object} o { loadHistory: async () => { [segmentId]: rows }, incidentAt: (segmentId) => (t) => bool, fallback: PredictionService, db }
   */
  constructor({ loadHistory, incidentAt, fallback, db }) {
    this.loadHistory = loadHistory;
    this.incidentAt = incidentAt || (() => null);
    this.fallback = fallback;
    this.db = db;
    this.models = {}; // horizon -> { served, ridge, persistence, evaluation }
    this.trainedAt = null;
    this.trainingSummary = null;
  }

  /** Build (x, y, t) samples for one horizon across all segments, time-ordered. */
  _samples(history, h) {
    const out = [];
    Object.entries(history).forEach(([seg, rows]) => {
      const buckets = bucketize(rows);
      const inc = this.incidentAt(seg);
      buckets.forEach((b, k) => {
        const target = buckets.get(k + h);
        if (!target) return;
        const x = featuresAt(buckets, k, inc);
        if (x) out.push({ x, y: target.score, t: k, seg });
      });
    });
    return out.sort((a, b) => a.t - b.t);
  }

  async train() {
    const history = await this.loadHistory();
    const summary = { trainedAt: new Date().toISOString(), segments: Object.keys(history).length, observations: Object.values(history).reduce((s, r) => s + r.length, 0), horizons: {} };
    for (const h of HORIZONS) {
      const all = this._samples(history, h);
      const cut = Math.floor(all.length * 0.8);
      const train = all.slice(0, cut);
      const valid = all.slice(cut);
      const entry = { horizonMin: h, totalSamples: all.length, trainSamples: train.length, validSamples: valid.length, served: 'holt-linear', evaluation: null, reason: null };
      if (valid.length < MIN_VALID || train.length < MIN_TRAIN) {
        entry.reason = `insufficient history: ${train.length} train / ${valid.length} validation samples (need ≥ ${MIN_TRAIN} / ≥ ${MIN_VALID})`;
      } else {
        const base = Object.create(persistence);
        base.fit(train);
        const ridge = makeRidge(1.0);
        const fit = ridge.fit(train);
        const evalBase = evaluate(base, valid);
        const evalRidge = fit.trained ? evaluate(ridge, valid) : null;
        entry.evaluation = { persistence: evalBase, 'ridge-ar': evalRidge, split: 'time-ordered 80/20', validFrom: new Date(valid[0].t * 60000).toISOString(), validTo: new Date(valid[valid.length - 1].t * 60000).toISOString() };
        if (evalRidge && evalRidge.rmse < evalBase.rmse) {
          // refit on all data for serving; residual std from validation error (honest uncertainty)
          const served = makeRidge(1.0);
          served.fit(all);
          served.residualStd = evalRidge.rmse;
          entry.served = 'ridge-ar';
          entry.model = served;
        } else {
          entry.reason = evalRidge ? `ridge-ar did not beat persistence on validation (RMSE ${evalRidge.rmse} vs ${evalBase.rmse})` : fit.reason;
        }
      }
      this.models[h] = entry;
      summary.horizons[h] = { ...entry, model: undefined };
      if (this.db) {
        this.db.dbRun('INSERT INTO model_evaluations (timestamp, horizon_min, served, json) VALUES (?, ?, ?, ?)',
          [summary.trainedAt, h, entry.served, JSON.stringify(summary.horizons[h])]).catch(() => {});
      }
    }
    this.trainedAt = summary.trainedAt;
    this.trainingSummary = summary;
    this._history = history;
    return summary;
  }

  /** Same response contract as PredictionService, plus features / modelVersion / forecastTimestamp. */
  async predict(entityId, horizons = HORIZONS) {
    const base = await this.fallback.predict(entityId, horizons);
    const seg = entityId.replace(/^seg-/, '');
    const rows = (await this.loadHistory(seg))[seg] || [];
    const buckets = bucketize(rows);
    const lastK = Math.max(...buckets.keys(), -Infinity);
    const x = Number.isFinite(lastK) ? featuresAt(buckets, lastK, this.incidentAt(seg)) : null;
    const generated = new Date().toISOString();
    const hs = (base.horizons || []).map((hb) => {
      const m = this.models[hb.horizonMin];
      const served = m && m.served === 'ridge-ar' && m.model && x && Date.now() - lastK * 60000 < 3 * 60000;
      if (!served) {
        return { ...hb, modelVersion: hb.available ? 'holt-linear@1.0' : null, forecastTimestamp: generated, evaluation: m ? m.evaluation : null, servedReason: m ? m.reason : 'model not trained yet' };
      }
      const v = m.model.predict(x);
      const sigma = Math.max(0.01, m.model.residualStd || 0.01);
      const lvl = levelLabel(v);
      const [lo, hi] = LEVEL_BOUNDS[lvl];
      return {
        horizonMin: hb.horizonMin,
        horizon: `+${hb.horizonMin}m`,
        available: true,
        value: Math.round(v * 100) / 100,
        lower: Math.round(Math.max(0, v - 1.96 * sigma) * 100) / 100,
        upper: Math.round(Math.min(1, v + 1.96 * sigma) * 100) / 100,
        sigma: Math.round(sigma * 1000) / 1000,
        level: lvl,
        predictedLevel: lvl.toUpperCase(),
        probability: Math.round((1 - normCdf((HEAVY - v) / sigma)) * 100) / 100,
        confidence: Math.round((normCdf((hi - v) / sigma) - normCdf((lo - v) / sigma)) * 100) / 100,
        features: Object.fromEntries(FEATURE_NAMES.map((n, i) => [n, Math.round(x[i] * 1000) / 1000])),
        factors: FEATURE_NAMES.map((n, i) => ({ factor: n, value: Math.round(m.model.weights[i] * x[i] * 1000) / 1000 }))
          .filter((f) => f.factor !== 'bias' && f.value !== 0).sort((p, q) => Math.abs(q.value) - Math.abs(p.value)).slice(0, 4)
          .map((f) => ({ factor: f.factor + ' (contribution)', value: f.value })),
        modelVersion: `ridge-ar@${m.model.version} (trained ${this.trainedAt})`,
        forecastTimestamp: generated,
        timestamp: new Date(lastK * 60000 + hb.horizonMin * 60000).toISOString(),
        location: base.location || null,
        evaluation: m.evaluation,
        confidenceMethod: 'P(actual level in predicted band), σ = validation RMSE',
        probabilityMethod: 'P(score ≥ 0.6), σ = validation RMSE',
      };
    });
    const anyRidge = hs.some((h) => String(h.modelVersion || '').startsWith('ridge'));
    return {
      ...base,
      horizons: hs,
      model: anyRidge ? 'ridge-ar' : base.model,
      method: anyRidge ? 'ridge autoregression on lagged score/occupancy/vehicles/speed + time-of-day features where it beat persistence on held-out data; Holt fallback elsewhere (see modelVersion per horizon)' : base.method,
      available: hs.some((h) => h.available),
    };
  }

  summary() {
    return this.trainingSummary || { trainedAt: null, message: 'model not trained yet', horizons: {} };
  }
}

module.exports = { ForecastingService, makeRidge, persistence, evaluate, featuresAt, bucketize, FEATURE_NAMES, HORIZONS };
