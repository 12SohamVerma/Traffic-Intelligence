/**
 * Operational metrics — measured, never synthesized.
 * Health states: HEALTHY | DEGRADED | OFFLINE | UNKNOWN
 */
const { monitorEventLoopDelay } = require('perf_hooks');
const axios = require('axios');

const WINDOW_MS = 5 * 60 * 1000;
const loop = monitorEventLoopDelay({ resolution: 20 });
loop.enable();

const samples = []; // { t, group, ms, status }
let lastCpu = process.cpuUsage();
let lastCpuAt = Date.now();
let osrmProbe = { state: 'UNKNOWN', latencyMs: null, checkedAt: null };

function groupOf(path) {
  if (path.startsWith('/api/city/')) return 'city';
  if (path.startsWith('/api/ai/')) return 'ai';
  if (path.startsWith('/api/route')) return 'routing';
  if (path.startsWith('/api/monitoring')) return 'monitoring';
  if (path.startsWith('/detect')) return 'detection';
  if (path.startsWith('/api/')) return 'api';
  return null; // static assets are not tracked
}

function middleware(req, res, next) {
  const group = groupOf(req.path);
  if (!group) return next();
  const start = process.hrtime.bigint();
  res.on('finish', () => {
    samples.push({ t: Date.now(), group, ms: Number(process.hrtime.bigint() - start) / 1e6, status: res.statusCode });
    const cutoff = Date.now() - WINDOW_MS;
    while (samples.length && samples[0].t < cutoff) samples.shift();
  });
  next();
}

function pct(arr, p) {
  if (!arr.length) return null;
  const s = arr.slice().sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.floor(s.length * p))] * 10) / 10;
}

function requestStats() {
  const groups = {};
  samples.forEach((x) => { (groups[x.group] = groups[x.group] || []).push(x); });
  const minutes = WINDOW_MS / 60000;
  const out = {};
  Object.entries(groups).forEach(([g, list]) => {
    const errors = list.filter((x) => x.status >= 500).length;
    out[g] = {
      requests: list.length,
      perMinute: Math.round((list.length / minutes) * 10) / 10,
      errorRate: Math.round((errors / list.length) * 1000) / 1000,
      p50ms: pct(list.map((x) => x.ms), 0.5),
      p95ms: pct(list.map((x) => x.ms), 0.95),
    };
  });
  return { windowMinutes: minutes, groups: out };
}

function processStats() {
  const now = Date.now();
  const cpu = process.cpuUsage(lastCpu);
  const elapsedMs = now - lastCpuAt;
  lastCpu = process.cpuUsage();
  lastCpuAt = now;
  const mem = process.memoryUsage();
  return {
    cpuPercent: elapsedMs > 0 ? Math.round(((cpu.user + cpu.system) / 1000 / elapsedMs) * 1000) / 10 : null,
    rssMb: Math.round(mem.rss / 1048576),
    heapUsedMb: Math.round(mem.heapUsed / 1048576),
    eventLoopDelayMs: { p50: Math.round(loop.percentile(50) / 1e5) / 10, p99: Math.round(loop.percentile(99) / 1e5) / 10 },
    uptimeSec: Math.round(process.uptime()),
  };
}

async function probeOsrm() {
  const base = process.env.OSRM_BASE || 'https://router.project-osrm.org';
  const t0 = Date.now();
  try {
    await axios.get(`${base}/nearest/v1/driving/77.209,28.6139?number=1`, { timeout: 8000 });
    osrmProbe = { state: 'HEALTHY', latencyMs: Date.now() - t0, checkedAt: new Date().toISOString() };
  } catch (err) {
    osrmProbe = { state: 'OFFLINE', latencyMs: null, checkedAt: new Date().toISOString(), error: err.message };
  }
}
setInterval(() => probeOsrm().catch(() => {}), 60000).unref();
probeOsrm().catch(() => {});

async function dbStats(dbQuery) {
  const t0 = Date.now();
  try {
    await dbQuery('SELECT 1');
    return { state: 'HEALTHY', latencyMs: Date.now() - t0 };
  } catch (err) {
    return { state: 'OFFLINE', error: err.message };
  }
}

/**
 * @param {object} deps { dbQuery, io, brain, monitoring }
 */
async function snapshot({ dbQuery, io, brain, monitoring }) {
  const health = monitoring && monitoring.getMonitoringSummary ? monitoring.getMonitoringSummary().health : null;
  const svc = (health && health.services) || {};
  const obs = brain ? brain.observer.stats : null;
  const llmProvider = (process.env.LLM_PROVIDER || 'template').toLowerCase();
  const db = await dbStats(dbQuery);
  const reqs = requestStats();
  const apiErr = Object.values(reqs.groups).reduce((m, g) => Math.max(m, g.errorRate), 0);
  const proc = processStats();
  const bridge = monitoring && monitoring.getBridgeMetrics ? monitoring.getBridgeMetrics() : null;

  const components = {
    node: { state: apiErr > 0.05 || proc.eventLoopDelayMs.p99 > 200 ? 'DEGRADED' : 'HEALTHY', ...proc },
    python: { state: svc.flask ? (svc.flask.status === 'ok' ? 'HEALTHY' : 'OFFLINE') : 'UNKNOWN' },
    yolo: {
      state: svc.yolo ? (svc.yolo.status === 'ok' ? 'HEALTHY' : 'DEGRADED') : 'UNKNOWN',
      modelsLoaded: svc.yolo ? svc.yolo.modelsLoaded : null,
      inferenceMs: obs ? { last: obs.lastInferenceMs ?? null, mean: obs.meanInferenceMs ?? null, samples: obs.ok } : null,
    },
    observer: obs ? {
      state: !obs.lastAt ? 'UNKNOWN' : obs.failed > obs.ok ? 'DEGRADED' : 'HEALTHY',
      ticks: obs.ticks, ok: obs.ok, failed: obs.failed, lastError: obs.lastError, lastAt: obs.lastAt,
      queueDepth: brain.observer.busy ? 1 : 0,
    } : { state: 'UNKNOWN' },
    database: db,
    socketio: { state: io ? 'HEALTHY' : 'UNKNOWN', clients: io ? io.engine.clientsCount : null },
    aiBridge: bridge ? { state: bridge.requestCount ? (bridge.failures / bridge.requestCount > 0.2 ? 'DEGRADED' : 'HEALTHY') : 'UNKNOWN', ...bridge } : { state: 'UNKNOWN' },
    llm: { state: llmProvider === 'template' ? 'HEALTHY' : 'UNKNOWN', provider: llmProvider, note: llmProvider === 'template' ? 'deterministic template (no external LLM configured)' : 'external provider is not probed; failures fall back to template' },
    routing: osrmProbe,
  };
  const states = Object.values(components).map((c) => c.state);
  return {
    timestamp: new Date().toISOString(),
    overall: states.includes('OFFLINE') ? 'DEGRADED' : states.includes('DEGRADED') ? 'DEGRADED' : 'HEALTHY',
    components,
    requests: reqs,
  };
}

module.exports = { middleware, snapshot, requestStats, processStats };
