/**
 * Agentic AI Traffic Decision Engine
 * Receives YOLO / combined traffic state → autonomous decisions → dashboard recommendations.
 * Does not replace detection; only reasons on top of existing data.
 */

const EMERGENCY_TYPES = new Set(['ambulance', 'police', 'fire_truck', 'emergency']);

function levelFromRatio(ratio) {
  if (ratio >= 0.75) return 'HIGH';
  if (ratio >= 0.45) return 'MEDIUM';
  return 'LOW';
}

function levelFromVehicleCount(count) {
  if (count > 30) return 'HIGH';
  if (count > 15) return 'MEDIUM';
  return 'LOW';
}

/**
 * Traffic Decision Agent — signal timing, alerts, lane diversion from counts & congestion.
 */
function trafficDecisionAgent(ctx) {
  const decisions = [];
  const vehicleCount = ctx.vehicleCount ?? 0;
  const congestionLevel = ctx.trafficLevel || levelFromVehicleCount(vehicleCount);
  const avgCongestion = ctx.avgCongestion ?? 0;

  if (vehicleCount > 30 || congestionLevel === 'HIGH' || avgCongestion >= 0.7) {
    decisions.push({
      agent: 'traffic',
      trafficLevel: 'HIGH',
      decision: 'Increase signal duration',
      recommendation: 'Extend green phase by 20 seconds at affected junction',
      detail: `Heavy flow detected (${ctx.vehicleCount ?? 'n/a'} vehicles at busiest monitored road / ${Math.round(avgCongestion * 100)}% mean congestion)`,
      priority: 'high',
      segmentId: ctx.busiestSegmentId || null,
    });
  }

  if (congestionLevel === 'HIGH' || avgCongestion >= 0.75) {
    decisions.push({
      agent: 'traffic',
      trafficLevel: 'HIGH',
      decision: 'Activate congestion alert',
      recommendation: 'Suggest alternate route',
      detail: 'Congestion propagation risk — divert traffic to secondary corridors',
      priority: 'high',
      segmentId: ctx.busiestSegmentId || null,
    });
  }

  const highLanes = (ctx.lanes || []).filter((j) =>
    (j.lanes || []).some((l) => (l.occupancy || 0) >= 0.65)
  );
  if (highLanes.length) {
    const names = highLanes.map((j) => j.name || j.junctionId).join(', ');
    decisions.push({
      agent: 'traffic',
      trafficLevel: congestionLevel,
      decision: 'Recommend lane diversion',
      recommendation: `Open suggested lanes at ${names}`,
      detail: 'Lane occupancy above threshold — balance flow across lanes',
      priority: 'medium',
    });
  }

  if (!decisions.length && vehicleCount > 15) {
    decisions.push({
      agent: 'traffic',
      trafficLevel: 'MEDIUM',
      decision: 'Monitor junction flow',
      recommendation: 'Maintain current signal plan',
      detail: 'Moderate traffic — no immediate intervention',
      priority: 'low',
    });
  }

  return decisions;
}

/**
 * Emergency Vehicle Priority Agent
 */
function emergencyPriorityAgent(ctx) {
  const decisions = [];
  const emergencyVehicles = (ctx.priorityVehicles || []).filter((v) =>
    EMERGENCY_TYPES.has(String(v.type || '').toLowerCase())
  );

  if (!emergencyVehicles.length) return decisions;

  emergencyVehicles.forEach((v) => {
    const junction = (ctx.lanes || []).find((j) => j.junctionId === v.cameraId);
    const junctionName = junction?.name || v.cameraId || 'junction';
    decisions.push({
      agent: 'emergency',
      trafficLevel: 'HIGH',
      decision: 'Activate emergency signal clearance',
      recommendation: `Prioritize ${v.type} route near ${junctionName}`,
      emergency: true,
      vehicleType: v.type,
      vehicleId: v.id,
      detail: 'Emergency corridor — hold conflicting phases, clear path',
      priority: 'critical',
    });
    decisions.push({
      agent: 'emergency',
      trafficLevel: 'HIGH',
      decision: 'Show emergency alert',
      recommendation: 'Emergency lane activated',
      emergency: true,
      vehicleType: v.type,
      detail: `${String(v.type).toUpperCase()} detected — signal preemption recommended`,
      priority: 'critical',
    });
  });

  return decisions;
}

/**
 * Predictive Congestion Agent — LSTM forecast or trend from segment levels
 */
function predictiveCongestionAgent(ctx) {
  const decisions = [];
  const predictions = ctx.predictions || [];
  const segments = ctx.congestion || [];

  predictions.forEach((p) => {
    const forecastHigh = (p.predicted_density != null && p.predicted_density > 40) ||
      (p.congestion_level != null && p.congestion_level >= 2) ||
      (p.forecast_level === 'HIGH');
    if (forecastHigh) {
      decisions.push({
        agent: 'predictive',
        trafficLevel: 'HIGH',
        decision: 'Forecast congestion warning',
        recommendation: `Preventive diversion at ${p.segment_id || p.segmentId || 'segment'}`,
        detail: `Predicted density rise — act before peak (${p.horizon_sec || 300}s horizon)`,
        priority: 'medium',
      });
    }
  });

  segments.forEach((seg) => {
    const level = seg.level ?? 0;
    if (level >= 0.85) {
      decisions.push({
        agent: 'predictive',
        trafficLevel: 'HIGH',
        decision: 'Heavy congestion forecast',
        recommendation: seg.suggestion || 'Suggest alternate route',
        detail: `${seg.name || seg.id}: level ${Math.round(level * 100)}% — congestion likely to spread`,
        priority: 'high',
        segmentId: seg.id,
      });
    } else if (level >= 0.6) {
      decisions.push({
        agent: 'predictive',
        trafficLevel: 'MEDIUM',
        decision: 'Rising congestion trend',
        recommendation: 'Monitor and prepare alternate routing',
        detail: `${seg.name || seg.id}: preventive warning`,
        priority: 'low',
        segmentId: seg.id,
      });
    }
  });

  return decisions;
}

/**
 * Build primary summary object (user-requested shape) from all agent outputs.
 */
function buildPrimaryOutput(decisions, ctx) {
  const emergency = decisions.some((d) => d.emergency);
  const high = decisions.filter((d) => d.trafficLevel === 'HIGH' || d.priority === 'critical');
  const primary = high[0] || decisions[0];

  const trafficLevel = primary?.trafficLevel ||
    levelFromVehicleCount(ctx.vehicleCount ?? 0) ||
    levelFromRatio(ctx.avgCongestion ?? 0);

  return {
    trafficLevel,
    decision: primary?.decision || 'No action required',
    recommendation: primary?.recommendation || 'Traffic flow within normal parameters',
    emergency: !!emergency,
    vehicleCount: ctx.vehicleCount ?? null,
    timestamp: new Date().toISOString(),
  };
}

/**
 * Main entry: run all agents on combined / YOLO context.
 *
 * @param {object} input
 * @param {number} [input.vehicleCount] - from YOLO vehicle_count
 * @param {string} [input.traffic_level] - LOW|MEDIUM|HIGH from Flask
 * @param {object[]} [input.lanes]
 * @param {object[]} [input.priorityVehicles]
 * @param {object[]} [input.congestion]
 * @param {object} [input.summary]
 * @param {object[]} [input.predictions]
 * @param {object[]} [input.detections] - raw YOLO detections
 */
function runAgenticDecisions(input = {}) {
  const avgCongestion = input.summary?.avgCongestion != null
    ? Number(input.summary.avgCongestion)
    : (input.congestion || []).reduce((s, r) => s + (r.level || 0), 0) /
      Math.max((input.congestion || []).length, 1);

  let vehicleCount = input.vehicleCount;
  if (vehicleCount == null && Array.isArray(input.detections)) {
    vehicleCount = input.detections.length;
  }
  // No observation -> no count. Never derive a vehicle count from congestion averages.

  const trafficLevel = input.traffic_level ||
    input.trafficLevel ||
    (vehicleCount != null ? levelFromVehicleCount(vehicleCount) : levelFromRatio(avgCongestion));

  const ctx = {
    vehicleCount,
    trafficLevel,
    avgCongestion,
    lanes: input.lanes || [],
    priorityVehicles: input.priorityVehicles || [],
    congestion: input.congestion || [],
    predictions: input.predictions || [],
    summary: input.summary || {},
    busiestSegmentId: input.busiestSegmentId || null,
  };

  const all = [
    ...trafficDecisionAgent(ctx),
    ...emergencyPriorityAgent(ctx),
    ...predictiveCongestionAgent(ctx),
  ];

  const primary = buildPrimaryOutput(all, ctx);

  return {
    ok: true,
    ...primary,
    decisions: all,
    agents: {
      traffic: all.filter((d) => d.agent === 'traffic').length,
      emergency: all.filter((d) => d.agent === 'emergency').length,
      predictive: all.filter((d) => d.agent === 'predictive').length,
    },
    panel: formatPanelMessages(all, ctx),
  };
}

/**
 * Human-readable lines for "AI Decisions" dashboard panel.
 */
function formatPanelMessages(decisions, ctx) {
  const lines = [];
  const highSeg = (ctx.congestion || []).find((s) => (s.level || 0) >= 0.7);

  if (highSeg) {
    lines.push(`Heavy congestion detected at ${highSeg.name || highSeg.id}`);
  }

  decisions.forEach((d) => {
    if (d.decision === 'Increase signal duration') {
      lines.push('Signal timing increased by 20 seconds');
    }
    if (d.recommendation && d.recommendation.toLowerCase().includes('alternate')) {
      lines.push('Alternate route suggested');
    }
    if (d.recommendation && d.recommendation.toLowerCase().includes('emergency lane')) {
      lines.push('Emergency lane activated');
    }
    if (d.emergency && !lines.some((l) => l.includes('Emergency'))) {
      lines.push(`${d.vehicleType || 'Emergency'} priority — ${d.decision}`);
    }
    if (d.agent === 'predictive' && d.decision.includes('Forecast')) {
      lines.push(d.detail || d.recommendation);
    }
  });

  if (!lines.length) {
    lines.push('Traffic flow normal — agents monitoring');
  }

  return [...new Set(lines)].slice(0, 8);
}

module.exports = {
  runAgenticDecisions,
  trafficDecisionAgent,
  emergencyPriorityAgent,
  predictiveCongestionAgent,
  levelFromVehicleCount,
  EMERGENCY_TYPES,
};
