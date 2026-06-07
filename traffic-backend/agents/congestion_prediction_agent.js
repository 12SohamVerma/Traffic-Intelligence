const { predictiveCongestionAgent } = require('../traffic_agent');
const { agentResult, proposal } = require('./agent_types');

const AGENT_ID = 'congestion_prediction';
const AGENT_NAME = 'Congestion Prediction Agent';

function run(ctx) {
  const decisions = predictiveCongestionAgent(ctx);
  const proposals = decisions.map((d) =>
    proposal({
      action: (d.decision || 'forecast_warning').toLowerCase().replace(/\s+/g, '_'),
      recommendation: d.recommendation || d.decision,
      reasoning: d.detail || d.recommendation || '',
      confidence: d.priority === 'high' ? 0.86 : 0.72,
      priority: d.priority || 'medium',
      target: d.segmentId || null,
      metadata: { horizonSec: 900 },
    })
  );

  const predictions = ctx.predictions || [];
  const observations = predictions.length
    ? predictions.slice(0, 3).map((p) => `Forecast ${p.segment_id || p.segmentId || 'segment'} density rise`)
    : ['Using live segment trends for 15 min forecast'];

  const rising = (ctx.congestion || []).filter((s) => (s.level || 0) >= 0.6);
  if (rising.length) observations.push(`${rising.length} segment(s) with rising congestion trend`);

  return agentResult(AGENT_ID, AGENT_NAME, { proposals, observations });
}

module.exports = { AGENT_ID, AGENT_NAME, run };
