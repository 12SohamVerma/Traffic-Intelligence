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

/**
 * Phase 11 contract: every proposal carries action, reason, confidence, evidence,
 * expectedImpact, affectedEntities and sourceChain. Proposals without evidence keep
 * working but are down-weighted by the coordinator.
 */
function proposal(fields) {
  return {
    action: fields.action || 'monitor',
    recommendation: fields.recommendation || fields.action || 'Monitor conditions',
    reasoning: fields.reasoning || '',
    reason: fields.reasoning || fields.reason || '',
    confidence: clampConfidence(fields.confidence != null ? fields.confidence : 0.5),
    // measured: from an observation/model output · agent: agent-stated · heuristic-default: no measurement available
    confidenceBasis: fields.confidence == null ? 'heuristic-default' : (fields.confidenceBasis || 'agent'),
    priority: fields.priority || 'medium',
    target: fields.target || null,
    metadata: fields.metadata || {},
    evidence: Array.isArray(fields.evidence) ? fields.evidence : [],
    expectedImpact: fields.expectedImpact || null,
    affectedEntities: Array.isArray(fields.affectedEntities) ? fields.affectedEntities : (fields.target ? [fields.target] : []),
    sourceChain: Array.isArray(fields.sourceChain) ? fields.sourceChain : [],
  };
}

/** Evidence items for an observed road segment from the congestion pipeline. */
function segmentEvidence(seg) {
  if (!seg) return [];
  const out = [];
  if (seg.vehicleCount != null) out.push({ label: 'Vehicles detected', value: String(seg.vehicleCount), ref: seg.id });
  if (seg.density != null) out.push({ label: 'Density (k/k_jam)', value: String(seg.density), ref: seg.id });
  if (seg.level != null) out.push({ label: 'Congestion score', value: `${seg.level} (${seg.congestionLevel || 'n/a'})`, ref: seg.id });
  if (seg.provenance) out.push({ label: 'Observation', value: `${seg.provenance}, confidence ${seg.confidence ?? 'n/a'}, ${seg.timestamp || ''}`.trim(), ref: seg.id });
  return out;
}

module.exports = {
  PRIORITY_WEIGHT,
  priorityWeight,
  clampConfidence,
  agentResult,
  proposal,
  segmentEvidence,
};
