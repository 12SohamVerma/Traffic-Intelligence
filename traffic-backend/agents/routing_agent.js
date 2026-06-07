const { agentResult, proposal } = require('./agent_types');

const AGENT_ID = 'routing';
const AGENT_NAME = 'Routing Agent';

function run(ctx) {
  const proposals = [];
  const observations = [];
  const high = (ctx.congestion || []).filter((s) => (s.level || 0) >= 0.65);

  high.forEach((seg) => {
    proposals.push(
      proposal({
        action: 'alternate_route',
        recommendation: `Divert flow away from ${seg.name || seg.id}`,
        reasoning: seg.suggestion || `Congestion ${Math.round((seg.level || 0) * 100)}% — parallel corridor available`,
        confidence: 0.78 + (seg.level || 0) * 0.1,
        priority: (seg.level || 0) >= 0.8 ? 'high' : 'medium',
        target: seg.id,
        metadata: { segmentName: seg.name },
      })
    );
  });

  if (!high.length) observations.push('No high-congestion corridors requiring diversion');
  else observations.push(`${high.length} corridor(s) eligible for alternate routing`);

  return agentResult(AGENT_ID, AGENT_NAME, { proposals, observations });
}

module.exports = { AGENT_ID, AGENT_NAME, run };
