const { emergencyPriorityAgent } = require('../traffic_agent');
const { agentResult, proposal } = require('./agent_types');

const AGENT_ID = 'emergency_response';
const AGENT_NAME = 'Emergency Response Agent';

function run(ctx) {
  const decisions = emergencyPriorityAgent(ctx);
  const proposals = decisions.map((d) =>
    proposal({
      action: d.emergency ? 'emergency_corridor' : (d.decision || 'emergency_alert').toLowerCase().replace(/\s+/g, '_'),
      recommendation: d.recommendation || d.decision,
      reasoning: d.detail || d.recommendation || '',
      confidence: 0.9,
      priority: 'critical',
      target: d.vehicleId || d.vehicleType || null,
      metadata: { emergency: true, vehicleType: d.vehicleType },
    })
  );

  const emergencies = (ctx.priorityVehicles || []).filter((v) => v.type);
  const observations = emergencies.length
    ? emergencies.map((v) => `${v.type} unit ${v.id || ''} active`.trim())
    : ['No emergency vehicles detected'];

  return agentResult(AGENT_ID, AGENT_NAME, {
    proposals,
    observations,
    status: emergencies.length ? 'warning' : 'ok',
  });
}

module.exports = { AGENT_ID, AGENT_NAME, run };
