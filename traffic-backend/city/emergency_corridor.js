/**
 * Emergency Mobility — green-corridor planning for ambulances.
 *
 * ambulance GPS → emergency route → intersections → traffic state → predicted state at ETA
 *   → corridor plan → simulation → safety validation → operator approval → corridor state
 *
 * States: DETECTED → ROUTING → PREPARING → SIMULATION → PENDING_APPROVAL → APPROVED → ACTIVE → COMPLETED
 *         operator: approve / reject / modify (re-plan) / simulate (re-run) / escalate
 *         (+ CANCELLED, FAILED)
 *
 * No traffic-signal controller API exists in this deployment, so every corridor runs in
 * RECOMMENDATION mode: an ACTIVE corridor is a plan published to operators/field units.
 * The module never reports that a signal changed (signalsChanged is always false unless a
 * controller adapter is registered and confirms the change).
 *
 * Simulation formulas (deterministic):
 *   signal delay   d = 0.5·C·(1−g/C)² / (1 − min(x,0.95)·g/C)      Webster uniform delay, C=90 s, g/C=0.45
 *   queue clear    q = max(0, PCU/lane · 2.0 s − 15 s lead)         HCM saturation headway, pre-clear lead
 *   link delay     BPR t0·0.15·(v/c)^4 over 300 m per monitored road
 */
const crypto = require('crypto');
const { haversine, pointToPolyline, fromGeoJsonLine, polylineLength } = require('./geo');
const { bprDelaySec, freeSpeed } = require('./root_cause');
const { osrmAlternatives } = require('./routing_engine');

const STATES = ['DETECTED', 'ROUTING', 'PREPARING', 'SIMULATION', 'PENDING_APPROVAL', 'APPROVED', 'ACTIVE', 'COMPLETED', 'REJECTED', 'CANCELLED', 'FAILED'];
const OPEN_STATES = ['DETECTED', 'ROUTING', 'PREPARING', 'SIMULATION', 'PENDING_APPROVAL', 'APPROVED', 'ACTIVE'];
const CYCLE_S = 90;
const GREEN_RATIO = 0.45;
const SAT_HEADWAY_S = 2.0;
const EMERGENCY_DELAY_FACTOR = 0.5;
const CLEARANCE_LEAD_S = 15;
const HOLD_AFTER_S = 10;
const MAX_HOLD_S = 30;
const INTERSECTION_RADIUS_M = 60;
const ARRIVAL_RADIUS_M = 100;
const OFF_ROUTE_M = 150;

function websterDelay(x) {
  const gC = GREEN_RATIO;
  return (0.5 * CYCLE_S * (1 - gC) ** 2) / (1 - Math.min(0.95, Math.max(0, x)) * gC);
}

class EmergencyCorridorService {
  constructor({ world, pipeline, predictions, onChange, persist, audit }) {
    this.world = world;
    this.pipeline = pipeline;
    this.predictions = predictions;
    this.onChange = onChange || (() => {});
    this.persist = persist || (() => {});
    this.audit = audit || (() => {});
    this.corridors = new Map();
    this.controller = null; // optional adapter: { name, applyCorridor(plan) -> Promise<{confirmed, responses}> }
  }

  registerController(adapter) { this.controller = adapter; }

  /** Signal plans go through the SignalPlanService (simulation controller by default). */
  registerSignals(signals) { this.signals = signals; }

  _controllerInfo() {
    const i = this.signals ? this.signals.info() : null;
    return i && i.integrated ? { name: i.type, integrated: true } : { integrated: false, note: 'No signal-controller API configured — per-intersection plans are SIMULATED only' };
  }

  /**
   * Time-boxed preemption plan per corridor intersection: 90 s cycle, corridor approach 73 s green,
   * cross street 7 s minimum green, 2 × 5 s intergreen; valid from ETA − lead until ETA + hold.
   */
  async _issueSignalPlans(c, user) {
    const t0 = Date.now();
    c.signalPlans = [];
    for (const i of c.intersections || []) {
      try {
        const p = this.signals.propose(i.intersectionId, {
          cycleSec: 90,
          phases: [{ name: 'Corridor approach (preemption)', greenSec: 73 }, { name: 'Cross street (minimum)', greenSec: 7 }],
          reason: `Green corridor ${c.corridorId} for ${c.vehicleId}`,
          source: 'green_corridor',
          corridorId: c.corridorId,
          validFrom: new Date(t0 + i.plan.windowStartSec * 1000).toISOString(),
          validUntil: new Date(t0 + i.plan.windowEndSec * 1000).toISOString(),
        }, user);
        this.signals.approve(p.planId, c.approvedBy || user, `covered by corridor approval (${c.approvedBy || user})`);
        const r = await this.signals.apply(p.planId, user);
        i.plan.signalPlanId = r.planId;
        i.plan.status = r.status;
        i.plan.validFrom = r.validFrom;
        i.plan.validUntil = r.validUntil;
        c.signalPlans.push({ intersectionId: i.intersectionId, planId: r.planId, status: r.status, confirmed: !!(r.execution && r.execution.confirmed) });
      } catch (err) {
        i.plan.status = 'FAILED';
        i.plan.error = err.message;
        c.signalPlans.push({ intersectionId: i.intersectionId, planId: null, status: 'FAILED', error: err.message });
      }
    }
    return c.signalPlans.length > 0 && c.signalPlans.every((s) => s.status === 'EXECUTED' && s.confirmed);
  }

  list() { return [...this.corridors.values()].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)); }
  get(id) { return this.corridors.get(id) || null; }

  _transition(c, state, note) {
    c.state = state;
    c.updatedAt = new Date().toISOString();
    c.history.push({ state, at: c.updatedAt, note: note || null });
    this.persist(c);
    this.onChange(c);
  }

  async create({ vehicleId, lat, lng, hospitalId, destination, priority, reportedBy }) {
    if (!Number.isFinite(Number(lat)) || !Number.isFinite(Number(lng))) {
      const err = new Error('ambulance lat/lng required');
      err.statusCode = 400;
      throw err;
    }
    const vid = String(vehicleId || `AMB-${crypto.randomBytes(2).toString('hex').toUpperCase()}`);
    this.world.upsertVehicle({ id: vid, type: 'ambulance', lat: Number(lat), lng: Number(lng), priority: priority || 1, provenance: 'gps', reportedBy });
    const c = {
      corridorId: `cor-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`,
      vehicleId: vid,
      priority: Number(priority) || 1,
      origin: { lat: Number(lat), lng: Number(lng) },
      requested: { hospitalId: hospitalId || null, destination: destination || null },
      mode: this._controllerInfo().integrated || this.controller ? 'CONTROLLER' : 'RECOMMENDATION',
      controller: this.controller ? { name: this.controller.name, integrated: true } : this._controllerInfo(),
      signalsChanged: false,
      state: 'DETECTED',
      createdAt: new Date().toISOString(),
      createdBy: reportedBy || null,
      history: [],
    };
    this.corridors.set(c.corridorId, c);
    this._transition(c, 'DETECTED', `Ambulance ${vid} reported at ${c.origin.lat.toFixed(5)}, ${c.origin.lng.toFixed(5)}`);
    try {
      await this.plan(c);
    } catch (err) {
      c.error = err.message;
      this._transition(c, 'FAILED', err.message);
    }
    return c;
  }

  async _routeTo(origin, dest) {
    const routes = await osrmAlternatives(origin, dest, 'driving');
    const evaluated = await Promise.all(routes.map((r) => this._routeCost(r)));
    evaluated.sort((a, b) => a.emergencyEtaSec - b.emergencyEtaSec);
    return evaluated[0];
  }

  async _routeCost(route) {
    const line = fromGeoJsonLine(route.geometry.coordinates);
    const total = polylineLength(line) || route.distance;
    const intersections = [];
    let linkDelay = 0;
    for (const cam of this.world.cameras) {
      const hit = pointToPolyline(cam, line);
      if (hit.distance > INTERSECTION_RADIUS_M) continue;
      const etaSec = route.duration * (hit.along / total);
      const seg = this.pipeline.get(cam.id);
      const road = this.world.road(cam.id);
      let predicted = null;
      if (seg && this.predictions) {
        const h = [5, 15, 30, 60].find((x) => x >= etaSec / 60) || 60;
        const p = await this.predictions.predict(`seg-${cam.id}`, [h]);
        const ph = p.horizons && p.horizons[0];
        if (ph && ph.available) predicted = { horizonMin: h, score: ph.value, level: ph.level };
      }
      const x = predicted ? predicted.score : seg && !seg.stale ? seg.density : null;
      if (x != null) linkDelay += bprDelaySec(300, Math.min(1.2, x), freeSpeed(road));
      intersections.push({
        intersectionId: `int-${cam.id}`,
        cameraId: cam.id,
        name: cam.name,
        road: road.displayName,
        lat: cam.lat,
        lng: cam.lng,
        alongM: Math.round(hit.along),
        etaSec: Math.round(etaSec),
        current: seg && !seg.stale ? { score: seg.score, level: seg.congestionLevel, density: seg.density, pcu: seg.pcu, lanes: seg.capacity.lanes, persons: seg.persons, confidence: seg.confidence, provenance: seg.provenance } : null,
        predicted,
        loadX: x,
      });
    }
    intersections.sort((a, b) => a.alongM - b.alongM);
    return {
      route,
      intersections,
      linkDelaySec: linkDelay,
      emergencyEtaSec: route.duration + linkDelay * EMERGENCY_DELAY_FACTOR,
    };
  }

  async _computePlan(origin, requested) {
    if (requested.destination && Number.isFinite(Number(requested.destination.lat))) {
      const dest = { id: null, name: requested.destination.name || 'Operator destination', lat: Number(requested.destination.lat), lng: Number(requested.destination.lng), source: 'operator' };
      return { dest, best: await this._routeTo(origin, dest), hospitalOptions: null };
    }
    // OSM amenity=hospital also covers clinics; drop places explicitly tagged emergency=no.
    const hospitals = ((this.world.hospitals && this.world.hospitals.data) || []).filter((h) => h.emergency !== false);
    if (!hospitals.length) throw new Error('No hospital data available (OpenStreetMap unavailable) — specify a destination');
    const cand = requested.hospitalId
      ? hospitals.filter((h) => h.id === requested.hospitalId)
      : hospitals.map((h) => ({ ...h, d: haversine(origin, h) })).sort((a, b) => a.d - b.d).slice(0, 3);
    if (!cand.length) throw new Error(`Hospital ${requested.hospitalId} not found`);
    const options = [];
    for (const h of cand) {
      try {
        options.push({ h, r: await this._routeTo(origin, h) });
      } catch (_) { /* unreachable hospital */ }
    }
    if (!options.length) throw new Error('No route to any candidate hospital');
    options.sort((a, b) => a.r.emergencyEtaSec - b.r.emergencyEtaSec);
    const h0 = options[0].h;
    return {
      dest: { id: h0.id, name: h0.name, lat: h0.lat, lng: h0.lng, source: 'openstreetmap' },
      best: options[0].r,
      hospitalOptions: options.map((o) => ({ id: o.h.id, name: o.h.name, emergencyEtaMin: Math.round(o.r.emergencyEtaSec / 6) / 10, distanceKm: Math.round(o.r.route.distance / 10) / 100 })),
    };
  }

  /** What-if: plan + simulate without creating a corridor. */
  async dryRun({ lat, lng, hospitalId, destination }) {
    const origin = { lat: Number(lat), lng: Number(lng) };
    const { dest, best, hospitalOptions } = await this._computePlan(origin, { hospitalId, destination });
    return {
      destination: dest,
      hospitalOptions,
      route: { distanceKm: Math.round(best.route.distance / 10) / 100, freeFlowMin: Math.round(best.route.duration / 6) / 10, geometry: best.route.geometry },
      intersections: best.intersections.map((i) => ({ intersectionId: i.intersectionId, name: i.name, etaSec: i.etaSec, current: i.current, predicted: i.predicted })),
      simulation: this.simulate(best),
    };
  }

  async plan(c) {
    this._transition(c, 'ROUTING', 'Computing emergency route');
    const { dest, best, hospitalOptions } = await this._computePlan(c.origin, c.requested);
    if (hospitalOptions) c.hospitalOptions = hospitalOptions;
    c.destination = dest;
    c.route = {
      distanceKm: Math.round(best.route.distance / 10) / 100,
      freeFlowMin: Math.round(best.route.duration / 6) / 10,
      geometry: best.route.geometry,
    };

    this._transition(c, 'PREPARING', `${best.intersections.length} monitored intersection(s) on route`);
    c.intersections = best.intersections.map((i) => this._intersectionPlan(i, c.mode));

    c.simulation = this.simulate(best);
    this._transition(c, 'SIMULATION', c.simulation.note || `Simulated: ${c.simulation.timeSavedSec} s saved vs no corridor`);
    c.safety = this.validate(c);
    c.summary = this._summary(c, best);
    this._transition(c, 'PENDING_APPROVAL', c.safety.approvable ? 'Operator approval required' : 'Blocked by safety validation — operator review required');
    return c;
  }

  _intersectionPlan(i, mode) {
    const cur = i.current;
    const level = i.predicted ? i.predicted.level : cur ? cur.level : null;
    const perLane = cur ? Math.round((cur.pcu / Math.max(1, cur.lanes || 1)) * 10) / 10 : null;
    const readiness = !cur ? 'UNKNOWN' : cur.persons >= 6 ? 'NEEDS_FIELD_CONFIRMATION' : 'READY';
    const risk = !cur ? 'medium' : (cur.persons >= 6 || level === 'severe') ? 'high' : level === 'heavy' ? 'medium' : 'low';
    const strategy = !cur
      ? 'No live data — deploy field unit to hold cross traffic manually'
      : ['free', 'light'].includes(level)
        ? 'Light load — keep corridor approach green on arrival; no early hold needed'
        : `Hold cross traffic from ETA-${CLEARANCE_LEAD_S}s, green for corridor approach until ETA+${HOLD_AFTER_S}s`;
    return {
      ...i,
      expectedQueuePcuPerLane: perLane,
      condition: level || 'unknown',
      readiness,
      risk,
      recommendedStrategy: strategy,
      plan: {
        action: strategy,
        windowStartSec: Math.max(0, i.etaSec - CLEARANCE_LEAD_S),
        windowEndSec: i.etaSec + HOLD_AFTER_S,
        holdSec: CLEARANCE_LEAD_S + HOLD_AFTER_S,
        executionMode: mode,
        status: mode === 'RECOMMENDATION' ? 'RECOMMENDED' : 'PENDING_CONTROLLER',
      },
    };
  }

  /** Display summary. Confidence = observed-intersection coverage × mean observation confidence. */
  _summary(c, best) {
    const ints = c.intersections || [];
    const observed = ints.filter((i) => i.current);
    const meanConf = observed.reduce((s, i) => s + (i.current.confidence || 0), 0) / Math.max(1, observed.length);
    return {
      ambulanceId: c.vehicleId,
      destination: c.destination ? c.destination.name : null,
      etaSec: c.simulation ? c.simulation.corridorEtaSec : null,
      baselineEtaSec: c.simulation ? c.simulation.baselineEtaSec : null,
      distanceKm: c.route ? c.route.distanceKm : null,
      intersections: ints.length,
      estimatedDelaySec: c.simulation ? Math.max(0, Math.round(c.simulation.corridorEtaSec - best.route.duration)) : null,
      confidence: ints.length ? Math.round((observed.length / ints.length) * meanConf * 100) / 100 : null,
      confidenceReason: ints.length ? `${observed.length}/${ints.length} intersections observed` : 'no monitored intersection on route — cannot be estimated',
    };
  }

  simulate(best) {
    const route = best.route;
    let baselineSignal = 0;
    let corridorQueue = 0;
    const perIntersection = best.intersections.map((i) => {
      const x = i.loadX;
      const signal = x == null ? null : websterDelay(x);
      // lanes discharge in parallel; pre-clearing starts CLEARANCE_LEAD_S before arrival
      const perLanePcu = i.current ? i.current.pcu / Math.max(1, i.current.lanes || 1) : null;
      const residual = perLanePcu == null ? null : Math.max(0, perLanePcu * SAT_HEADWAY_S - CLEARANCE_LEAD_S);
      const corridorDelay = residual == null ? null : Math.min(residual, signal != null ? signal : residual);
      if (signal != null) baselineSignal += signal;
      if (corridorDelay != null) corridorQueue += corridorDelay;
      return {
        intersectionId: i.intersectionId,
        baselineDelaySec: signal == null ? null : Math.round(signal),
        corridorDelaySec: corridorDelay == null ? null : Math.round(corridorDelay),
        queuePerLanePcu: perLanePcu == null ? null : Math.round(perLanePcu * 10) / 10,
        basis: x == null ? 'No live data available at this intersection' : (i.predicted ? `forecast +${i.predicted.horizonMin}m` : 'current observation'),
      };
    });
    const baseline = route.duration + best.linkDelaySec + baselineSignal;
    const corridor = route.duration + best.linkDelaySec * EMERGENCY_DELAY_FACTOR + corridorQueue;
    const unobserved = perIntersection.filter((p) => p.baselineDelaySec == null).length;
    return {
      baselineEtaSec: Math.round(baseline),
      corridorEtaSec: Math.round(corridor),
      timeSavedSec: Math.round(baseline - corridor),
      perIntersection,
      crossTrafficHoldSec: best.intersections.length * (CLEARANCE_LEAD_S + HOLD_AFTER_S),
      crossTrafficImpact: { vehicleDelaySec: null, reason: 'Cross-street flow is not observed by any camera; impact cannot be quantified.' },
      unobservedIntersections: unobserved,
      monitoredIntersections: perIntersection.length,
      note: perIntersection.length ? null : 'Route crosses no monitored intersection; corridor benefit cannot be estimated (0 s is not a measured saving).',
      method: 'OSRM duration + BPR link delay (×0.5 with corridor) + Webster signal delay (baseline) vs residual queue max(0, PCU/lane × 2.0 s − 15 s pre-clear lead) (corridor)',
      assumptions: { cycleSec: CYCLE_S, greenRatio: GREEN_RATIO, saturationHeadwaySec: SAT_HEADWAY_S, preClearLeadSec: CLEARANCE_LEAD_S, emergencyQueueBypass: EMERGENCY_DELAY_FACTOR },
    };
  }

  validate(c) {
    const checks = [];
    const add = (check, passed, detail, blocking = true) => checks.push({ check, passed, blocking, detail });
    add('route_found', !!(c.route && c.route.geometry), c.route ? `${c.route.distanceKm} km` : 'no route');
    add('destination_valid', !!c.destination, c.destination ? `${c.destination.name} (${c.destination.source})` : 'none');
    const v = this.world.listVehicles().find((x) => x.id === c.vehicleId);
    add('vehicle_position_fresh', !!v && !v.stale, v ? `GPS ${v.ageSec}s old` : 'vehicle not reporting');
    const conflicts = [];
    this.list().filter((o) => o !== c && ['APPROVED', 'ACTIVE'].includes(o.state)).forEach((o) => {
      (o.intersections || []).forEach((oi) => {
        const mine = (c.intersections || []).find((i) => i.intersectionId === oi.intersectionId);
        if (mine && Math.abs(mine.etaSec - oi.etaSec) < 60) conflicts.push(`${oi.intersectionId} with ${o.corridorId}`);
      });
    });
    add('no_conflicting_corridor', conflicts.length === 0, conflicts.length ? conflicts.join('; ') : 'none');
    add('hold_duration_within_policy', (c.intersections || []).every((i) => i.plan.holdSec <= MAX_HOLD_S), `max ${MAX_HOLD_S}s per intersection`);
    const ped = (c.intersections || []).filter((i) => i.current && i.current.persons >= 6);
    add('pedestrian_check', ped.length === 0, ped.length ? `pedestrians detected at ${ped.map((i) => i.name).join(', ')} — field confirmation required` : 'no high pedestrian counts observed', false);
    const unobserved = (c.intersections || []).filter((i) => !i.current);
    if (!(c.intersections || []).length) {
      add('data_freshness', false, 'no monitored intersection on this route — corridor benefit cannot be estimated', false);
    } else {
      add('data_freshness', unobserved.length === 0, unobserved.length ? `${unobserved.length} intersection(s) without live data` : 'all corridor intersections observed', false);
    }
    add('controller_integration', true, c.controller.integrated ? `controller ${c.controller.name}` : 'none — corridor runs as RECOMMENDATION only', false);
    return {
      checks,
      approvable: checks.filter((x) => x.blocking).every((x) => x.passed),
      requiresOperatorApproval: true,
      validatedAt: new Date().toISOString(),
    };
  }

  _requireState(c, allowed) {
    if (!allowed.includes(c.state)) {
      const err = new Error(`corridor is ${c.state}; expected ${allowed.join(' or ')}`);
      err.statusCode = 409;
      throw err;
    }
  }

  approve(id, user) {
    const c = this.get(id);
    if (!c) return null;
    this._requireState(c, ['PENDING_APPROVAL']);
    c.safety = this.validate(c);
    if (!c.safety.approvable) {
      const err = new Error('safety validation failed: ' + c.safety.checks.filter((x) => x.blocking && !x.passed).map((x) => x.check).join(', '));
      err.statusCode = 422;
      throw err;
    }
    c.approvedBy = user;
    this._transition(c, 'APPROVED', `Approved by ${user}`);
    this.audit(user, 'corridor_approve', c.corridorId);
    return c;
  }

  reject(id, user, reason) {
    const c = this.get(id);
    if (!c) return null;
    this._requireState(c, ['PENDING_APPROVAL', 'APPROVED']);
    c.rejectedBy = user;
    c.rejectReason = reason || null;
    this._transition(c, 'REJECTED', `Rejected by ${user}${reason ? ': ' + reason : ''}`);
    this.audit(user, 'corridor_reject', c.corridorId);
    return c;
  }

  /** Change destination / hospital and re-plan (back through ROUTING → … → PENDING_APPROVAL). */
  async modify(id, user, changes) {
    const c = this.get(id);
    if (!c) return null;
    this._requireState(c, ['PENDING_APPROVAL', 'APPROVED']);
    changes = changes || {};
    if (!changes.hospitalId && !(changes.destination && Number.isFinite(Number(changes.destination.lat)))) {
      throw Object.assign(new Error('modify requires hospitalId or destination {lat,lng}'), { statusCode: 400 });
    }
    c.requested = { hospitalId: changes.hospitalId || null, destination: changes.destination || null };
    c.approvedBy = null;
    this.audit(user, 'corridor_modify', c.corridorId);
    try {
      await this.plan(c);
    } catch (err) {
      c.error = err.message;
      this._transition(c, 'FAILED', err.message);
    }
    return c;
  }

  /** Re-run simulation and safety checks against current traffic, keeping the state. */
  async resimulate(id, user) {
    const c = this.get(id);
    if (!c) return null;
    this._requireState(c, ['PENDING_APPROVAL', 'APPROVED', 'ACTIVE']);
    const pos = this.world.listVehicles().find((v) => v.id === c.vehicleId) || c.origin;
    const requested = c.destination && c.destination.source === 'operator'
      ? { destination: c.destination } : { hospitalId: c.destination ? c.destination.id : null };
    const { best } = await this._computePlan({ lat: pos.lat, lng: pos.lng }, requested);
    c.intersections = best.intersections.map((i) => this._intersectionPlan(i, c.mode));
    c.simulation = this.simulate(best);
    c.safety = this.validate(c);
    c.summary = this._summary(c, best);
    c.history.push({ state: c.state, at: new Date().toISOString(), note: `Re-simulated by ${user}: ${c.simulation.timeSavedSec} s saved` });
    this.persist(c);
    this.onChange(c);
    this.audit(user, 'corridor_simulate', c.corridorId);
    return c;
  }

  escalate(id, user, note) {
    const c = this.get(id);
    if (!c) return null;
    this._requireState(c, OPEN_STATES);
    c.escalated = { by: user, at: new Date().toISOString(), note: note || null };
    c.history.push({ state: c.state, at: c.escalated.at, note: `Escalated by ${user}${note ? ': ' + note : ''}` });
    this.persist(c);
    this.onChange(c);
    this.audit(user, 'corridor_escalate', c.corridorId);
    return c;
  }

  async activate(id, user) {
    const c = this.get(id);
    if (!c) return null;
    this._requireState(c, ['APPROVED']);
    c.activatedBy = user;
    const now = Date.now();
    c.eta = {
      plannedEtaSec: c.simulation ? c.simulation.corridorEtaSec : null,
      baselineEtaSec: c.simulation ? c.simulation.baselineEtaSec : null,
      activatedAt: new Date(now).toISOString(),
      plannedArrivalAt: c.simulation ? new Date(now + c.simulation.corridorEtaSec * 1000).toISOString() : null,
      predictedEtaSec: null,
      predictedBasis: null,
      actualEtaSec: null,
      timeSavedSec: null,
      timeSavedBasis: 'actual travel time vs modelled no-corridor baseline (Webster/BPR estimate)',
    };
    if (this.signals) {
      c.signalsChanged = await this._issueSignalPlans(c, user);
    } else if (this.controller) {
      try {
        const res = await this.controller.applyCorridor(c);
        c.controllerResponses = res.responses || [];
        c.signalsChanged = res.confirmed === true;
      } catch (err) {
        c.controllerResponses = [{ error: err.message }];
        c.signalsChanged = false;
      }
    }
    const simulatedPlans = (c.signalPlans || []).filter((s) => s.status === 'SIMULATED').length;
    this._transition(c, 'ACTIVE', c.signalsChanged
      ? 'Controller confirmed every intersection plan'
      : simulatedPlans
        ? `Corridor active — ${simulatedPlans} intersection plan(s) SIMULATED (no controller); no signal has been changed`
        : 'Corridor plan published to operators — RECOMMENDATION mode, no signal has been changed');
    this.audit(user, 'corridor_activate', c.corridorId);
    return c;
  }

  complete(id, user, note) {
    const c = this.get(id);
    if (!c) return null;
    this._requireState(c, ['APPROVED', 'ACTIVE']);
    this._transition(c, 'COMPLETED', note || `Completed by ${user}`);
    this.audit(user, 'corridor_complete', c.corridorId);
    return c;
  }

  cancel(id, user) {
    const c = this.get(id);
    if (!c) return null;
    this._requireState(c, [...OPEN_STATES, 'FAILED']);
    this._transition(c, 'CANCELLED', `Cancelled by ${user}`);
    this.audit(user, 'corridor_cancel', c.corridorId);
    return c;
  }

  /** Ambulance GPS update: progress, off-route detection, arrival. */
  onVehiclePosition(vehicleId, pos) {
    this.list().filter((c) => c.vehicleId === vehicleId && ['PENDING_APPROVAL', 'APPROVED', 'ACTIVE'].includes(c.state)).forEach((c) => {
      if (!c.route || !c.route.geometry) return;
      const line = fromGeoJsonLine(c.route.geometry.coordinates);
      const hit = pointToPolyline(pos, line);
      c.progress = {
        alongM: Math.round(hit.along),
        offRouteM: Math.round(hit.distance),
        offRoute: hit.distance > OFF_ROUTE_M,
        passedIntersections: (c.intersections || []).filter((i) => i.alongM < hit.along).map((i) => i.intersectionId),
        remainingKm: Math.round((polylineLength(line) - hit.along) / 10) / 100,
        updatedAt: new Date().toISOString(),
      };
      if (c.progress.offRoute) c.progress.recommendation = 'Ambulance is off the planned route — re-plan corridor';
      if (c.state === 'ACTIVE' && c.eta && c.eta.activatedAt) {
        const elapsed = (Date.now() - Date.parse(c.eta.activatedAt)) / 1000;
        const totalM = polylineLength(line);
        const remainingM = Math.max(0, totalM - hit.along);
        if (hit.along >= 300 && elapsed > 0) {
          c.eta.predictedEtaSec = Math.round(elapsed + remainingM * (elapsed / hit.along));
          c.eta.predictedBasis = `observed pace over ${Math.round(hit.along)} m`;
        } else if (c.eta.plannedEtaSec != null && totalM > 0) {
          c.eta.predictedEtaSec = Math.round(elapsed + c.eta.plannedEtaSec * (remainingM / totalM));
          c.eta.predictedBasis = 'planned pace (less than 300 m driven)';
        }
      }
      if (c.destination && haversine(pos, c.destination) <= ARRIVAL_RADIUS_M && c.state === 'ACTIVE') {
        if (c.eta && c.eta.activatedAt) {
          c.eta.actualEtaSec = Math.round((Date.now() - Date.parse(c.eta.activatedAt)) / 1000);
          c.eta.arrivedAt = new Date().toISOString();
          const freeFlowSec = c.route && c.route.freeFlowMin ? c.route.freeFlowMin * 60 : null;
          // faster than half of free-flow travel time is physically implausible (GPS jump / replayed track)
          c.eta.plausible = freeFlowSec == null || c.eta.actualEtaSec >= 0.5 * freeFlowSec;
          if (!c.eta.plausible) c.eta.note = `actual ${c.eta.actualEtaSec} s < 50 % of free-flow ${Math.round(freeFlowSec)} s — time saved not reported`;
          if (c.eta.baselineEtaSec != null && c.eta.plausible) c.eta.timeSavedSec = c.eta.baselineEtaSec - c.eta.actualEtaSec;
        }
        this._transition(c, 'COMPLETED', `Arrived at ${c.destination.name}${c.eta && c.eta.actualEtaSec != null ? ` in ${c.eta.actualEtaSec} s (planned ${c.eta.plannedEtaSec} s)` : ''}`);
      } else {
        this.persist(c);
        this.onChange(c);
      }
    });
  }

  restore(rows) { rows.forEach((c) => this.corridors.set(c.corridorId, c)); }
}

module.exports = { EmergencyCorridorService, STATES, OPEN_STATES, websterDelay };
