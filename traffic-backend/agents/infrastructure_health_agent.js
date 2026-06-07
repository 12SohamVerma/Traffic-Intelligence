const { agentResult, proposal } = require('./agent_types');

const AGENT_ID = 'infrastructure_health';
const AGENT_NAME = 'Infrastructure Health Agent';

function run(ctx) {
  const proposals = [];
  const observations = [];
  const warnings = [];
  const health = ctx.systemHealth || {};
  const yolo = ctx.yoloByCamera || {};
  const yoloFeeds = Object.keys(yolo).length;

  observations.push(`Node API: ${health.nodeApi !== false ? 'online' : 'offline'}`);
  observations.push(`Flask/YOLO bridge: ${health.flaskReachable !== false ? 'reachable' : 'unreachable'}`);
  observations.push(`YOLO feeds cached: ${yoloFeeds}`);

  if (health.nodeApi === false) {
    warnings.push('Node API health check failed');
    proposals.push(
      proposal({
        action: 'service_recovery',
        recommendation: 'Investigate Node API availability',
        reasoning: 'Core API unreachable — dashboards and routing degraded',
        confidence: 0.98,
        priority: 'critical',
      })
    );
  }

  if (health.flaskReachable === false) {
    warnings.push('Flask AI service unreachable');
    proposals.push(
      proposal({
        action: 'flask_recovery',
        recommendation: 'Restart Flask/YOLO inference service',
        reasoning: 'Detection pipeline offline — CCTV and agent inputs stale',
        confidence: 0.96,
        priority: 'critical',
      })
    );
  }

  if (yoloFeeds === 0 && (ctx.cameras || []).length > 0) {
    warnings.push('No YOLO inference cache — detection data stale');
    proposals.push(
      proposal({
        action: 'yolo_stale_warning',
        recommendation: 'Refresh YOLO inference feeds',
        reasoning: 'No recent detection cache for cameras',
        confidence: 0.88,
        priority: 'high',
      })
    );
  }

  return agentResult(AGENT_ID, AGENT_NAME, {
    proposals,
    observations,
    warnings,
    status: warnings.length ? 'warning' : 'ok',
  });
}

module.exports = { AGENT_ID, AGENT_NAME, run };
