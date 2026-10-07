const { trafficDecisionAgent } = require('../traffic_agent');
const { agentResult, proposal, segmentEvidence } = require('./agent_types');

const AGENT_ID = 'traffic_control';
const AGENT_NAME = 'Traffic Control Agent';

function run(ctx) {
  const decisions = trafficDecisionAgent(ctx);
  const proposals = decisions.map((d) => {
    const seg = d.segmentId ? (ctx.congestion || []).find((s) => s.id === d.segmentId) : null;
    const signal = /signal|green/i.test(`${d.decision} ${d.recommendation}`);
    return proposal({
      action: (d.decision || 'monitor').toLowerCase().replace(/\s+/g, '_'),
      recommendation: seg && /affected junction/.test(d.recommendation || '')
        ? d.recommendation.replace('affected junction', seg.name)
        : d.recommendation || d.decision,
      reasoning: d.detail || d.recommendation || '',
      confidence: seg && seg.confidence != null ? seg.confidence : null,
      confidenceBasis: seg && seg.confidence != null ? 'measured' : undefined,
      priority: d.priority || 'medium',
      target: d.segmentId || null,
      metadata: { trafficLevel: d.trafficLevel },
      evidence: segmentEvidence(seg),
      expectedImpact: signal
        ? { metric: 'approach delay', direction: 'decrease', quantifiedBy: 'coordinator simulation (signal_strategy)' }
        : { metric: 'delay', direction: 'decrease' },
      affectedEntities: seg ? [seg.id, `int-${seg.cameraId}`] : [],
      sourceChain: seg ? seg.sourceChain || [] : [],
    });
  });

  const observations = [];
  if (ctx.avgCongestion != null) {
    observations.push(`Network congestion ${Math.round(Number(ctx.avgCongestion) * 100)}%`);
  }
  if (ctx.vehicleCount != null) observations.push(`Vehicle count ${ctx.vehicleCount}`);

  return agentResult(AGENT_ID, AGENT_NAME, { proposals, observations });
}

module.exports = { AGENT_ID, AGENT_NAME, run };
