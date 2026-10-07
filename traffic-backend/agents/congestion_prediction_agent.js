/**
 * Congestion Prediction Agent — acts on forecasts from the prediction service only.
 * No forecast (insufficient history) → no proposal.
 */
const { agentResult, proposal } = require('./agent_types');

const AGENT_ID = 'congestion_prediction';
const AGENT_NAME = 'Congestion Prediction Agent';

function run(ctx) {
  const proposals = [];
  const warnings = ctx.predictiveWarnings || [];

  warnings.forEach((w) => {
    proposals.push(
      proposal({
        action: 'forecast_warning',
        recommendation: `Prepare diversion: ${w.name} forecast ${w.level}% congestion in ${w.horizonMin} min`,
        reasoning: w.warning,
        confidence: w.confidence != null ? w.confidence : 0.5,
        priority: w.level >= 80 ? 'high' : 'medium',
        target: w.segmentId,
        metadata: { horizonMin: w.horizonMin, model: w.model },
        evidence: [{ label: `Forecast +${w.horizonMin} min`, value: `${w.level}% (model ${w.model}, confidence ${w.confidence})`, ref: w.segmentId }],
        expectedImpact: { metric: 'peak congestion', direction: 'decrease', quantifiedBy: 'coordinator simulation' },
        affectedEntities: [w.segmentId],
        sourceChain: [{ stage: 'prediction', model: w.model, horizonMin: w.horizonMin }],
      })
    );
  });

  const observations = warnings.length
    ? warnings.slice(0, 3).map((w) => `Forecast ${w.name}: ${w.level}% in ${w.horizonMin} min`)
    : ['No forecast above warning threshold (or insufficient history)'];

  return agentResult(AGENT_ID, AGENT_NAME, { proposals, observations });
}

module.exports = { AGENT_ID, AGENT_NAME, run };
