/**
 * Routing Agent — proposes alternate routing for observed congested roads only.
 */
const { agentResult, proposal, segmentEvidence } = require('./agent_types');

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
        reasoning: `${seg.name || seg.id} congestion score ${seg.level} (${seg.congestionLevel || 'heavy'}) from ${seg.provenance || 'observation'}`,
        confidence: seg.confidence != null ? seg.confidence : null,
        confidenceBasis: seg.confidence != null ? 'measured' : undefined,
        priority: (seg.level || 0) >= 0.8 ? 'high' : 'medium',
        target: seg.id,
        metadata: { segmentName: seg.name },
        evidence: segmentEvidence(seg),
        expectedImpact: { metric: 'delay on target road', direction: 'decrease', quantifiedBy: 'coordinator simulation' },
        affectedEntities: [seg.id, seg.cameraId ? `road-${seg.cameraId}` : null].filter(Boolean),
        sourceChain: seg.sourceChain || [],
      })
    );
  });

  if (!(ctx.congestion || []).length) observations.push('No live data available for routing decisions');
  else if (!high.length) observations.push('No high-congestion roads requiring diversion');
  else observations.push(`${high.length} road(s) eligible for alternate routing`);

  return agentResult(AGENT_ID, AGENT_NAME, { proposals, observations });
}

module.exports = { AGENT_ID, AGENT_NAME, run };
