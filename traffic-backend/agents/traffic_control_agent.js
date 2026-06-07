const { trafficDecisionAgent } = require('../traffic_agent');
const { agentResult, proposal } = require('./agent_types');

const AGENT_ID = 'traffic_control';
const AGENT_NAME = 'Traffic Control Agent';

function run(ctx) {
  const decisions = trafficDecisionAgent(ctx);
  const proposals = decisions.map((d) =>
    proposal({
      action: (d.decision || 'monitor').toLowerCase().replace(/\s+/g, '_'),
      recommendation: d.recommendation || d.decision,
      reasoning: d.detail || d.recommendation || '',
      confidence: d.priority === 'critical' ? 0.92 : d.priority === 'high' ? 0.84 : 0.7,
      priority: d.priority || 'medium',
      target: d.segmentId || null,
      metadata: { trafficLevel: d.trafficLevel },
    })
  );

  const observations = [];
  if (ctx.avgCongestion != null) {
    observations.push(`Network congestion ${Math.round(Number(ctx.avgCongestion) * 100)}%`);
  }
  if (ctx.vehicleCount != null) observations.push(`Vehicle count ${ctx.vehicleCount}`);

  return agentResult(AGENT_ID, AGENT_NAME, { proposals, observations });
}

module.exports = { AGENT_ID, AGENT_NAME, run };
