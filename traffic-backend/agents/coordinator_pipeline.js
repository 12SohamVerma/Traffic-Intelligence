/**
 * Coordinator stages added in Phase 11 (the coordinator remains the final authority):
 *   correlate → detect conflicts → safety-check → simulate → rank → (decide/log in coordinator)
 *   → observe outcome
 */
const { priorityWeight } = require('./agent_types');

// action pairs that cannot both be recommended for the same target
const OPPOSING = [
  ['increase_signal_duration', 'reduce_signal_duration'],
  ['increase_signal_duration', 'maintain_current_signal_plan'],
  ['alternate_route', 'maintain_current_signal_plan'],
  ['recommend_lane_diversion', 'maintain_current_signal_plan'],
];
const ACTUATING = /signal|green|corridor|clos|lane_diversion|preempt/i;

function camOf(target) {
  const m = String(target || '').match(/(?:seg-|road-|int-)?(cam\d+)/);
  return m ? m[1] : null;
}

/** Link each recommendation to correlated events about the same entity/location. */
function correlate(recs, ctx) {
  const events = (ctx.cityEvents || []).filter((e) => e.status !== 'resolved');
  recs.forEach((r) => {
    const cam = camOf(r.target);
    const related = events.filter((e) =>
      e.eventId === r.target ||
      (cam && (e.relatedEventsEntity === cam || (ctx.eventEntities && (ctx.eventEntities[e.eventId] || []).includes(cam))))
    );
    r.relatedEvents = related.map((e) => e.eventId);
  });
  return recs;
}

function detectConflicts(recs) {
  const conflicts = [];
  const dropped = new Set();
  const score = (r) => priorityWeight(r.priority) * r.confidence;
  for (let i = 0; i < recs.length; i++) {
    for (let j = i + 1; j < recs.length; j++) {
      const a = recs[i];
      const b = recs[j];
      if ((a.target || '_') !== (b.target || '_')) continue;
      const opposed = OPPOSING.some(([x, y]) => (a.action === x && b.action === y) || (a.action === y && b.action === x));
      if (!opposed) continue;
      const [win, lose] = score(a) >= score(b) ? [a, b] : [b, a];
      dropped.add(lose);
      conflicts.push({
        target: a.target || '_global',
        kept: win.action,
        dropped: lose.action,
        reason: `higher priority×confidence (${score(win).toFixed(2)} vs ${score(lose).toFixed(2)})`,
      });
    }
  }
  return { recommendations: recs.filter((r) => !dropped.has(r)), conflicts };
}

function safetyCheck(recs, ctx) {
  const controllerIntegrated = !!ctx.controllerIntegrated;
  recs.forEach((r) => {
    const notes = [];
    const actuating = ACTUATING.test(r.action) || ACTUATING.test(r.recommendation || '');
    r.executionMode = actuating && !controllerIntegrated ? 'recommendation' : actuating ? 'controller' : 'advisory';
    r.requiresApproval = actuating || r.priority === 'critical' || r.priority === 'high';
    if (actuating && !controllerIntegrated) notes.push('No signal-controller integration: recommendation only, nothing is actuated.');
    const evidenceCount = (r.evidence || []).length;
    r.evidenceStrength = evidenceCount >= 3 ? 'strong' : evidenceCount >= 1 ? 'partial' : 'none';
    if (!evidenceCount) {
      r.confidence = Math.round(r.confidence * 0.5 * 100) / 100;
      r.confidencePercent = Math.round(r.confidence * 100);
      notes.push('No supporting evidence: confidence halved.');
    }
    r.safety = { passed: true, notes };
  });
  return recs;
}

/** Attach a deterministic simulation to recommendations that have a simulatable form. */
function simulate(recs, ctx) {
  if (typeof ctx.simulateNetwork !== 'function') return recs;
  recs.slice(0, 6).forEach((r) => {
    const cam = camOf(r.target);
    if (!cam) return;
    let scenario = null;
    if (r.action === 'alternate_route' || r.action === 'activate_congestion_alert' || r.action === 'forecast_warning') {
      const to = ctx.divertTargetFor ? ctx.divertTargetFor(cam) : null;
      if (to) scenario = { type: 'diversion', params: { fromCameraId: cam, toCameraId: to, share: 0.3 } };
    } else if (r.action === 'increase_signal_duration') {
      scenario = { type: 'signal_strategy', params: { cameraId: cam, greenRatio: 0.55 } };
    }
    if (!scenario) return;
    try {
      const sim = ctx.simulateNetwork(scenario);
      r.simulation = { scenario, delta: sim.delta, notes: sim.notes, method: sim.method };
      if (sim.delta && sim.delta.travelTimeIndex != null) {
        r.expectedImpact = {
          ...(r.expectedImpact || {}),
          travelTimeIndexDelta: sim.delta.travelTimeIndex,
          delayIndexDelta: sim.delta.delayIndexPcuSec,
          method: 'deterministic BPR network simulation',
        };
      }
    } catch (err) {
      r.simulation = { scenario, error: err.message };
    }
  });
  return recs;
}

function rank(recs) {
  recs.forEach((r) => {
    const ev = r.evidenceStrength === 'strong' ? 1.2 : r.evidenceStrength === 'partial' ? 1 : 0.6;
    const benefit = r.simulation && r.simulation.delta && r.simulation.delta.travelTimeIndex != null
      ? Math.max(0, Math.min(0.5, -r.simulation.delta.travelTimeIndex * 5)) : 0;
    r.rankScore = Math.round(priorityWeight(r.priority) * r.confidence * ev * (1 + benefit) * 100) / 100;
  });
  return recs.sort((a, b) => priorityWeight(b.priority) - priorityWeight(a.priority) || b.rankScore - a.rankScore);
}

/**
 * LEARN: remember recommendations on observed roads, then compare the road's score
 * after OUTCOME_DELAY_MS. Nothing is actuated, so this measures observed change after a
 * recommendation — not a causal effect.
 */
class OutcomeTracker {
  constructor({ delayMs = 10 * 60 * 1000, max = 200 } = {}) {
    this.delayMs = delayMs;
    this.max = max;
    this.pending = new Map();
    this.done = [];
  }

  track(recs, scoreOf) {
    const now = Date.now();
    recs.forEach((r) => {
      const cam = camOf(r.target);
      if (!cam) return;
      const key = `${r.action}::${r.target}`;
      if (this.pending.has(key)) return;
      const s = scoreOf(cam);
      if (s == null) return;
      this.pending.set(key, { key, action: r.action, target: r.target, cameraId: cam, recommendedAt: now, baselineScore: s });
    });
  }

  evaluate(scoreOf) {
    const now = Date.now();
    for (const [key, p] of this.pending) {
      if (now - p.recommendedAt < this.delayMs) continue;
      this.pending.delete(key);
      const s = scoreOf(p.cameraId);
      const delta = s == null ? null : Math.round((s - p.baselineScore) * 100) / 100;
      this.done.unshift({
        ...p,
        evaluatedAt: new Date(now).toISOString(),
        recommendedAt: new Date(p.recommendedAt).toISOString(),
        laterScore: s,
        delta,
        outcome: delta == null ? 'unknown' : delta <= -0.05 ? 'improved' : delta >= 0.05 ? 'worsened' : 'unchanged',
        note: 'observed change after recommendation; not actuated, not causal',
      });
    }
    this.done = this.done.slice(0, this.max);
    return this.done;
  }
}

module.exports = { correlate, detectConflicts, safetyCheck, simulate, rank, OutcomeTracker, camOf };
