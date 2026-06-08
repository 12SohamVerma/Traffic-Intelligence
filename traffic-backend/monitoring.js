/**
 * Platform monitoring — log ring buffer, service health, agent status (Phase 7)
 */
const { isAvailable: aiBridgeAvailable } = require('./ai_bridge');
const { isAvailable: advancedAiAvailable } = require('./advanced_ai_bridge');

const MAX_LOGS = 500;
const MAX_ERRORS = 100;

const logBuffer = [];
const errorBuffer = [];
let lastAgentSnapshot = null;
let lastHealthCheck = null;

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
}

async function probeServices() {
  const flaskReachable = aiBridgeAvailable();
  let pythonAdvanced = false;
  try {
    pythonAdvanced = advancedAiAvailable();
  } catch (_) {
    pythonAdvanced = false;
  }

  const health = {
    status: 'ok',
    time: new Date().toISOString(),
    services: {
      nodeApi: { status: 'ok', uptime: process.uptime() },
      flask: { status: flaskReachable ? 'ok' : 'degraded', reachable: flaskReachable },
      yolo: { status: flaskReachable ? 'ok' : 'degraded', reachable: flaskReachable },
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
