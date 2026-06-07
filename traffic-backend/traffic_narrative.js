/**
 * Traffic Narrative Generator (Phase 6B)
 * Grounded summaries only — no fabricated facts.
 */

function pct(level) {
  if (level == null || Number.isNaN(Number(level))) return null;
  return Math.round(Number(level) * 100);
}

/**
 * @param {object} ctx - grounded traffic state
 * @returns {{ summary: string, lines: string[], grounded: boolean }}
 */
function generateNarrative(ctx) {
  ctx = ctx || {};
  const lines = [];

  const congestion = ctx.congestion || [];
  const high = congestion.filter((s) => (s.level || 0) >= 0.6).sort((a, b) => (b.level || 0) - (a.level || 0));
  if (high.length) {
    const top = high[0];
    const p = pct(top.level);
    lines.push(
      `Congestion is ${p != null && p >= 70 ? 'increasing' : 'elevated'} near ${top.name || top.id}` +
        (p != null ? ` (${p}% load).` : '.')
    );
  } else if (congestion.length) {
    lines.push('Congestion levels are within normal range across monitored corridors.');
  }

  const emergencies = ctx.priorityVehicles || [];
  if (emergencies.length) {
    const types = [...new Set(emergencies.map((v) => v.type).filter(Boolean))];
    lines.push(
      `Emergency corridor active: ${emergencies.length} priority vehicle(s)` +
        (types.length ? ` (${types.join(', ')}).` : '.')
    );
  } else {
    lines.push('No active emergency corridors detected.');
  }

  const infraWarnings = (ctx.agentHealth || []).filter(
    (h) => h.agentId === 'infrastructure_health' && (h.warnings || []).length
  );
  const cctvWarnings = (ctx.agentHealth || []).filter(
    (h) => h.agentId === 'cctv_monitoring' && (h.warnings || []).length
  );
  if (infraWarnings.length || cctvWarnings.length) {
    lines.push('Infrastructure or CCTV monitoring warnings require attention.');
  } else if (ctx.systemHealth && ctx.systemHealth.flaskReachable === false) {
    lines.push('YOLO inference service unreachable — detection data may be stale.');
  } else {
    lines.push('No critical infrastructure failures detected.');
  }

  const vehicleCount = ctx.vehicleCount ?? ctx.summary?.vehicleCount;
  if (vehicleCount != null) {
    lines.push(`Network vehicle estimate: ${vehicleCount} (YOLO aggregate).`);
  }

  if (!lines.length) {
    return {
      summary: 'No live data available',
      lines: [],
      grounded: false,
    };
  }

  return {
    summary: lines.join('\n\n'),
    lines,
    grounded: true,
  };
}

module.exports = { generateNarrative };
