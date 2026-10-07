/**
 * City Brain unit tests — no network, no framework. Run: node city/tests/city_brain.test.js
 */
const assert = require('assert');
const { EventStore } = require('../event_model');
const { CongestionPipeline } = require('../congestion_pipeline');
const { PredictionService } = require('../prediction_service');
const { WorldModel } = require('../world_model');
const { RootCauseEngine } = require('../root_cause');
const { SimulationEngine } = require('../simulation');
const { EmergencyCorridorService, websterDelay } = require('../emergency_corridor');
const { detectIntent } = require('../voice_intents');
const { detectConflicts, safetyCheck, rank } = require('../../agents/coordinator_pipeline');

const CAMERAS = [
  { id: 'cam1', name: 'North - Junction A', lat: 28.6239, lng: 77.2090 },
  { id: 'cam2', name: 'NE - Ring Road', lat: 28.6269, lng: 77.2150 },
  { id: 'cam3', name: 'East - Highway', lat: 28.6189, lng: 77.2220 },
];

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`ok   ${name}`);
  } catch (err) {
    console.error(`FAIL ${name}\n     ${err.stack.split('\n').slice(0, 3).join('\n     ')}`);
    process.exitCode = 1;
  }
}

function box(x0, y0, x1, y1, cls = 'car', conf = 0.8) {
  return { bbox: [x0, y0, x1, y1], class_name: cls, confidence: conf };
}

function build() {
  const pipeline = new CongestionPipeline();
  const events = new EventStore();
  const world = new WorldModel({ cameras: CAMERAS, pipeline, events });
  const predictions = new PredictionService({
    seriesFor: (id) => {
      const h = pipeline.series(id.replace('seg-', ''));
      return h.length ? { series: h.map((x) => ({ t: x.t, value: x.score })), provenance: 'replay' } : null;
    },
  });
  const corridors = new EmergencyCorridorService({ world, pipeline, predictions });
  const rootCause = new RootCauseEngine({ world, pipeline, events, predictions, corridors });
  const simulation = new SimulationEngine({ world, pipeline, corridors });
  return { pipeline, events, world, predictions, corridors, rootCause, simulation };
}

function observe(b, camId, dets, t = Date.now()) {
  return b.pipeline.ingest({
    cameraId: camId, timestamp: new Date(t).toISOString(), provenance: 'replay', frameRef: 'test', detections: dets, imageSize: [640, 640],
  }, { name: 'Test Road', lanes: 2, highway: 'secondary', osmId: 'osm:way/1' });
}

(async () => {
  await test('correlation: CCTV density + lane occupancy + GPS speed drop → ONE congestion event', () => {
    const ev = new EventStore();
    const base = { latitude: 28.6239, longitude: 77.2090 };
    const a = ev.ingest({ ...base, type: 'vehicle_density_increase', source: 'yolo', entityId: 'cam1', confidence: 0.7, severity: 'medium' });
    const b = ev.ingest({ ...base, latitude: 28.6241, type: 'lane_occupancy_high', source: 'lane_ai', entityId: 'cam1', confidence: 0.6, severity: 'medium' });
    const c = ev.ingest({ ...base, longitude: 77.2093, type: 'speed_drop', source: 'gps', entityId: 'probe-7', confidence: 0.5, severity: 'medium' });
    assert.strictEqual(a.eventId, b.eventId);
    assert.strictEqual(b.eventId, c.eventId);
    const list = ev.list({});
    assert.strictEqual(list.length, 1, 'exactly one correlated event');
    assert.strictEqual(list[0].type, 'congestion');
    assert.deepStrictEqual(list[0].sources.sort(), ['gps', 'lane_ai', 'yolo']);
    assert.strictEqual(list[0].severity, 'high', '3 distinct sources bump severity');
    // noisy-OR: 1 - 0.3*0.4*0.5 = 0.94
    assert.strictEqual(list[0].confidence, 0.94);
  });

  await test('correlation: far-apart or different-family events stay separate; cross-links recorded', () => {
    const ev = new EventStore();
    ev.ingest({ latitude: 28.6239, longitude: 77.2090, type: 'vehicle_density_increase', source: 'yolo', entityId: 'cam1', confidence: 0.7 });
    ev.ingest({ latitude: 28.6189, longitude: 77.2220, type: 'vehicle_density_increase', source: 'yolo', entityId: 'cam3', confidence: 0.7 });
    const hz = ev.ingest({ latitude: 28.6240, longitude: 77.2091, type: 'animal_on_road', source: 'lane_ai', entityId: 'cam1', confidence: 0.8 });
    assert.strictEqual(ev.list({}).length, 3);
    assert.ok((hz.crossLinks || []).length === 1, 'hazard linked to nearby congestion');
  });

  await test('correlation: repeated frames from one camera do not inflate confidence', () => {
    const ev = new EventStore();
    for (let i = 0; i < 5; i++) ev.ingest({ latitude: 28.6239, longitude: 77.2090, type: 'vehicle_density_increase', source: 'yolo', entityId: 'cam1', confidence: 0.6 });
    assert.strictEqual(ev.list({})[0].confidence, 0.6);
    assert.strictEqual(ev.list({})[0].relatedEvents.length, 1, 'deduplicated into one atomic event');
  });

  await test('congestion pipeline: PCU, density, lane occupancy, source chain', () => {
    const b = build();
    const seg = observe(b, 'cam1', [box(0, 200, 300, 500, 'car'), box(340, 200, 640, 500, 'bus'), box(10, 10, 40, 40, 'person'), box(0, 0, 10, 10, 'car', 0.1)]);
    assert.strictEqual(seg.vehicleCount, 2, 'low-confidence and person boxes excluded');
    assert.strictEqual(seg.pcu, 4, 'car 1 + bus 3 (IRC:106)');
    assert.strictEqual(seg.capacity.capacityPcu, 16, '2 lanes × 133 PCU/km × 0.06 km');
    assert.strictEqual(seg.density, 0.25);
    // car box covers 0.469×0.469 of the 0.5×0.6 lane zone = 0.73
    assert.strictEqual(seg.laneOccupancy[0].occupancy, 0.73);
    assert.ok(seg.laneOccupancy[1].occupancy >= 0.7);
    assert.strictEqual(seg.persons, 1);
    assert.strictEqual(seg.speedKmh, null, 'speed not observable from single frames');
    assert.ok(seg.sourceChain.find((s) => s.stage === 'capacity' && s.lanesSource === 'osm:osm:way/1'));
  });

  await test('prediction: refuses with insufficient history, never extrapolates past observed span', async () => {
    const b = build();
    const t0 = Date.now() - 20 * 60000;
    let r = await b.predictions.predict('seg-cam1');
    assert.strictEqual(r.available, false);
    assert.strictEqual(r.reason, 'No live data available');
    for (let i = 0; i < 3; i++) observe(b, 'cam1', [box(0, 200, 300, 500)], t0 + i * 60000);
    r = await b.predictions.predict('seg-cam1');
    assert.strictEqual(r.available, false, 'only 3 buckets');
    for (let i = 3; i < 20; i++) observe(b, 'cam1', Array.from({ length: Math.round(i / 2) }, (_, k) => box(k * 20, 200, k * 20 + 18, 260)), t0 + i * 60000);
    r = await b.predictions.predict('seg-cam1');
    const h = Object.fromEntries(r.horizons.map((x) => [x.horizonMin, x]));
    assert.strictEqual(h[5].available, true);
    assert.strictEqual(h[15].available, true);
    assert.strictEqual(h[30].available, false, '30 min > 20 min observed');
    assert.ok(/exceeds observed history/.test(h[60].reason));
    assert.ok(h[5].lower <= h[5].value && h[5].value <= h[5].upper);
  });

  await test('prediction: pluggable model takes precedence', async () => {
    const b = build();
    observe(b, 'cam1', [box(0, 200, 300, 500)]);
    b.predictions.registerModel({ name: 'stub', method: 'test', predict: async (s, hs) => hs.map((x) => ({ horizonMin: x, available: true, value: 0.5, lower: 0.4, upper: 0.6, confidence: 0.7 })) });
    const r = await b.predictions.predict('seg-cam1', [5]);
    assert.strictEqual(r.model, 'stub');
  });

  await test('simulation: deterministic, close_road redistributes demand, refuses without data', async () => {
    const b = build();
    await assert.rejects(() => b.simulation.run({ type: 'close_road', params: { cameraId: 'cam1' } }), /No live data available/);
    observe(b, 'cam1', Array.from({ length: 10 }, (_, k) => box(k * 60, 200, k * 60 + 50, 300)));
    observe(b, 'cam2', Array.from({ length: 4 }, (_, k) => box(k * 60, 200, k * 60 + 50, 300)));
    observe(b, 'cam3', Array.from({ length: 2 }, (_, k) => box(k * 60, 200, k * 60 + 50, 300)));
    const s1 = await b.simulation.run({ type: 'close_road', params: { cameraId: 'cam1' } });
    const s2 = await b.simulation.run({ type: 'close_road', params: { cameraId: 'cam1' } });
    assert.deepStrictEqual(s1.result.summary, s2.result.summary, 'deterministic');
    assert.strictEqual(s1.result.summary.closedRoads, 1);
    const before = s1.baseline.roads.reduce((s, r) => s + r.demand, 0);
    const after = s1.result.roads.filter((r) => r.open).reduce((s, r) => s + r.demand, 0);
    assert.ok(Math.abs(before - after) < 0.5, 'demand conserved');
    assert.ok(s1.delta.meanVC > 0, 'remaining roads more loaded');
    const inc = b.simulation.runNetwork({ type: 'incident', params: { cameraId: 'cam2', lanesBlocked: 1 } });
    assert.ok(inc.notes[0].includes('× 0'), 'HCM factor applied');
  });

  await test('root cause: demand surge evidence vs baseline; free flow is not significant', async () => {
    const b = build();
    const t0 = Date.now() - 10 * 60000;
    for (let i = 0; i < 8; i++) observe(b, 'cam1', [box(0, 200, 40, 240), box(400, 200, 440, 240), ...(i % 2 ? [box(100, 300, 140, 340)] : [])], t0 + i * 60000);
    let why = await b.rootCause.explainSegment('cam1');
    assert.strictEqual(why.significant, false);
    observe(b, 'cam1', Array.from({ length: 14 }, (_, k) => box((k % 7) * 90, 150 + Math.floor(k / 7) * 160, (k % 7) * 90 + 85, 300 + Math.floor(k / 7) * 160)));
    why = await b.rootCause.explainSegment('cam1');
    assert.strictEqual(why.significant, true);
    assert.strictEqual(why.primaryCause.cause, 'demand_surge');
    assert.ok(why.primaryCause.evidence[0].value.includes('z='));
    assert.ok(why.recommendedActions.every((a) => a.executionMode === 'recommendation'));
    assert.ok(why.caveats.some((c) => /replay/.test(c)));
  });

  await test('root cause: no observation → No live data available', async () => {
    const b = build();
    const why = await b.rootCause.explainSegment('cam2');
    assert.strictEqual(why.dataAvailable, false);
    assert.strictEqual(why.explanation, 'No live data available');
  });

  await test('corridor: state machine, safety gate, never claims signal change', async () => {
    const b = build();
    observe(b, 'cam1', [box(0, 200, 300, 500)]);
    const c = {
      corridorId: 'cor-test', vehicleId: 'AMB-1', priority: 1, origin: { lat: 28.62, lng: 77.20 }, requested: {},
      mode: 'RECOMMENDATION', controller: { integrated: false }, signalsChanged: false, state: 'DETECTED', history: [], createdAt: new Date().toISOString(),
    };
    b.world.upsertVehicle({ id: 'AMB-1', type: 'ambulance', lat: 28.62, lng: 77.20 });
    b.corridors.corridors.set(c.corridorId, c);
    const best = {
      route: { distance: 3000, duration: 400, geometry: { type: 'LineString', coordinates: [[77.20, 28.62], [77.2090, 28.6239], [77.215, 28.6269]] } },
      intersections: [{ intersectionId: 'int-cam1', cameraId: 'cam1', name: 'North - Junction A', alongM: 1000, etaSec: 130, current: { pcu: 1, persons: 0 }, predicted: null, loadX: 0.06 }],
      linkDelaySec: 1,
    };
    c.route = { distanceKm: 3, freeFlowMin: 6.7, geometry: best.route.geometry };
    c.destination = { name: 'Test Hospital', lat: 28.6269, lng: 77.215, source: 'openstreetmap' };
    c.intersections = best.intersections.map((i) => ({ ...i, plan: { holdSec: 25, windowStartSec: 115, windowEndSec: 140, executionMode: 'RECOMMENDATION' } }));
    const { SignalPlanService } = require('../signal_controller');
    b.corridors.registerSignals(new SignalPlanService({ intersections: () => [{ id: 'int-cam1', cameraId: 'cam1', name: 'North - Junction A' }], simulate: (sc) => b.simulation.run(sc) }));
    c.simulation = b.corridors.simulate(best);
    assert.ok(c.simulation.timeSavedSec > 0);
    assert.strictEqual(c.simulation.crossTrafficImpact.vehicleDelaySec, null, 'unobserved cross traffic is not invented');
    c.state = 'PENDING_APPROVAL';
    await assert.rejects(() => b.corridors.activate('cor-test', 'op'), /expected APPROVED/);
    b.corridors.approve('cor-test', 'operator');
    await b.corridors.activate('cor-test', 'operator');
    assert.strictEqual(c.state, 'ACTIVE');
    assert.strictEqual(c.signalsChanged, false);
    assert.ok(/no signal has been changed/i.test(c.history[c.history.length - 1].note));
    assert.strictEqual(c.signalPlans.length, 1);
    assert.strictEqual(c.signalPlans[0].status, 'SIMULATED', 'simulation controller never EXECUTED');
    assert.strictEqual(c.intersections[0].plan.status, 'SIMULATED');
    assert.ok(c.intersections[0].plan.validFrom && c.intersections[0].plan.validUntil);
    assert.strictEqual(c.eta.plannedEtaSec, c.simulation.corridorEtaSec);
    b.corridors.onVehiclePosition('AMB-1', { lat: 28.6239, lng: 77.2090 });
    assert.ok(c.eta.predictedEtaSec != null && c.eta.predictedBasis);
    b.corridors.onVehiclePosition('AMB-1', { lat: 28.6269, lng: 77.215 });
    assert.strictEqual(c.state, 'COMPLETED', 'arrival completes the corridor');
    assert.ok(c.eta.actualEtaSec >= 0);
    assert.strictEqual(c.eta.plausible, false, 'instant arrival is flagged implausible');
    assert.strictEqual(c.eta.timeSavedSec, null, 'no time-saved claim from an implausible track');
    assert.ok(websterDelay(0.9) > websterDelay(0.1));
  });

  await test('coordinator: conflicts resolved, no-evidence proposals down-weighted, actuation = recommendation', () => {
    const recs = [
      { action: 'increase_signal_duration', target: 'seg-cam1', priority: 'high', confidence: 0.8, evidence: [{ label: 'x', value: '1' }] },
      { action: 'maintain_current_signal_plan', target: 'seg-cam1', priority: 'low', confidence: 0.7, evidence: [] },
      { action: 'alternate_route', target: 'seg-cam2', priority: 'medium', confidence: 0.6, evidence: [] },
    ];
    const { recommendations, conflicts } = detectConflicts(recs);
    assert.strictEqual(conflicts.length, 1);
    assert.strictEqual(conflicts[0].kept, 'increase_signal_duration');
    const checked = rank(safetyCheck(recommendations, { controllerIntegrated: false }));
    const sig = checked.find((r) => r.action === 'increase_signal_duration');
    assert.strictEqual(sig.executionMode, 'recommendation');
    assert.strictEqual(sig.requiresApproval, true);
    const alt = checked.find((r) => r.action === 'alternate_route');
    assert.strictEqual(alt.confidence, 0.3, 'no evidence → confidence halved');
    assert.strictEqual(alt.evidenceStrength, 'none');
  });

  await test('voice: intents and unsafe commands are never executed', () => {
    assert.strictEqual(detectIntent('Where am I?'), 'where_am_i');
    assert.strictEqual(detectIntent("What's happening around me"), 'around_me');
    assert.strictEqual(detectIntent('Why is traffic bad here?'), 'why_here');
    assert.strictEqual(detectIntent('Find another route'), 'find_route');
    assert.strictEqual(detectIntent('Take me around congestion'), 'around_congestion');
    assert.strictEqual(detectIntent('Find fastest hospital route'), 'hospital_route');
    assert.strictEqual(detectIntent('Show nearby incidents'), 'nearby_incidents');
    assert.strictEqual(detectIntent('Simulate closing this road'), 'simulate_close');
    assert.strictEqual(detectIntent('Turn the signal green'), 'unsafe_control');
    assert.strictEqual(detectIntent('Close this road'), 'unsafe_control');
    assert.strictEqual(detectIntent('activate the corridor'), 'unsafe_control');
  });

  await test('voice: camera, corridor, route-why and policy intents', () => {
    assert.strictEqual(detectIntent('Show camera 42'), 'show_camera');
    assert.strictEqual(detectIntent('Show ambulance corridor'), 'show_corridor');
    assert.strictEqual(detectIntent('Why did the AI choose this route?'), 'why_route');
    assert.strictEqual(detectIntent('What is the procedure for a green corridor?'), 'policy');
  });

  await test('events: EVT ids, lifecycle DETECTED→CORRELATED→INVESTIGATING→RESOLVED, timeline, search', () => {
    const ev = new EventStore();
    const base = { latitude: 28.6239, longitude: 77.2090 };
    const e = ev.ingest({ ...base, type: 'accident', source: 'operator', confidence: 0.8, severity: 'high', description: 'two-car collision' });
    assert.ok(/^EVT-\d{4}-[0-9A-F]{6}$/.test(e.eventId), e.eventId);
    assert.ok(/^OBS-/.test(e.relatedEvents[0]));
    assert.strictEqual(e.lifecycle, 'DETECTED');
    ev.ingest({ ...base, type: 'cctv_blockage', source: 'cctv', entityId: 'cam1', confidence: 0.6 });
    assert.strictEqual(e.lifecycle, 'CORRELATED');
    ev.transition(e.eventId, 'INVESTIGATING', 'operator', 'unit dispatched');
    assert.strictEqual(e.sticky, true, 'operator-owned events are not auto-resolved');
    assert.throws(() => ev.transition(e.eventId, 'DETECTED', 'op'), /lifecycle must be one of/);
    ev.note(e.eventId, 'Decision', 'divert traffic', 'coordinator');
    ev.note(e.eventId, 'Decision', 'divert traffic', 'coordinator');
    assert.strictEqual(e.timeline.filter((t) => t.stage === 'Decision').length, 1, 'decision notes de-duplicated');
    assert.strictEqual(ev.search('collision').length, 1);
    assert.strictEqual(ev.search('investigating accident').length, 1);
    ev.transition(e.eventId, 'RESOLVED', 'operator');
    assert.deepStrictEqual(e.timeline.map((t) => t.stage), ['Detected', 'Correlated', 'Investigating', 'Decision', 'Resolved']);
  });

  await test('prediction: probability and confidence come from the residual error model', async () => {
    const b = build();
    const t0 = Date.now() - 20 * 60000;
    for (let i = 0; i < 20; i++) observe(b, 'cam1', Array.from({ length: 4 + (i % 3) }, (_, k) => box(k * 30, 200, k * 30 + 25, 240)), t0 + i * 60000);
    const r = await b.predictions.predict('seg-cam1', [5]);
    const h = r.horizons[0];
    assert.strictEqual(h.available, true);
    assert.ok(h.probability >= 0 && h.probability <= 1);
    assert.ok(h.confidence >= 0 && h.confidence <= 1);
    assert.strictEqual(h.predictedLevel, h.level.toUpperCase());
    assert.ok(h.factors.length === 3 && h.sigma > 0);
    assert.ok(h.value < 0.6 ? h.probability < 0.5 : h.probability >= 0.5, 'P(heavy+) consistent with point forecast');
  });

  await test('traffic state: FREE/LIGHT/MODERATE/HEAVY/SEVERE and unknown', () => {
    const { levelLabel } = require('../congestion_pipeline');
    assert.deepStrictEqual([0.1, 0.3, 0.5, 0.7, 0.9].map(levelLabel), ['free', 'light', 'moderate', 'heavy', 'severe']);
    assert.strictEqual(levelLabel(null), 'unknown');
  });

  await test('corridor overrides: reject and escalate are audited; states use PENDING_APPROVAL', async () => {
    const audits = [];
    const b = build();
    b.corridors.audit = (u, a, id) => audits.push(a + ':' + id);
    const c = { corridorId: 'cor-x', vehicleId: 'AMB-2', origin: { lat: 28.62, lng: 77.2 }, requested: {}, mode: 'RECOMMENDATION', controller: { integrated: false }, signalsChanged: false, state: 'PENDING_APPROVAL', history: [], createdAt: new Date().toISOString() };
    b.corridors.corridors.set(c.corridorId, c);
    b.corridors.escalate('cor-x', 'op', 'hospital full');
    assert.strictEqual(c.escalated.note, 'hospital full');
    b.corridors.reject('cor-x', 'op', 'route unsafe');
    assert.strictEqual(c.state, 'REJECTED');
    assert.throws(() => b.corridors.approve('cor-x', 'op'), /expected PENDING_APPROVAL/);
    assert.deepStrictEqual(audits, ['corridor_escalate:cor-x', 'corridor_reject:cor-x']);
    const plan = b.corridors._intersectionPlan({ intersectionId: 'int-cam1', etaSec: 60, current: { pcu: 12, lanes: 2, persons: 7, level: 'heavy', confidence: 0.7 }, predicted: null }, 'RECOMMENDATION');
    assert.strictEqual(plan.expectedQueuePcuPerLane, 6);
    assert.strictEqual(plan.readiness, 'NEEDS_FIELD_CONFIRMATION');
    assert.strictEqual(plan.risk, 'high');
    assert.strictEqual(plan.plan.status, 'RECOMMENDED');
  });

  await test('knowledge base: BM25 retrieval answers with source references', () => {
    const path = require('path');
    const { KnowledgeBase } = require('../knowledge');
    const kb = new KnowledgeBase([{ dir: path.join(__dirname, '..', '..', '..', 'knowledge'), kind: 'knowledge' }]);
    const r = kb.ask('Can a corridor change traffic signals?');
    assert.ok(r.sources.length > 0);
    assert.ok(r.sources[0].file.startsWith('knowledge/'));
    assert.ok(/\[1\]/.test(r.answer));
    assert.strictEqual(kb.ask('zebra unicorn quantum').sources.length, 0);
  });

  await test('API aliases map domain namespaces onto existing handlers', () => {
    const { aliasMiddleware } = require('../../api_aliases');
    const run = (method, url) => { const req = { method, url }; aliasMiddleware(req, { setHeader() {} }, () => {}); return req.url; };
    assert.strictEqual(run('GET', '/api/traffic/state'), '/api/city/congestion');
    assert.strictEqual(run('GET', '/api/incidents?status=active'), '/api/city/events?status=active&family=incident');
    assert.strictEqual(run('POST', '/api/green-corridor/cor-1/approve'), '/api/city/corridors/cor-1/approve');
    assert.strictEqual(run('POST', '/api/simulation/run'), '/api/city/simulate');
    assert.strictEqual(run('GET', '/api/agents'), '/api/ai/multi-agent');
    assert.strictEqual(run('GET', '/api/health'), '/api/health', 'unrelated routes untouched');
  });

  await test('camera registry: REPLAY default, env RTSP override, LIVE only with a recent frame, OFFLINE + backoff', () => {
    const { CameraRegistry } = require('../camera_registry');
    const cams = [{ id: 'cam1', name: 'A', lat: 28.6, lng: 77.2 }, { id: 'cam2', name: 'B', lat: 28.61, lng: 77.21 }];
    const reg = new CameraRegistry({ defaults: cams, replayDir: '.', env: { RTSP_CAM2: 'rtsp://user:secret@10.0.0.5/stream' } });
    assert.strictEqual(reg.cameras, cams, 'array normalized in place');
    assert.strictEqual(reg.get('cam1').sourceType, 'REPLAY');
    assert.strictEqual(reg.get('cam2').sourceType, 'LIVE_RTSP');
    assert.strictEqual(reg.status('cam2'), 'UNKNOWN', 'configured is not connected');
    assert.strictEqual(reg.view(reg.get('cam2'), { role: 'admin' }).streamUrl, 'rtsp://***@10.0.0.5/stream', 'credentials masked');
    assert.strictEqual(reg.view(reg.get('cam2'), { role: 'viewer' }).streamUrl, undefined, 'viewers never see stream URLs');
    reg.noteFailure('cam2', 'Unable to read stream frame');
    assert.strictEqual(reg.status('cam2'), 'OFFLINE');
    assert.strictEqual(reg.shouldAttempt('cam2'), false, 'backoff active');
    const first = reg.health.cam2.nextRetryAt - Date.now();
    reg.noteFailure('cam2', 'again');
    assert.ok(reg.health.cam2.nextRetryAt - Date.now() > first, 'exponential backoff grows');
    reg.noteSuccess('cam2', { latencyMs: 120 });
    assert.strictEqual(reg.status('cam2'), 'LIVE');
    reg.noteSuccess('cam1');
    assert.strictEqual(reg.status('cam1'), 'REPLAY', 'replay is never LIVE');
    assert.strictEqual(reg.status('cam2', Date.now() + 2 * 60 * 1000), 'UNKNOWN', 'LIVE expires without fresh frames');
  });

  await test('camera registry: validation rejects bad ids, URLs and paths outside MEDIA_DIR', async () => {
    const { CameraRegistry } = require('../camera_registry');
    const reg = new CameraRegistry({ defaults: [], replayDir: '.', mediaDir: __dirname });
    await assert.rejects(() => reg.upsert({ id: 'Bad Id!', lat: 1, lng: 1, sourceType: 'REPLAY' }, 'admin'), /id must match/);
    await assert.rejects(() => reg.upsert({ id: 'cam9', lat: 1, lng: 1, sourceType: 'LIVE_RTSP', streamUrl: 'file:///etc/passwd' }, 'admin'), /rtsp/);
    await assert.rejects(() => reg.upsert({ id: 'cam9', lat: 1, lng: 1, sourceType: 'VIDEO', streamUrl: '../../secret.mp4' }, 'admin'), /MEDIA_DIR/);
    await assert.rejects(() => reg.upsert({ id: 'cam9', lat: 999, lng: 1, sourceType: 'REPLAY' }, 'admin'), /lat\/lng/);
    const c = await reg.upsert({ id: 'cam9', name: 'New', lat: 28.6, lng: 77.2, sourceType: 'LIVE_RTSP', streamUrl: 'rtsp://cam.local/s' }, 'admin');
    assert.strictEqual(c.configuredBy, 'admin');
    assert.strictEqual(reg.cameras.length, 1);
  });

  await test('lane calibration: homography maps reference points to metres; polygon/box intersection area', () => {
    const L = require('../lane_calibration');
    const img = [[0.2, 0.9], [0.8, 0.9], [0.65, 0.4], [0.35, 0.4]];
    const world = [[0, 0], [7, 0], [7, 40], [0, 40]];
    const H = L.computeHomography(img, world);
    img.forEach((p, i) => {
      const g = L.applyHomography(H, p);
      assert.ok(Math.abs(g[0] - world[i][0]) < 1e-6 && Math.abs(g[1] - world[i][1]) < 1e-6);
    });
    assert.throws(() => L.computeHomography([[0, 0], [0, 0], [1, 1], [2, 2]], world), /degenerate/);
    const sq = [[0, 0], [1, 0], [1, 1], [0, 1]];
    assert.strictEqual(L.polygonArea(sq), 1);
    assert.ok(Math.abs(L.polygonRectIntersectionArea(sq, [0.5, 0.5, 2, 2]) - 0.25) < 1e-9);
    assert.strictEqual(L.polygonRectIntersectionArea(sq, [2, 2, 3, 3]), 0);
  });

  await test('lane calibration: validation, versioning, pipeline uses calibrated lanes; empty frame → null confidence', async () => {
    const { CalibrationStore } = require('../lane_calibration');
    const store = new CalibrationStore({});
    await assert.rejects(() => store.save('cam1', { lanes: [{ laneId: 'L1', direction: 'UP', polygon: [[0, 0], [1, 0], [1, 1]] }] }, 'admin'), /direction/);
    await assert.rejects(() => store.save('cam1', { lanes: [{ laneId: 'L1', direction: 'N', polygon: [[0, 0], [2, 0], [1, 1]] }] }, 'admin'), /normalized/);
    const lanes = [
      { laneId: 'NB1', direction: 'N', polygon: [[0.0, 0.3], [0.5, 0.3], [0.5, 1.0], [0.0, 1.0]] },
      { laneId: 'SB1', direction: 'S', polygon: [[0.5, 0.3], [1.0, 0.3], [1.0, 1.0], [0.5, 1.0]] },
      { laneId: 'SB2', direction: 'S', polygon: [[0.6, 0.0], [1.0, 0.0], [1.0, 0.3], [0.6, 0.3]] },
    ];
    const c1 = await store.save('cam1', { lanes, groundPlane: { imagePoints: [[0, 1], [1, 1], [1, 0.3], [0, 0.3]], worldPoints: [[0, 0], [10, 0], [10, 50], [0, 50]] } }, 'admin');
    assert.strictEqual(c1.version, 1);
    assert.strictEqual((await store.save('cam1', { lanes }, 'admin')).version, 2, 'versioned');
    const c = await store.save('cam1', { lanes, groundPlane: { imagePoints: [[0, 1], [1, 1], [1, 0.3], [0, 0.3]], worldPoints: [[0, 0], [10, 0], [10, 50], [0, 50]] } }, 'admin');
    assert.ok(store.visibleLengthM(c) >= 50, 'visible length from ground plane');
    const b = build();
    const seg = b.pipeline.ingest({ cameraId: 'cam1', timestamp: new Date().toISOString(), provenance: 'replay', detections: [box(0, 320, 300, 600)], imageSize: [640, 640] },
      { lanes: 2 }, { ...c, visibleLengthM: store.visibleLengthM(c) });
    assert.deepStrictEqual(seg.laneOccupancy.map((l) => l.id), ['NB1', 'SB1', 'SB2']);
    assert.ok(seg.laneOccupancy[0].occupancy > 0 && seg.laneOccupancy[2].occupancy === 0);
    assert.ok(seg.capacity.lanesSource.startsWith('calibration'));
    assert.strictEqual(seg.capacity.lanes, 3);
    const empty = b.pipeline.ingest({ cameraId: 'cam2', timestamp: new Date().toISOString(), provenance: 'replay', detections: [], imageSize: [640, 640] }, null);
    assert.strictEqual(empty.baseConfidence, null, 'no detections → unknown confidence, not a prior');
  });

  await test('forecasting: trained ridge-AR beats persistence on held-out data; metrics computed; insufficient data refused', async () => {
    const { ForecastingService } = require('../forecasting');
    // TEST DATA: deterministic periodic series (period 30 min) with seeded pseudo-noise
    let seed = 7;
    const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648 - 0.5; };
    const t0 = Date.parse('2026-01-01T00:00:00Z');
    const mk = (phase) => Array.from({ length: 400 }, (_, i) => ({
      t: t0 + i * 60000, score: Math.max(0, Math.min(1, 0.5 + 0.3 * Math.sin((2 * Math.PI * (i + phase)) / 30) + 0.03 * rnd())), vehicleCount: 10, occupancy: 0.2, speed: null,
    }));
    const history = { camA: mk(0), camB: mk(7) };
    const fallback = { predict: async (id, hs) => ({ entityId: id, available: false, horizons: (hs || [5, 15, 30, 60]).map((h) => ({ horizonMin: h, available: false, reason: 'fallback' })) }) };
    const fs1 = new ForecastingService({ loadHistory: async (seg) => (seg ? { [seg]: history[seg] } : history), fallback });
    const s = await fs1.train();
    const h15 = s.horizons[15];
    assert.strictEqual(h15.served, 'ridge-ar', h15.reason);
    assert.ok(h15.evaluation['ridge-ar'].rmse < h15.evaluation.persistence.rmse);
    // serving: shift the series so its last bucket is "now" → ridge horizon carries feature contributions
    const shift = Date.now() - history.camA[history.camA.length - 1].t;
    history.camA.forEach((r) => { r.t += shift; });
    const p = await fs1.predict('seg-camA', [15]);
    assert.ok(String(p.horizons[0].modelVersion).startsWith('ridge-ar'), p.horizons[0].servedReason);
    assert.ok(p.horizons[0].factors.length > 0 && p.horizons[0].factors.every((f) => /contribution/.test(f.factor) && Number.isFinite(f.value)));
    assert.ok(/ridge/.test(p.method));
    assert.ok(h15.evaluation['ridge-ar'].samples >= 10 && h15.evaluation['ridge-ar'].macroF1 >= 0);
    const tiny = new ForecastingService({ loadHistory: async () => ({ camA: history.camA.slice(0, 20) }), fallback });
    const s2 = await tiny.train();
    assert.strictEqual(s2.horizons[5].served, 'holt-linear');
    assert.ok(/insufficient history/.test(s2.horizons[5].reason));
    assert.strictEqual(s2.horizons[5].evaluation, null, 'no metrics without validation data');
  });

  await test('satellite: no bounds → geolocation unavailable; bounds → projected hotspots; fusion age gate', () => {
    const { analyze } = require('../satellite_intel');
    const box = (x, y) => ({ bbox: [x - 4, y - 4, x + 4, y + 4], confidence: 0.8, class_name: 'car' });
    // 6 cars clustered near pixel (100,100), 3 scattered singles
    const dets = [box(100, 100), box(104, 98), box(98, 106), box(102, 102), box(106, 104), box(96, 96), box(500, 80), box(80, 520), box(560, 560)];
    const none = analyze({ detections: dets, imageSize: [640, 640], model: 'm' });
    assert.strictEqual(none.geolocated, false);
    assert.strictEqual(none.message, 'Geolocation unavailable');
    assert.strictEqual(none.hotspots.length, 0);
    assert.strictEqual(none.density, null);
    assert.ok(none.detections.every((d) => d.lat === undefined), 'no coordinates without geo-reference');
    const bounds = { north: 28.63, south: 28.62, east: 77.21, west: 77.2 };
    const g = analyze({ detections: dets, imageSize: [640, 640], bounds, model: 'm', capturedAt: new Date().toISOString() });
    assert.strictEqual(g.geolocated, true);
    assert.strictEqual(g.vehicleCount, 9);
    assert.strictEqual(g.hotspots.length, 1);
    const h = g.hotspots[0];
    assert.strictEqual(h.vehicleCount, 6);
    // pixel (100,100)/640 → lat 28.63 - 0.156*0.01, lng 77.2 + 0.156*0.01
    assert.ok(Math.abs(h.lat - (28.63 - (100 / 640) * 0.01)) < 0.0003 && Math.abs(h.lng - (77.2 + (100 / 640) * 0.01)) < 0.0003);
    assert.strictEqual(g.fusable, true);
    const old = analyze({ detections: dets, imageSize: [640, 640], bounds, model: 'm', capturedAt: new Date(Date.now() - 3600e3).toISOString() });
    assert.strictEqual(old.fusable, false);
    assert.strictEqual(analyze({ detections: dets, bounds: { north: 1, south: 2, east: 3, west: 4 } }).geolocated, false);
  });

  await test('weather: impact factors, unavailable provider, failure keeps no fabricated values, weather scenario', async () => {
    const { WeatherService, trafficImpact, PROVIDERS } = require('../weather');
    assert.strictEqual(trafficImpact({ precipitationMmH: 0, visibilityM: 10000, windKmh: 5, weatherCode: 0 }).adverse, false);
    const heavy = trafficImpact({ precipitationMmH: 12, visibilityM: 300, windKmh: 10, weatherCode: 65 });
    assert.ok(heavy.adverse && heavy.capacityFactor < 0.8 && heavy.reasons.length === 2);
    const off = new WeatherService({ provider: 'none' });
    assert.strictEqual(off.get().available, false);
    assert.strictEqual(off.get().message, 'Weather data unavailable');
    PROVIDERS.failing = { name: 'failing', async current() { throw new Error('network down'); } };
    const bad = new WeatherService({ provider: 'failing' });
    bad.setLocation(28.6, 77.2);
    const r = await bad.refresh();
    assert.strictEqual(r.available, false);
    assert.ok(/network down/.test(r.reason));
    assert.strictEqual(r.temperatureC, undefined, 'no values without data');
    PROVIDERS.fixed = { name: 'fixed', async current() { return { observedAt: new Date().toISOString(), temperatureC: 20, precipitationMmH: 10, visibilityM: 5000, windKmh: 5, weatherCode: 65 }; } };
    const ok1 = new WeatherService({ provider: 'fixed' });
    ok1.setLocation(28.6, 77.2);
    const w = await ok1.refresh();
    assert.ok(w.available && w.impact.capacityFactor === 0.85 && w.condition === 'heavy rain' && /fixed/.test(w.label));
    delete PROVIDERS.failing; delete PROVIDERS.fixed;
  });

  await test('transit: unavailable by default; GTFS static fixture; GTFS-RT protobuf decode; affected routes', async () => {
    const path = require('path');
    const { TransitService, decodeVehiclePositions, parseCsvLine } = require('../transit');
    const none = new TransitService({ gtfsDir: '', rtUrl: '' });
    assert.strictEqual(none.status().available, false);
    assert.strictEqual(none.status().message, 'Public transport data unavailable');
    assert.strictEqual(none.stopsNear(28.6, 77.2), null);
    assert.deepStrictEqual(parseCsvLine('a,"b, c",""'), ['a', 'b, c', '']);
    // TEST DATA: synthetic fixture (tests/fixtures/gtfs)
    const t = new TransitService({ gtfsDir: path.join(__dirname, 'fixtures', 'gtfs'), rtUrl: '' });
    await t.loadStatic();
    assert.strictEqual(t.status().static.stops, 3);
    const near = t.stopsNear(28.6239, 77.209, 300);
    assert.strictEqual(near[0].id, 'S1');
    assert.strictEqual(near[0].name, 'Test Stop, Mahadev Rd');
    assert.deepStrictEqual(near[0].routes.map((r) => r.id), ['R1']);
    const aff = t.affectedRoutes([{ id: 'road-cam1', name: 'Mahadev Road', lat: 28.6239, lng: 77.209 }]);
    assert.strictEqual(aff.length, 1);
    assert.strictEqual(aff[0].shortName, 'T1');
    assert.strictEqual(aff[0].type, 'bus');
    // minimal protobuf encoder for a GTFS-RT FeedMessage with one VehiclePosition
    const varint = (n) => { const b = []; do { let x = n % 128; n = Math.floor(n / 128); if (n) x |= 128; b.push(x); } while (n); return Buffer.from(b); };
    const key = (no, wt) => varint(no * 8 + wt);
    const lenField = (no, buf) => Buffer.concat([key(no, 2), varint(buf.length), buf]);
    const str = (no, s) => lenField(no, Buffer.from(s, 'utf8'));
    const f32 = (no, v) => { const b = Buffer.alloc(4); b.writeFloatLE(v); return Buffer.concat([key(no, 5), b]); };
    const u64 = (no, v) => Buffer.concat([key(no, 0), varint(v)]);
    const ts = 1791400000;
    const vp = Buffer.concat([
      lenField(1, Buffer.concat([str(1, 'T1-1'), str(5, 'R1')])),
      lenField(2, Buffer.concat([f32(1, 28.6241), f32(2, 77.2093), f32(5, 5)])),
      u64(5, ts),
      lenField(8, Buffer.concat([str(1, 'BUS-7'), str(2, 'DL1PC0007')])),
    ]);
    const feed = Buffer.concat([lenField(1, Buffer.concat([str(1, '2.0'), u64(3, ts)])), lenField(2, Buffer.concat([str(1, 'e1'), lenField(4, vp)]))]);
    const d = decodeVehiclePositions(feed);
    assert.strictEqual(d.vehicles.length, 1);
    const v = d.vehicles[0];
    assert.strictEqual(v.id, 'BUS-7');
    assert.strictEqual(v.routeId, 'R1');
    assert.ok(Math.abs(v.lat - 28.6241) < 1e-4 && Math.abs(v.lng - 77.2093) < 1e-4);
    assert.strictEqual(v.speedKmh, 18);
    assert.strictEqual(v.timestamp, new Date(ts * 1000).toISOString());
  });

  await test('simulation providers: deterministic always; SUMO availability detected; SUMO run when installed', async () => {
    const { SimulationProviders, SumoProvider } = require('../sim_providers');
    // TEST DATA: declared baseline (operator-supplied) for two roads
    const world = { cameras: [{ id: 'cam1', lat: 28.62, lng: 77.2 }, { id: 'cam2', lat: 28.63, lng: 77.21 }], road: (id) => ({ displayName: 'Road ' + id, lanes: 2, highway: 'primary' }) };
    const engine = new SimulationEngine({ world, pipeline: { get: () => null }, corridors: { list: () => [] } });
    const override = [{ cameraId: 'cam1', pcu: 12, capacityPcu: 16, lanes: 2 }, { cameraId: 'cam2', pcu: 6, capacityPcu: 16, lanes: 2 }];
    const sp = new SimulationProviders(engine);
    const det = await sp.run('deterministic', { type: 'incident', params: { cameraId: 'cam1', lanesBlocked: 1 } }, { baselineOverride: override });
    assert.strictEqual(det.engine, 'deterministic-bpr');
    const saved = { SUMO_HOME: process.env.SUMO_HOME, SUMO_BINARY: process.env.SUMO_BINARY, PATH: process.env.PATH };
    process.env.SUMO_HOME = ''; process.env.SUMO_BINARY = ''; process.env.PATH = '';
    const missing = new SumoProvider(engine);
    Object.assign(process.env, saved);
    assert.strictEqual(missing.availability().available, false);
    assert.strictEqual(missing.availability().message, 'SUMO not installed');
    await assert.rejects(() => missing.run({ type: 'incident', params: {} }), /SUMO not installed/);
    const real = new SumoProvider(engine);
    if (!real.availability().available) { console.log('     (SUMO not installed — live SUMO run skipped)'); return; }
    await assert.rejects(() => real.run({ type: 'close_road', params: { cameraId: 'cam1' } }, { baselineOverride: override }), /supports/);
    const r = await real.run({ type: 'incident', params: { cameraId: 'cam1', lanesBlocked: 1 } }, { baselineOverride: override });
    assert.strictEqual(r.engine, 'sumo');
    const cam1 = r.roads.find((x) => x.cameraId === 'cam1');
    const cam2 = r.roads.find((x) => x.cameraId === 'cam2');
    assert.ok(cam1.baseline.meanTimeInSystemSec > 0 && cam1.scenario.meanTimeInSystemSec > cam1.baseline.meanTimeInSystemSec, 'closed lane increases time in system');
    assert.ok(r.summary.scenarioVehicleHours > r.summary.baselineVehicleHours, 'queued vehicles counted');
    assert.ok(Math.abs(cam2.deltaTravelTimeSec) < 1, 'untouched road unchanged (same seed)');
  });

  await test('signal plans: safety validation; simulation controller never EXECUTED; HTTP EXECUTED only on confirmation', async () => {
    const { SignalPlanService, validatePlan, HttpSignalController } = require('../signal_controller');
    const http = require('http');
    const intersections = () => [{ id: 'int-cam1', cameraId: 'cam1', name: 'J1' }];
    const good = { cycleSec: 90, phases: [{ name: 'NS', greenSec: 45 }, { name: 'EW', greenSec: 35 }] }; // 45+35+2*5 = 90
    assert.deepStrictEqual(validatePlan(good), []);
    assert.ok(validatePlan({ cycleSec: 90, phases: [{ name: 'NS', greenSec: 5 }, { name: 'EW', greenSec: 75 }] }).some((e) => /green/.test(e)));
    assert.ok(validatePlan({ cycleSec: 90, phases: [{ name: 'NS', greenSec: 40 }, { name: 'EW', greenSec: 30 }] }).some((e) => /cycle/.test(e)));
    const audits = [];
    const sim = new SignalPlanService({ intersections, simulate: async () => ({ delta: { meanVC: -0.1 }, notes: ['x'], method: 'bpr' }), audit: (u, a, id) => audits.push(a) });
    assert.throws(() => sim.propose('int-cam1', { cycleSec: 300, phases: [] }, 'op'), /unsafe/);
    const p = sim.propose('int-cam1', { ...good, reason: 'test' }, 'op');
    assert.strictEqual(p.status, 'RECOMMENDED');
    await assert.rejects(() => sim.apply(p.planId, 'admin'), /APPROVED/);
    sim.approve(p.planId, 'op');
    const done = await sim.apply(p.planId, 'admin');
    assert.strictEqual(done.status, 'SIMULATED');
    assert.strictEqual(done.execution.confirmed, false);
    assert.ok(done.simulation.available && done.simulation.greenRatio === 0.5);
    assert.ok(audits.includes('signal_plan_simulated') && !audits.includes('signal_plan_executed'));

    // TEST DATA: fake controller gateway — first plan confirmed, second not confirmed
    let n = 0;
    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        if (req.method === 'POST' && req.url === '/plans') { n += 1; return res.end(JSON.stringify(n === 1 ? { confirmed: true, executionId: 'X1' } : { confirmed: false })); }
        if (req.url === '/executions/X1') return res.end(JSON.stringify({ confirmed: true, state: 'running' }));
        res.statusCode = 404; res.end('{}');
      });
    });
    await new Promise((r) => srv.listen(0, r));
    const ctl = new HttpSignalController({ url: 'http://127.0.0.1:' + srv.address().port });
    const svc = new SignalPlanService({ controller: ctl, intersections, simulate: null });
    const a = svc.propose('int-cam1', good, 'op'); svc.approve(a.planId, 'op');
    const ea = await svc.apply(a.planId, 'admin');
    assert.strictEqual(ea.status, 'EXECUTED');
    assert.strictEqual(ea.execution.executionId, 'X1');
    const b = svc.propose('int-cam1', good, 'op'); svc.approve(b.planId, 'op');
    const eb = await svc.apply(b.planId, 'admin');
    assert.strictEqual(eb.status, 'FAILED', 'unconfirmed plan is never EXECUTED');
    srv.close();
    const down = new SignalPlanService({ controller: new HttpSignalController({ url: 'http://127.0.0.1:1' }), intersections });
    const c = down.propose('int-cam1', good, 'op'); down.approve(c.planId, 'op');
    assert.strictEqual((await down.apply(c.planId, 'admin')).status, 'FAILED');
  });

  await test('decision memory: event → proposal → decision → action → outcome chain; place/time query; yesterday window', async () => {
    const { DecisionMemory, timeWindow } = require('../decision_memory');
    const m = new DecisionMemory({});
    const here = { lat: 28.6239, lng: 77.209 };
    let step = 0;
    const t0 = Date.now() - 86400000;
    Object.defineProperty(globalThis, '__memTs', { configurable: true, get: () => new Date(t0 + (step++) * 1000).toISOString() });
    m.record({ kind: 'event', refId: 'EVT-1', chainId: 'EVT-1', ...here, summary: 'accident (high)', ts: globalThis.__memTs });
    assert.strictEqual(m.record({ kind: 'event', refId: 'EVT-1', chainId: 'EVT-1', ...here, summary: 'accident (high)' }), null, 'duplicate within 60 s ignored');
    m.record({ kind: 'proposal', refId: 'verify::EVT-1', chainId: 'EVT-1', ...here, actor: 'coordinator', summary: 'Verify and clear incident (80%, advisory)', ts: globalThis.__memTs });
    m.record({ kind: 'decision', refId: 'EVT-1', chainId: 'EVT-1', ...here, actor: 'operator', summary: 'event investigating EVT-1 by operator', ts: globalThis.__memTs });
    m.record({ kind: 'action', refId: 'SIG-1', chainId: 'EVT-1', ...here, actor: 'admin', summary: 'signal plan simulated SIG-1 by admin', ts: globalThis.__memTs });
    m.record({ kind: 'outcome', refId: 'verify::EVT-1', chainId: 'EVT-1', ...here, summary: 'improved (score 0.8 → 0.5)', ts: globalThis.__memTs });
    m.record({ kind: 'event', refId: 'EVT-2', lat: 28.70, lng: 77.30, summary: 'far away event', ts: globalThis.__memTs });
    assert.strictEqual(m.record({ kind: 'bogus', summary: 'x' }), null);
    const chain = await m.chain('EVT-1');
    assert.deepStrictEqual(chain.map((r) => r.kind), ['event', 'proposal', 'decision', 'action', 'outcome']);
    const w = timeWindow('What happened here yesterday?');
    assert.strictEqual(w.label, 'yesterday');
    const near = await m.query({ ...here, radiusM: 500, from: new Date(Date.now() - 2 * 86400000).toISOString(), to: new Date().toISOString() });
    assert.strictEqual(near.length, 5, 'far event excluded by radius');
    const s = DecisionMemory.summarize(near);
    assert.deepStrictEqual(s.counts, { event: 1, proposal: 1, decision: 1, action: 1, outcome: 1 });
    assert.ok(/1 event/.test(s.text) && /operator decision/.test(s.text));
    assert.ok(/No recorded/.test(DecisionMemory.summarize([]).text));
    assert.strictEqual(timeWindow('last 3 hours').label, 'last 3 hours');
  });

  console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`);
})();
