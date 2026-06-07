const { agentResult, proposal } = require('./agent_types');

const AGENT_ID = 'cctv_monitoring';
const AGENT_NAME = 'CCTV Monitoring Agent';

function run(ctx) {
  const proposals = [];
  const observations = [];
  const warnings = [];
  const cams = ctx.cameras || [];
  const yolo = ctx.yoloByCamera || {};
  const feedHealth = ctx.feedHealth || {};

  cams.forEach((cam) => {
    const health = feedHealth[cam.id];
    const d = yolo[cam.id];
    if (health === 'offline') {
      warnings.push(`Camera ${cam.name || cam.id} feed offline`);
      proposals.push(
        proposal({
          action: 'cctv_offline_alert',
          recommendation: `Restore CCTV feed for ${cam.name || cam.id}`,
          reasoning: 'Camera feed unavailable — blind spot in monitoring coverage',
          confidence: 0.95,
          priority: 'high',
          target: cam.id,
        })
      );
    } else if (d && d.vehicle_count > 25) {
      proposals.push(
        proposal({
          action: 'high_density_alert',
          recommendation: `Escalate monitoring at ${cam.name || cam.id}`,
          reasoning: `${d.vehicle_count} vehicles detected — high density`,
          confidence: 0.8,
          priority: 'medium',
          target: cam.id,
        })
      );
      observations.push(`${cam.name || cam.id}: ${d.vehicle_count} vehicles`);
    }
  });

  const online = cams.filter((c) => feedHealth[c.id] !== 'offline').length;
  observations.push(`${online}/${cams.length} camera feeds reporting`);

  return agentResult(AGENT_ID, AGENT_NAME, {
    proposals,
    observations,
    warnings,
    status: warnings.length ? 'warning' : 'ok',
  });
}

module.exports = { AGENT_ID, AGENT_NAME, run };
