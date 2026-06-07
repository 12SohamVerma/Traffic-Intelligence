/**
 * Multi-Agent Traffic Coordination
 * Cooperative agents: Traffic, Emergency, Prediction, Routing, CCTV Monitoring
 */

const { runAgenticDecisions } = require('./traffic_agent');

const AGENT_IDS = ['traffic', 'emergency', 'prediction', 'routing', 'cctv'];

function routingAgent(ctx) {
  const msgs = [];
  const high = (ctx.congestion || []).filter((s) => (s.level || 0) >= 0.65);
  high.forEach((seg) => {
    msgs.push({
      agent: 'routing',
      action: 'suggest_alternate_route',
      target: seg.id,
      message: `Routing agent: divert flow away from ${seg.name} — ${seg.suggestion || 'use parallel corridor'}`,
      priority: 'high',
    });
  });
  return msgs;
}

function cctvMonitoringAgent(ctx) {
  const msgs = [];
  const cams = ctx.cameras || [];
  const yolo = ctx.yoloByCamera || {};
  cams.forEach((cam) => {
    const d = yolo[cam.id];
    if (d && d.vehicle_count > 25) {
      msgs.push({
        agent: 'cctv',
        action: 'high_density_alert',
        cameraId: cam.id,
        message: `CCTV agent: ${cam.name} shows ${d.vehicle_count} vehicles — escalate to traffic agent`,
        priority: 'medium',
      });
    }
  });
  return msgs;
}

function formatCoordinationPanel(bus, ctx) {
  const lines = [];
  const emerg = bus.find((m) => m.emergency);
  if (emerg) lines.push(`Emergency: ${emerg.message || emerg.recommendation || 'clearance active'}`);
  bus.filter((m) => m.triggeredBy === 'emergency').slice(0, 2).forEach((m) => lines.push(m.message));
  bus.filter((m) => m.agent === 'routing').slice(0, 2).forEach((m) => lines.push(m.message));
  bus.filter((m) => m.agent === 'cctv').slice(0, 1).forEach((m) => lines.push(m.message));
  bus.filter((m) => m.agent === 'predictive').slice(0, 1).forEach((m) => lines.push(m.detail || m.recommendation));
  if (!lines.length) return (ctx.panel || []).slice(0, 4);
  return [...new Set(lines.filter(Boolean))].slice(0, 8);
}

function coordinateAgents(ctx) {
  const base = runAgenticDecisions(ctx);
  const bus = [...(base.decisions || []), ...routingAgent(ctx), ...cctvMonitoringAgent(ctx)];

  const emergency = bus.filter((m) => m.emergency || m.agent === 'emergency');
  if (emergency.length) {
    bus.push({
      agent: 'traffic',
      action: 'clear_signal_for_emergency',
      message: 'Traffic agent: adjusting signals per emergency agent clearance request',
      priority: 'critical',
      triggeredBy: 'emergency',
    });
    bus.push({
      agent: 'routing',
      action: 'hold_corridor',
      message: 'Routing agent: reserving corridor — alternate roads suggested for general traffic',
      priority: 'high',
      triggeredBy: 'emergency',
    });
  }

  const predictive = bus.filter((m) => m.agent === 'predictive' || m.agent === 'prediction');
  if (predictive.length) {
    bus.push({
      agent: 'traffic',
      action: 'preventive_signal_adjust',
      message: 'Traffic agent: pre-extending green phase based on forecast',
      priority: 'medium',
      triggeredBy: 'prediction',
    });
  }

  return {
    ok: true,
    agents: {
      traffic: bus.filter((m) => m.agent === 'traffic').length,
      emergency: bus.filter((m) => m.agent === 'emergency').length,
      prediction: bus.filter((m) => m.agent === 'predictive' || m.agent === 'prediction').length,
      routing: bus.filter((m) => m.agent === 'routing').length,
      cctv: bus.filter((m) => m.agent === 'cctv').length,
    },
    coordination: bus.slice(0, 20),
    panel: formatCoordinationPanel(bus, { ...ctx, panel: base.panel }),
    primary: base,
    timestamp: new Date().toISOString(),
  };
}

module.exports = {
  coordinateAgents,
  AGENT_IDS,
  routingAgent,
  cctvMonitoringAgent,
};
