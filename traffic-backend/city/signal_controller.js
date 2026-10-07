/**
 * Traffic-signal controller abstraction.
 *
 * Provider contract:
 *   info()                                  → { type, integrated, ... }
 *   getIntersectionState(intersectionId)    → controller-reported state, or null if not integrated
 *   async sendPlan(plan)                    → { confirmed: bool, executionId?, raw? }   (actuation)
 *   async getExecutionStatus(executionId)   → { confirmed: bool, state?, raw? }
 *
 * SignalPlanService owns the plan lifecycle (RECOMMENDED → APPROVED → SIMULATED | EXECUTED, or REJECTED / FAILED):
 *   propose  (operator)  validates timing safety and stores a RECOMMENDED plan
 *   approve  (operator)  APPROVED
 *   apply    (admin)     simulation controller → SIMULATED (predicted effect attached, nothing actuated)
 *                        HTTP controller       → EXECUTED only when the controller confirms; otherwise FAILED / pending
 *
 * Safety rules (fixed-time plans): cycle 40–180 s; each phase green ≥ 7 s; intergreen 3 s amber + 2 s all-red
 * per phase; Σ(green + intergreen) = cycle. Pedestrian minimums are not modelled → plans also need operator review.
 */
const axios = require('axios');

const STATES = ['RECOMMENDED', 'APPROVED', 'SIMULATED', 'EXECUTED', 'REJECTED', 'FAILED'];
const AMBER_S = 3;
const ALL_RED_S = 2;
const MIN_GREEN_S = 7;

function validatePlan(p) {
  const errors = [];
  const cycle = Number(p.cycleSec);
  if (!(cycle >= 40 && cycle <= 180)) errors.push('cycleSec must be 40–180');
  const phases = Array.isArray(p.phases) ? p.phases : [];
  if (phases.length < 2 || phases.length > 8) errors.push('2–8 phases required');
  phases.forEach((ph, i) => {
    if (!ph || !String(ph.name || '').trim()) errors.push(`phase ${i + 1}: name required`);
    if (!(Number(ph && ph.greenSec) >= MIN_GREEN_S)) errors.push(`phase ${i + 1}: green ≥ ${MIN_GREEN_S} s`);
  });
  const total = phases.reduce((s, ph) => s + (Number(ph && ph.greenSec) || 0) + AMBER_S + ALL_RED_S, 0);
  if (phases.length && Math.abs(total - cycle) > 0.5) errors.push(`Σ(green + ${AMBER_S}+${ALL_RED_S} s intergreen) = ${total} s ≠ cycle ${cycle} s`);
  const offset = Number(p.offsetSec || 0);
  if (!(offset >= 0 && offset < cycle)) errors.push('offsetSec must be within the cycle');
  return errors;
}

class SimulationSignalController {
  constructor() { this.type = 'simulation'; }
  info() { return { type: this.type, integrated: false, note: 'No physical controller: approved plans are simulated, never actuated.' }; }
  getIntersectionState() { return null; }
  async sendPlan() { return { confirmed: false, simulated: true }; }
  async getExecutionStatus() { return { confirmed: false, simulated: true }; }
}

/**
 * Generic HTTP adapter (vendor gateway in front of the real controller).
 *   SIGNAL_CONTROLLER_URL     base URL; POST {url}/plans, GET {url}/executions/:id, GET {url}/intersections/:id
 *   SIGNAL_CONTROLLER_TOKEN   bearer token (server-side only)
 * EXECUTED requires the gateway to answer { confirmed: true, executionId } and the follow-up status to confirm.
 */
class HttpSignalController {
  constructor({ url, token }) {
    this.type = 'http';
    this.url = url.replace(/\/+$/, '');
    this.headers = token ? { Authorization: `Bearer ${token}` } : {};
    this.lastStates = new Map();
    this.lastError = null;
  }

  info() { return { type: this.type, integrated: true, endpoint: this.url.replace(/\/\/[^@/]*@/, '//***@'), lastError: this.lastError }; }

  getIntersectionState(id) { return this.lastStates.get(id) || null; }

  async refreshIntersection(id) {
    try {
      const { data } = await axios.get(`${this.url}/intersections/${encodeURIComponent(id)}`, { headers: this.headers, timeout: 5000 });
      this.lastStates.set(id, { ...data, fetchedAt: new Date().toISOString() });
      this.lastError = null;
    } catch (e) { this.lastError = e.message; }
    return this.getIntersectionState(id);
  }

  async sendPlan(plan) {
    const body = { intersectionId: plan.intersectionId, planId: plan.planId, cycleSec: plan.cycleSec, offsetSec: plan.offsetSec, phases: plan.phases, validFrom: plan.validFrom, validUntil: plan.validUntil, reason: plan.reason };
    const { data } = await axios.post(`${this.url}/plans`, body, { headers: this.headers, timeout: 10000 });
    return { confirmed: data && data.confirmed === true && !!data.executionId, executionId: data && data.executionId, raw: data };
  }

  async getExecutionStatus(executionId) {
    const { data } = await axios.get(`${this.url}/executions/${encodeURIComponent(executionId)}`, { headers: this.headers, timeout: 5000 });
    return { confirmed: data && data.confirmed === true, state: data && data.state, raw: data };
  }
}

function controllerFromEnv() {
  return process.env.SIGNAL_CONTROLLER_URL
    ? new HttpSignalController({ url: process.env.SIGNAL_CONTROLLER_URL, token: process.env.SIGNAL_CONTROLLER_TOKEN })
    : new SimulationSignalController();
}

let seq = 0;

class SignalPlanService {
  constructor({ controller = controllerFromEnv(), intersections, simulate, db, audit, onChange } = {}) {
    this.controller = controller;
    this.intersections = intersections; // () => [{ id, cameraId, name }]
    this.simulate = simulate; // async (scenario) → simulation result
    this.db = db;
    this.audit = audit || (() => {});
    this.onChange = onChange || (() => {});
    this.plans = new Map();
  }

  async load() {
    if (!this.db) return;
    const rows = await this.db.dbQuery('SELECT json FROM signal_plans ORDER BY created_at DESC LIMIT 500').catch(() => []);
    rows.forEach((r) => { try { const p = JSON.parse(r.json); this.plans.set(p.planId, p); } catch (_) { /* skip */ } });
  }

  _persist(p) {
    if (!this.db) return;
    this.db.dbRun('INSERT OR REPLACE INTO signal_plans (plan_id, intersection_id, status, created_at, updated_at, json) VALUES (?, ?, ?, ?, ?, ?)',
      [p.planId, p.intersectionId, p.status, p.createdAt, p.updatedAt, JSON.stringify(p)]).catch(() => {});
  }

  _intersection(id) {
    const it = (this.intersections() || []).find((x) => x.id === id);
    if (!it) throw Object.assign(new Error(`unknown intersection ${id}`), { statusCode: 404 });
    return it;
  }

  _transition(p, status, by, note) {
    p.status = status;
    p.updatedAt = new Date().toISOString();
    p.history.push({ status, by, at: p.updatedAt, note: note || null });
    this._persist(p);
    this.onChange(p);
  }

  info() { return { ...this.controller.info(), states: STATES, safety: { minGreenSec: MIN_GREEN_S, amberSec: AMBER_S, allRedSec: ALL_RED_S, cycleSec: [40, 180] } }; }

  state(intersectionId) {
    const it = this._intersection(intersectionId);
    const plans = [...this.plans.values()].filter((p) => p.intersectionId === intersectionId).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    const executed = plans.find((p) => p.status === 'EXECUTED');
    return {
      intersection: it,
      controller: this.controller.info(),
      controllerState: this.controller.getIntersectionState(intersectionId),
      activePlan: executed || null,
      activePlanNote: executed ? 'confirmed by controller' : 'No controller-confirmed plan; the field timing is unknown to this system.',
      plans: plans.slice(0, 20),
    };
  }

  propose(intersectionId, fields, by) {
    this._intersection(intersectionId);
    const plan = {
      intersectionId,
      cycleSec: Number(fields.cycleSec),
      offsetSec: Number(fields.offsetSec || 0),
      phases: (fields.phases || []).map((ph) => ({ name: String(ph.name || '').slice(0, 40), greenSec: Number(ph.greenSec) })),
    };
    const errors = validatePlan(plan);
    if (errors.length) throw Object.assign(new Error(`unsafe / invalid plan: ${errors.join('; ')}`), { statusCode: 400 });
    const now = new Date().toISOString();
    const p = {
      planId: `SIG-${Date.now().toString(36).toUpperCase()}-${(++seq).toString(36).toUpperCase()}`,
      ...plan,
      reason: String(fields.reason || '').slice(0, 500),
      source: fields.source || 'operator',
      corridorId: fields.corridorId || null,
      validFrom: fields.validFrom || null,
      validUntil: fields.validUntil || null,
      createdBy: by,
      createdAt: now,
      updatedAt: now,
      status: 'RECOMMENDED',
      history: [{ status: 'RECOMMENDED', by, at: now, note: fields.reason || null }],
      simulation: null,
      execution: null,
      controllerType: this.controller.type,
    };
    this.plans.set(p.planId, p);
    this._persist(p);
    this.onChange(p);
    this.audit(by, 'signal_plan_propose', p.planId);
    return p;
  }

  get(planId) {
    const p = this.plans.get(planId);
    if (!p) throw Object.assign(new Error(`unknown plan ${planId}`), { statusCode: 404 });
    return p;
  }

  approve(planId, by, note) {
    const p = this.get(planId);
    if (p.status !== 'RECOMMENDED') throw Object.assign(new Error(`plan is ${p.status}, only RECOMMENDED plans can be approved`), { statusCode: 409 });
    this._transition(p, 'APPROVED', by, note);
    this.audit(by, 'signal_plan_approve', p.planId);
    return p;
  }

  reject(planId, by, note) {
    const p = this.get(planId);
    if (!['RECOMMENDED', 'APPROVED'].includes(p.status)) throw Object.assign(new Error(`plan is ${p.status}`), { statusCode: 409 });
    this._transition(p, 'REJECTED', by, note);
    this.audit(by, 'signal_plan_reject', p.planId);
    return p;
  }

  /** Predicted effect: main-phase green ratio = phase-1 green / cycle on the intersection's observed approach. */
  async _simulatePlan(p) {
    const it = this._intersection(p.intersectionId);
    if (!this.simulate || !it.cameraId) return { available: false, reason: 'no observed approach for this intersection' };
    const g = Math.round((p.phases[0].greenSec / p.cycleSec) * 100) / 100;
    try {
      const r = await this.simulate({ type: 'signal_strategy', params: { cameraId: it.cameraId, greenRatio: g } });
      return { available: true, greenRatio: g, delta: r.delta, notes: r.notes, method: r.method, label: 'SIMULATION' };
    } catch (e) {
      return { available: false, reason: e.message };
    }
  }

  async apply(planId, by) {
    const p = this.get(planId);
    if (p.status !== 'APPROVED') throw Object.assign(new Error(`plan is ${p.status}; it must be APPROVED before apply`), { statusCode: 409 });
    p.simulation = await this._simulatePlan(p);
    if (this.controller.type === 'simulation') {
      p.execution = { mode: 'simulation', confirmed: false, at: new Date().toISOString(), note: 'Simulated only — no controller integration; nothing was sent to the field.' };
      this._transition(p, 'SIMULATED', by, 'simulated (no controller)');
      this.audit(by, 'signal_plan_simulated', p.planId);
      return p;
    }
    try {
      const sent = await this.controller.sendPlan(p);
      p.execution = { mode: this.controller.type, sentAt: new Date().toISOString(), executionId: sent.executionId || null, confirmed: false, raw: sent.raw || null };
      if (!sent.confirmed) {
        this._transition(p, 'FAILED', by, 'controller did not confirm the plan');
        this.audit(by, 'signal_plan_unconfirmed', p.planId);
        return p;
      }
      const st = await this.controller.getExecutionStatus(sent.executionId);
      p.execution.statusCheck = { at: new Date().toISOString(), confirmed: st.confirmed, state: st.state || null };
      if (st.confirmed) {
        p.execution.confirmed = true;
        this._transition(p, 'EXECUTED', by, `controller confirmed execution ${sent.executionId}`);
        this.audit(by, 'signal_plan_executed', p.planId);
      } else {
        this._transition(p, 'FAILED', by, `execution ${sent.executionId} not confirmed by status check`);
        this.audit(by, 'signal_plan_unconfirmed', p.planId);
      }
    } catch (e) {
      p.execution = { mode: this.controller.type, error: e.message, at: new Date().toISOString(), confirmed: false };
      this._transition(p, 'FAILED', by, `controller error: ${e.message}`);
      this.audit(by, 'signal_plan_failed', p.planId);
    }
    return p;
  }

  async executionStatus(planId) {
    const p = this.get(planId);
    if (!p.execution || !p.execution.executionId || this.controller.type === 'simulation') return { planId, status: p.status, execution: p.execution };
    try {
      const st = await this.controller.getExecutionStatus(p.execution.executionId);
      return { planId, status: p.status, execution: p.execution, live: { confirmed: st.confirmed, state: st.state || null, at: new Date().toISOString() } };
    } catch (e) {
      return { planId, status: p.status, execution: p.execution, live: { error: e.message } };
    }
  }
}

module.exports = { SignalPlanService, SimulationSignalController, HttpSignalController, validatePlan, controllerFromEnv, STATES };
