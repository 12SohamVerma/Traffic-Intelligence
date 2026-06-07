const { agentResult, proposal } = require('./agent_types');

const AGENT_ID = 'policy_compliance';
const AGENT_NAME = 'Policy & Compliance Agent';

/**
 * Policy agent validates pending proposals — does not create operational proposals
 * except compliance advisories. Returns vetoes for coordinator.
 */
function run(ctx, pendingProposals) {
  const observations = [];
  const vetoes = [];
  const approvals = [];
  const proposals = [];
  const hasEmergency = (pendingProposals || []).some(
    (p) => p.priority === 'critical' || p.metadata?.emergency
  );

  (pendingProposals || []).forEach((p, idx) => {
    const action = String(p.action || '');
    let veto = null;

    if (hasEmergency && action.includes('reduce') && action.includes('signal')) {
      veto = 'Cannot reduce signal duration during active emergency (safety policy)';
    }
    if (action === 'increase_signal_duration' && hasEmergency) {
      approvals.push(idx);
      observations.push('Signal extension approved — compatible with emergency preemption');
      return;
    }
    if (action.includes('signal') && !hasEmergency && p.confidence < 0.5) {
      veto = 'Signal change rejected — confidence below policy threshold (50%)';
    }
    if (action === 'possible_incident' && p.confidence < 0.65) {
      veto = 'Incident dispatch requires minimum 65% confidence';
    }

    if (veto) vetoes.push({ index: idx, action: p.action, reason: veto, agentId: p._agentId });
    else approvals.push(idx);
  });

  if (hasEmergency) {
    observations.push('Emergency preemption policy active — conflicting signal reductions blocked');
  }

  if (vetoes.length) {
    proposals.push(
      proposal({
        action: 'policy_veto_applied',
        recommendation: `${vetoes.length} proposal(s) blocked by safety policy`,
        reasoning: vetoes.map((v) => v.reason).join('; '),
        confidence: 0.99,
        priority: 'high',
      })
    );
  }

  return {
    ...agentResult(AGENT_ID, AGENT_NAME, { proposals, observations, status: 'ok' }),
    vetoes,
    approvals,
  };
}

module.exports = { AGENT_ID, AGENT_NAME, run };
