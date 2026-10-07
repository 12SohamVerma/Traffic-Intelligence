/**
 * Incident Detection Agent — proposes on correlated incident/hazard events and on
 * observed lane-occupancy anomalies. Every proposal cites the event or observation.
 */
const { agentResult, proposal } = require('./agent_types');

const AGENT_ID = 'incident_detection';
const AGENT_NAME = 'Incident Detection Agent';

function run(ctx) {
  const proposals = [];
  const observations = [];

  (ctx.cityEvents || [])
    .filter((e) => e.status !== 'resolved' && (e.family === 'incident' || e.family === 'hazard'))
    .slice(0, 5)
    .forEach((e) => {
      const what = (e.objects || []).map((o) => o.class).filter(Boolean).join(', ');
      proposals.push(
        proposal({
          action: e.family === 'hazard' ? 'hazard_response' : 'incident_response',
          recommendation: e.family === 'hazard'
            ? `Respond to hazard${what ? ` (${what})` : ''}: ${e.description || e.type}`
            : `Verify and clear incident: ${e.description || e.type}`,
          reasoning: `${(e.memberTypes || [e.type]).join(' + ')} from ${(e.sources || [e.source]).join(', ')}`,
          confidence: e.confidence,
          priority: e.severity === 'critical' || e.severity === 'high' ? 'high' : 'medium',
          target: e.eventId,
          evidence: (e.evidence || []).slice(0, 5).map((x) => ({ label: x.label || x.source, value: x.value, ref: x.fromEvent || e.eventId })),
          expectedImpact: { metric: 'incident duration', direction: 'decrease' },
          affectedEntities: [e.eventId],
          sourceChain: [{ stage: 'event-correlation', eventId: e.eventId, sources: e.sources || [e.source] }],
        })
      );
      observations.push(`${e.type} event ${e.eventId} (${e.severity}, confidence ${e.confidence})`);
    });

  const sat = (ctx.lanes || []).flatMap((j) => (j.lanes || []).filter((l) => (l.occupancy || 0) >= 0.85).map((l) => ({ j, l })));
  if (sat.length) {
    const { j, l } = sat[0];
    proposals.push(
      proposal({
        action: 'possible_incident',
        recommendation: `Check ${j.name} on CCTV — lane ${l.laneId || l.id} saturated`,
        reasoning: `Lane occupancy ${Math.round(l.occupancy * 100)}% (default lane zones)`,
        confidence: 0.5,
        priority: 'medium',
        target: `seg-${j.junctionId}`,
        evidence: [{ label: 'Lane occupancy', value: `${Math.round(l.occupancy * 100)}%`, ref: l.id }],
        affectedEntities: [l.id, `seg-${j.junctionId}`],
        sourceChain: [{ stage: 'lane-occupancy', junctionId: j.junctionId, provenance: j.provenance }],
      })
    );
  }

  if (!proposals.length) observations.push('No incident anomalies detected');
  return agentResult(AGENT_ID, AGENT_NAME, { proposals, observations });
}

module.exports = { AGENT_ID, AGENT_NAME, run };
