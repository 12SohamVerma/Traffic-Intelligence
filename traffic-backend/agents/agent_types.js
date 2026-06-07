/**
 * Shared agent types and helpers (Phase 6A)
 */

const PRIORITY_WEIGHT = { critical: 4, high: 3, medium: 2, low: 1 };

function priorityWeight(priority) {
  return PRIORITY_WEIGHT[String(priority || 'low').toLowerCase()] || 1;
}

function clampConfidence(n) {
  const v = Number(n);
  if (Number.isNaN(v)) return 0.5;
  return Math.min(0.99, Math.max(0.1, v));
}

/**
 * @returns {object} Standard agent run result (proposals only — not final actions)
 */
function agentResult(agentId, agentName, opts) {
  opts = opts || {};
  return {
    agentId,
    agentName,
    proposals: opts.proposals || [],
    observations: opts.observations || [],
    status: opts.status || 'ok',
    warnings: opts.warnings || [],
    errors: opts.errors || [],
    executedAt: new Date().toISOString(),
  };
}

function proposal(fields) {
  return {
    action: fields.action || 'monitor',
    recommendation: fields.recommendation || fields.action || 'Monitor conditions',
    reasoning: fields.reasoning || '',
    confidence: clampConfidence(fields.confidence != null ? fields.confidence : 0.65),
    priority: fields.priority || 'medium',
    target: fields.target || null,
    metadata: fields.metadata || {},
  };
}

module.exports = {
  PRIORITY_WEIGHT,
  priorityWeight,
  clampConfidence,
  agentResult,
  proposal,
};
