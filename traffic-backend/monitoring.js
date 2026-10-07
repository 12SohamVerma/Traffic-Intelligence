/**
 * Platform monitoring — log ring buffer, service health, agent status (Phase 7)
 */
const { isAvailable: aiBridgeAvailable } = require('./ai_bridge');
const { isAvailable: advancedAiAvailable } = require('./advanced_ai_bridge');
const axios = require('axios');

const MAX_LOGS = 500;
const MAX_ERRORS = 100;

const { dbRun, dbQuery } = require('./database');

const logBuffer = [];
const errorBuffer = [];
let lastAgentSnapshot = null;
let lastHealthCheck = null;

// Load logs from SQLite on startup
dbQuery('SELECT * FROM logs ORDER BY id DESC LIMIT 500')
  .then((rows) => {
    // Reverse rows so they are in reverse chronological order (unshifted)
    rows.reverse().forEach((r) => {
      const entry = {
        id: r.id + '-' + Math.random().toString(36).slice(2, 8),
        level: r.level,
        source: r.service,
        message: r.message,
        meta: null,
        timestamp: r.timestamp,
      };
      logBuffer.unshift(entry);
      if (r.level === 'error') {
        errorBuffer.unshift(entry);
      }
    });
    if (logBuffer.length > MAX_LOGS) logBuffer.length = MAX_LOGS;
    if (errorBuffer.length > MAX_ERRORS) errorBuffer.length = MAX_ERRORS;
    console.log('Loaded', logBuffer.length, 'system logs from SQLite.');
  })
  .catch((err) => {
    console.error('Failed to load logs from SQLite:', err.message);
  });

function pushLog(level, source, message, meta) {
  const entry = {
    id: Date.now() + '-' + Math.random().toString(36).slice(2, 8),
    level: level || 'info',
    source: source || 'system',
    message: message || '',
    meta: meta || null,
    timestamp: new Date().toISOString(),
  };
  logBuffer.unshift(entry);
  if (logBuffer.length > MAX_LOGS) logBuffer.length = MAX_LOGS;
  if (level === 'error') {
    errorBuffer.unshift(entry);
    if (errorBuffer.length > MAX_ERRORS) errorBuffer.length = MAX_ERRORS;
  }

  // Non-blocking write to SQLite logs table
  dbRun('INSERT INTO logs (timestamp, level, service, message) VALUES (?, ?, ?, ?)', [
    entry.timestamp,
    entry.level,
    entry.source,
    entry.message
  ]).catch((err) => console.error('SQLite logs write error:', err.message));

  return entry;
}

function recordAgentSnapshot(multiFrame) {
  if (!multiFrame) return;
  lastAgentSnapshot = {
    timestamp: multiFrame.timestamp || new Date().toISOString(),
    coordinationStatus: multiFrame.coordinationStatus,
    activeAgentCount: multiFrame.activeAgentCount,
    agentHealth: multiFrame.agentHealth || [],
    recommendations: (multiFrame.recommendations || []).length,
    conflictsResolved: multiFrame.conflictsResolved || 0,
    narrative: multiFrame.narrative || null,
  };

  // Non-blocking write to SQLite health_snapshots table
  dbRun('INSERT INTO health_snapshots (timestamp, agent_health_json) VALUES (?, ?)', [
    lastAgentSnapshot.timestamp,
    JSON.stringify(lastAgentSnapshot)
  ]).catch((err) => console.error('SQLite health_snapshots write error:', err.message));
}

async function probeFlask() {
  const detectUrl = process.env.PYTHON_AI_DETECT_URL || 'http://127.0.0.1:5000/detect';
  try {
    const u = new URL(detectUrl);
    u.pathname = '/health';
    u.search = '';
    const res = await axios.get(u.toString(), { timeout: 3000 });
    return { reachable: true, modelsLoaded: Number(res.data && res.data.modelsLoaded) || 0 };
  } catch (_) {
    return { reachable: false, modelsLoaded: 0 };
  }
}

async function probeServices() {
  const flask = await probeFlask();
  const flaskReachable = flask.reachable && aiBridgeAvailable();
  const yoloReady = flaskReachable && flask.modelsLoaded > 0;
  let pythonAdvanced = false;
  try {
    pythonAdvanced = flaskReachable && advancedAiAvailable();
  } catch (_) {
    pythonAdvanced = false;
  }

  const health = {
    status: 'ok',
    time: new Date().toISOString(),
    services: {
      nodeApi: { status: 'ok', uptime: process.uptime() },
      flask: { status: flaskReachable ? 'ok' : 'degraded', reachable: flaskReachable },
      yolo: { status: yoloReady ? 'ok' : 'degraded', reachable: flaskReachable, modelsLoaded: flask.modelsLoaded },
      advancedAi: { status: pythonAdvanced ? 'ok' : 'degraded', reachable: pythonAdvanced },
      socketIo: { status: 'ok' },
    },
    agents: lastAgentSnapshot,
  };

  const degraded = Object.values(health.services).some((s) => s.status !== 'ok');
  if (degraded) health.status = 'degraded';

  lastHealthCheck = health;
  pushLog(degraded ? 'warn' : 'info', 'health', 'Health probe completed', { status: health.status });
  return health;
}

function getLogs(opts) {
  opts = opts || {};
  const limit = Math.min(opts.limit || 100, MAX_LOGS);
  const level = opts.level;
  let items = logBuffer;
  if (level) items = items.filter((e) => e.level === level);
  return { logs: items.slice(0, limit), total: logBuffer.length };
}

function getErrors(limit) {
  limit = Math.min(limit || 50, MAX_ERRORS);
  return { errors: errorBuffer.slice(0, limit), total: errorBuffer.length };
}

function getAgentMonitoring() {
  return {
    snapshot: lastAgentSnapshot,
    timestamp: new Date().toISOString(),
  };
}

function getMonitoringSummary() {
  return {
    health: lastHealthCheck,
    logs: { total: logBuffer.length, recent: logBuffer.slice(0, 5) },
    errors: { total: errorBuffer.length, recent: errorBuffer.slice(0, 3) },
    agents: lastAgentSnapshot,
  };
}

const bridgeMetrics = {
  requestCount: 0,
  failures: 0,
  totalLatency: 0,
  lastExecutionTime: null,
};

function recordBridgeCall(latency, success) {
  bridgeMetrics.requestCount += 1;
  bridgeMetrics.lastExecutionTime = new Date().toISOString();
  if (success) {
    bridgeMetrics.totalLatency += latency;
  } else {
    bridgeMetrics.failures += 1;
  }
}

function getBridgeMetrics() {
  const avg = bridgeMetrics.requestCount - bridgeMetrics.failures > 0
    ? Math.round(bridgeMetrics.totalLatency / (bridgeMetrics.requestCount - bridgeMetrics.failures))
    : 0;
  return {
    requestCount: bridgeMetrics.requestCount,
    averageLatency: avg,
    failures: bridgeMetrics.failures,
    lastExecutionTime: bridgeMetrics.lastExecutionTime,
  };
}

module.exports = {
  pushLog,
  recordAgentSnapshot,
  probeServices,
  getLogs,
  getErrors,
  getAgentMonitoring,
  getMonitoringSummary,
  recordBridgeCall,
  getBridgeMetrics,
};
