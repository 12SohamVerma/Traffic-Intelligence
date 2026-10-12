/**
 * /api/city/* — City Brain HTTP API.
 * Reads are open like the existing /api/ai/* endpoints; anything that writes state
 * (reports, GPS, corridors) requires operator or admin role.
 */
const { explainEvidence, templateWhy } = require('../traffic_llm');
const { handleVoice } = require('./voice_intents');
const { STRATEGIES } = require('./routing_engine');
const { SCENARIOS } = require('./simulation');
const osm = require('./osm_provider');
const express = require('express');
const satellite = require('./satellite_intel');
const { pointToPolyline: ptLine } = require('./geo');

const OPERATOR = ['admin', 'operator'];
const REPORTABLE_TYPES = ['incident', 'accident', 'road_closure', 'hazard', 'cctv_blockage', 'satellite_density', 'route_delay', 'speed_drop', 'pedestrian_on_carriageway'];

function parseLngLat(s) {
  const [lng, lat] = String(s || '').split(',').map(Number);
  return Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null;
}

function camId(id) {
  return String(id || '').replace(/^(seg|road|int)-/, '');
}

function send(res, fn) {
  Promise.resolve()
    .then(fn)
    .then((body) => {
      if (body === null || body === undefined) return res.status(404).json({ error: 'Not found' });
      return res.json(body);
    })
    .catch((err) => res.status(err.statusCode || 500).json({ error: err.message || 'Internal error' }));
}

function registerCityRoutes(app, brain, { requireRole, getSession, getMultiAgentFrame }) {
  const userOf = (req) => (req.user && req.user.username) || (getSession(req) || {}).username || 'anonymous';

  // ----- world model -----
  app.get('/api/city/state', (req, res) => send(res, () => brain.world.snapshot()));
  app.get('/api/city/entities/:id', (req, res) => send(res, () => brain.world.entity(req.params.id)));
  app.get('/api/city/nearby', (req, res) => send(res, () => {
    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw Object.assign(new Error('lat and lng required'), { statusCode: 400 });
    const types = req.query.types ? String(req.query.types).split(',') : null;
    const radius = Math.min(20000, Number(req.query.radius) || 1000);
    return { center: { lat, lng }, radiusM: radius, entities: brain.world.nearby(lat, lng, radius, types) };
  }));
  app.get('/api/city/hospitals', (req, res) => send(res, () => {
    const h = brain.world.hospitals || {};
    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);
    const list = Number.isFinite(lat) && Number.isFinite(lng) ? osm.nearestHospitals({ lat, lng }, h.data, Number(req.query.n) || 5) : (h.data || []);
    return { hospitals: list, source: list.length ? 'OpenStreetMap (ODbL)' : null, fetchedAt: h.fetchedAt ? new Date(h.fetchedAt).toISOString() : null, message: list.length ? undefined : 'No live data available' };
  }));
  app.get('/api/city/vehicles', (req, res) => send(res, () => ({ vehicles: brain.world.listVehicles({ emergencyOnly: req.query.emergency === '1' }) })));
  app.post('/api/city/vehicles/:id/position', requireRole(OPERATOR), (req, res) => send(res, () => {
    const b = req.body || {};
    if (!Number.isFinite(Number(b.lat)) || !Number.isFinite(Number(b.lng))) throw Object.assign(new Error('lat and lng required'), { statusCode: 400 });
    return { ok: true, vehicle: brain.reportVehicle({ ...b, id: req.params.id, reportedBy: userOf(req), provenance: 'gps' }) };
  }));

  // ----- events -----
  app.get('/api/city/events', (req, res) => send(res, () => {
    let list = req.query.q
      ? brain.events.search(String(req.query.q).slice(0, 120))
      : brain.events.list({ status: req.query.status, family: req.query.family, includeAtomic: req.query.includeAtomic === '1' });
    if (req.query.q && req.query.family) list = list.filter((e) => e.family === req.query.family);
    return { events: brain.enrichEvents(list) };
  }));
  app.post('/api/city/events/:id/lifecycle', requireRole(OPERATOR), (req, res) => send(res, () => {
    const b = req.body || {};
    const e = brain.events.transition(req.params.id, b.state, userOf(req), b.note ? String(b.note).slice(0, 300) : null);
    if (e) brain.audit(userOf(req), 'event_' + String(b.state).toLowerCase(), e.eventId);
    return e ? { ok: true, event: e } : null;
  }));
  app.get('/api/city/events/:id', (req, res) => send(res, () => {
    const rel = brain.world.incidentRelationships(req.params.id);
    if (!rel) return null;
    return { ...rel, event: { ...rel.event, priority: brain.prioritize(rel.event) } };
  }));
  app.get('/api/city/events/:id/evidence-graph', (req, res) => send(res, () => brain.evidenceGraph(req.params.id)));
  app.get('/api/city/events/:id/affected-roads', (req, res) => send(res, () => {
    const roads = brain.world.affectedRoads(req.params.id, Number(req.query.radius) || 400);
    return roads ? { eventId: req.params.id, roads } : null;
  }));
  app.post('/api/city/events', requireRole(OPERATOR), (req, res) => send(res, () => {
    const b = req.body || {};
    if (!REPORTABLE_TYPES.includes(b.type)) throw Object.assign(new Error(`type must be one of ${REPORTABLE_TYPES.join(', ')}`), { statusCode: 400 });
    const source = ['operator', 'satellite_ai', 'routing', 'gps', 'cctv'].includes(b.source) ? b.source : 'operator';
    const evt = brain.reportEvent({
      type: b.type,
      source,
      latitude: b.latitude ?? b.lat,
      longitude: b.longitude ?? b.lng,
      confidence: b.confidence != null ? b.confidence : source === 'operator' ? 0.8 : 0.5,
      severity: b.severity || 'medium',
      objects: b.objects || [],
      evidence: [{ label: source === 'operator' ? 'Operator report' : `${source} report`, value: b.description || b.type }, ...(b.evidence || [])],
      description: b.description || null,
      entityId: b.entityId || null,
    }, userOf(req));
    return { ok: true, event: evt };
  }));
  app.post('/api/city/events/:id/resolve', requireRole(OPERATOR), (req, res) => send(res, () => {
    const e = brain.events.resolve(req.params.id, userOf(req));
    if (e) brain.audit(userOf(req), 'event_resolve', e.eventId);
    return e ? { ok: true, event: e } : null;
  }));

  // ----- congestion + prediction -----
  app.get('/api/city/congestion', (req, res) => send(res, () => {
    const segs = brain.pipeline.all();
    return { segments: segs, dataState: brain.world.dataState(segs.filter((s) => !s.stale).length, brain.cameras.length), message: segs.length ? undefined : 'No live data available' };
  }));
  app.get('/api/city/congestion/:id', (req, res) => send(res, () => {
    const seg = brain.pipeline.get(camId(req.params.id));
    return seg || { cameraId: camId(req.params.id), message: 'No live data available' };
  }));
  app.get('/api/city/predict/:id', (req, res) => send(res, () => {
    const horizons = req.query.horizons ? String(req.query.horizons).split(',').map(Number).filter((h) => [5, 15, 30, 60].includes(h)) : undefined;
    return brain.forecasting.predict(`seg-${camId(req.params.id)}`, horizons && horizons.length ? horizons : undefined);
  }));
  app.get('/api/city/forecast/models', (req, res) => send(res, () => brain.forecasting.summary()));
  app.post('/api/city/forecast/train', requireRole(['admin']), (req, res) => send(res, async () => {
    const s = await brain.forecasting.train();
    brain.audit(userOf(req), 'model_retrain', Object.values(s.horizons).map((h) => `+${h.horizonMin}m:${h.served}`).join(','));
    return s;
  }));
  app.get('/api/city/predict', (req, res) => send(res, async () => {
    const out = [];
    for (const c of brain.cameras) out.push(await brain.forecasting.predict(`seg-${c.id}`));
    return { predictions: out, models: brain.predictions.models.map((m) => ({ name: m.name, method: m.method })) };
  }));

  // ----- WHY -----
  const withText = async (why) => {
    if (!why) return null;
    const t = await explainEvidence(why);
    return { ...why, explanation: t.text, explanationProvider: t.provider, explanationRejected: t.rejected || undefined };
  };
  app.get('/api/city/why/road/:id', (req, res) => send(res, async () => withText(await brain.rootCause.explainSegment(camId(req.params.id)))));
  app.get('/api/city/why/event/:id', (req, res) => send(res, async () => withText(await brain.rootCause.explainEvent(req.params.id))));
  app.get('/api/city/why/corridor/:id', (req, res) => send(res, () => {
    const c = brain.corridors.get(req.params.id);
    if (!c) return null;
    const sim = c.simulation;
    const evidence = [
      { label: 'Ambulance GPS', value: `${c.vehicleId} at ${c.origin.lat.toFixed(5)}, ${c.origin.lng.toFixed(5)}` },
      ...(c.destination ? [{ label: 'Destination', value: `${c.destination.name} (${c.destination.source})` }] : []),
      ...(c.hospitalOptions ? [{ label: 'Hospital choice', value: c.hospitalOptions.map((h) => `${h.name} ${h.emergencyEtaMin} min`).join('; ') }] : []),
      ...(c.route ? [{ label: 'Route', value: `${c.route.distanceKm} km, ${c.route.freeFlowMin} min free-flow` }] : []),
      { label: 'Monitored intersections on route', value: String((c.intersections || []).length) },
      ...(sim ? [{ label: 'Simulated ETA', value: `${sim.baselineEtaSec}s without corridor → ${sim.corridorEtaSec}s with corridor` }] : []),
    ];
    const failed = c.safety ? c.safety.checks.filter((x) => !x.passed) : [];
    return {
      target: { kind: 'corridor', id: c.corridorId, name: `Corridor for ${c.vehicleId}` },
      state: c.state,
      mode: c.mode,
      signalsChanged: c.signalsChanged,
      primaryCause: { cause: 'emergency_vehicle', evidence: evidence.slice(0, 2) },
      evidence,
      safety: c.safety,
      predictedImpact: sim || null,
      confidence: c.safety && c.safety.approvable ? 0.8 : 0.4,
      recommendedActions: c.state === 'PENDING_APPROVAL' && c.safety && c.safety.approvable
        ? [{ action: 'approve_corridor', text: 'Operator review and approval', executionMode: c.mode }]
        : [],
      explanation: [
        `${c.vehicleId} → ${c.destination ? c.destination.name : 'destination pending'}.`,
        sim ? (sim.note ? sim.note : `Simulation: ${sim.timeSavedSec}s saved (${sim.method}).`) : '',
        sim && sim.unobservedIntersections ? `${sim.unobservedIntersections} intersection(s) on route have no live data.` : '',
        failed.length ? `Checks not passed: ${failed.map((x) => x.check).join(', ')}.` : 'All safety checks passed.',
        c.signalsChanged ? 'Controller confirmed the corridor.' : 'No signal has been changed — RECOMMENDATION mode.',
      ].filter(Boolean).join(' '),
    };
  }));
  app.get('/api/city/why/decision', (req, res) => send(res, () => {
    if (!getMultiAgentFrame) return null;
    const multi = getMultiAgentFrame();
    const recs = multi.recommendations || [];
    const idx = req.query.index != null
      ? Number(req.query.index)
      : req.query.action
        ? recs.findIndex((x) => x.action === req.query.action && (!req.query.target || x.target === req.query.target))
        : 0;
    const r = recs[idx];
    if (!r) return { message: 'No live data available', recommendations: recs.length };
    return {
      target: { kind: 'decision', id: `${r.action}::${r.target || '_global'}`, name: r.recommendation },
      primaryCause: { cause: r.action, evidence: r.evidence || [] },
      contributingCauses: (r.sourceChain || []).map((s) => ({ cause: s.agentName, score: s.confidence })),
      evidence: r.evidence || [],
      confidence: r.confidence,
      predictedImpact: r.expectedImpact || null,
      simulation: r.simulation || null,
      recommendedActions: [{ action: r.action, text: r.recommendation, executionMode: r.executionMode, requiresApproval: r.requiresApproval }],
      relatedEvents: r.relatedEvents || [],
      conflicts: (multi.conflicts || []).filter((c) => c.target === (r.target || '_global')),
      explanation: `${r.recommendation}. Proposed by ${(r.contributorNames || []).join(', ')} (confidence ${r.confidencePercent}%, evidence ${r.evidenceStrength}). ` +
        `${r.executionMode === 'recommendation' ? 'Recommendation only — no controller integration.' : ''}`,
    };
  }));

  // ----- routing -----
  app.get('/api/city/route', (req, res) => send(res, async () => {
    const from = parseLngLat(req.query.from);
    const to = parseLngLat(req.query.to);
    if (!from || !to) throw Object.assign(new Error('from and to required as lng,lat'), { statusCode: 400 });
    const plan = await brain.routing.plan(from, to, String(req.query.strategy || 'fastest'));
    brain.noteRouteDelay(plan);
    if (req.query.why === '1') plan.explanation = plan.reasoning.join(' ');
    return plan;
  }));
  app.get('/api/city/route/strategies', (req, res) => res.json({ strategies: STRATEGIES }));

  // ----- simulation -----
  app.post('/api/city/simulate', (req, res) => send(res, async () => {
    const b = req.body || {};
    const out = await brain.simProviders.run(b.engine || 'deterministic', b.scenario, { baselineOverride: b.baselineOverride });
    out.label = 'SIMULATION';
    if (brain.db) {
      brain.db.dbRun('INSERT INTO simulation_results (timestamp, scenario_type, requested_by, provenance, json) VALUES (?, ?, ?, ?, ?)',
        [new Date().toISOString(), b.scenario.type, userOf(req), out.provenance || 'derived', JSON.stringify({ engine: out.engine, scenario: out.scenario, delta: out.delta, summary: out.summary, notes: out.notes })]).catch(() => {});
    }
    return out;
  }));
  app.get('/api/city/simulate/engines', (req, res) => send(res, async () => ({ engines: brain.simProviders.engines() })));
  app.get('/api/city/simulate/history', (req, res) => send(res, async () => ({
    results: brain.db ? (await brain.db.dbQuery('SELECT id, timestamp, scenario_type, requested_by, provenance, json FROM simulation_results ORDER BY id DESC LIMIT ?', [Math.min(100, Number(req.query.limit) || 20)]))
      .map((r) => ({ ...r, json: undefined, ...JSON.parse(r.json) })) : [],
  })));
  app.get('/api/city/detections', (req, res) => send(res, () => ({
    detections: brain.perception.recent({ cameraId: req.query.cameraId, source: req.query.source, objectType: req.query.objectType, limit: Number(req.query.limit) || 100 }),
    volume: brain.perception.volume(),
  })));
  app.get('/api/city/simulate/scenarios', (req, res) => res.json({ scenarios: SCENARIOS }));

  // ----- emergency mobility -----
  app.get('/api/city/corridors', (req, res) => send(res, () => ({ corridors: brain.corridors.list() })));
  app.get('/api/city/corridors/:id', (req, res) => send(res, () => brain.corridors.get(req.params.id)));
  app.post('/api/city/corridors', requireRole(OPERATOR), (req, res) => send(res, async () => {
    const b = req.body || {};
    const c = await brain.corridors.create({ ...b, reportedBy: userOf(req) });
    brain.audit(userOf(req), 'corridor_create', c.corridorId);
    return c;
  }));
  ['approve', 'activate', 'complete', 'cancel'].forEach((op) => {
    app.post(`/api/city/corridors/:id/${op}`, requireRole(OPERATOR), (req, res) => send(res, () => {
      // with a real signal controller, activation actuates field signals → same admin rule as signal-plan apply
      if (op === 'activate' && brain.signals.info().integrated && (req.user || {}).role !== 'admin') {
        throw Object.assign(new Error('admin role required to activate a corridor while a signal controller is integrated'), { statusCode: 403 });
      }
      return brain.corridors[op](req.params.id, userOf(req), req.body && req.body.note);
    }));
  });
  // Human override: reject / modify (re-plan) / simulate (re-run) / escalate — all audited
  app.post('/api/city/corridors/:id/reject', requireRole(OPERATOR), (req, res) => send(res, () => brain.corridors.reject(req.params.id, userOf(req), (req.body || {}).reason)));
  app.post('/api/city/corridors/:id/modify', requireRole(OPERATOR), (req, res) => send(res, () => brain.corridors.modify(req.params.id, userOf(req), req.body || {})));
  app.post('/api/city/corridors/:id/simulate', requireRole(OPERATOR), (req, res) => send(res, () => brain.corridors.resimulate(req.params.id, userOf(req))));
  app.post('/api/city/corridors/:id/escalate', requireRole(OPERATOR), (req, res) => send(res, () => brain.corridors.escalate(req.params.id, userOf(req), (req.body || {}).note)));

  // ----- camera onboarding (Stage 13) -----
  const ADMIN = ['admin'];
  app.get('/api/city/cameras', (req, res) => send(res, () => {
    const role = (getSession(req) || {}).role;
    return { cameras: brain.registry.list({ role }), sourceTypes: ['REPLAY', 'LIVE_RTSP', 'IMAGE', 'VIDEO'] };
  }));
  app.get('/api/city/cameras/:id', (req, res) => send(res, () => {
    const c = brain.registry.get(req.params.id);
    if (!c) return null;
    const role = (getSession(req) || {}).role;
    const seg = brain.pipeline.get(c.id);
    return {
      camera: brain.registry.view(c, { role }),
      observation: seg || null,
      place: brain.world.places[c.id] || null,
      recentEvents: brain.events.list({}).filter((e) => brain.events.members(e.eventId).some((m) => m.entityId === c.id)).slice(0, 10),
      recentDetections: brain.perception.recent({ cameraId: c.id, limit: 20 }),
    };
  }));
  app.post('/api/city/cameras', requireRole(ADMIN), (req, res) => send(res, async () => {
    const b = req.body || {};
    const cam = await brain.registry.upsert({
      id: b.id, name: b.name, location: b.location, lat: b.lat, lng: b.lng, angle: b.angle,
      sourceType: b.sourceType, streamUrl: b.streamUrl || null, model: b.model, enabled: b.enabled !== false,
    }, userOf(req));
    brain.audit(userOf(req), 'camera_configure', cam.id + ':' + cam.sourceType);
    return { ok: true, camera: brain.registry.view(cam, { role: 'admin' }) };
  }));
  app.delete('/api/city/cameras/:id', requireRole(ADMIN), (req, res) => send(res, async () => {
    const r = await brain.registry.remove(req.params.id, userOf(req));
    if (r) brain.audit(userOf(req), 'camera_remove', req.params.id);
    return r;
  }));
  app.get('/api/city/cameras/:id/speed', (req, res) => send(res, () => {
    const c = brain.registry.get(req.params.id);
    if (!c) return null;
    return { cameraId: c.id, sourceType: c.sourceType, ...brain.pipeline.speedOf(c.id) };
  }));

  // ----- lane calibration (operator workflow) -----
  app.get('/api/city/cameras/:id/calibration', (req, res) => send(res, () => {
    if (!brain.registry.get(req.params.id)) return null;
    const c = brain.calibrations.get(req.params.id);
    return {
      cameraId: req.params.id,
      calibration: c ? brain.calibrations.view(c) : null,
      status: c ? 'CALIBRATED' : 'UNCALIBRATED',
      // where vehicles were actually detected (normalized bottom-centres) — a guide for drawing lanes
      vehiclePositions: brain.pipeline.recentPositions.get(req.params.id) || [],
      note: c ? null : 'Uncalibrated: default lane zones (image halves) are used and speed cannot be estimated.',
    };
  }));
  app.put('/api/city/cameras/:id/calibration', requireRole(ADMIN), (req, res) => send(res, async () => {
    const cam = brain.registry.get(req.params.id);
    if (!cam) return null;
    const c = await brain.calibrations.save(cam.id, req.body || {}, userOf(req));
    await brain.registry.upsert({ ...cam, calibrationId: `v${c.version}` }, cam.configuredBy === 'env' ? 'env' : userOf(req)).catch(() => {});
    brain.audit(userOf(req), 'calibration_save', `${cam.id}:v${c.version}`);
    return { ok: true, calibration: brain.calibrations.view(c) };
  }));
  app.delete('/api/city/cameras/:id/calibration', requireRole(ADMIN), (req, res) => send(res, async () => {
    await brain.calibrations.remove(req.params.id);
    brain.audit(userOf(req), 'calibration_remove', req.params.id);
    return { ok: true };
  }));

  // One-shot connection test: real read + inference, updates health; never marks LIVE without a frame.
  app.post('/api/city/cameras/:id/test', requireRole(ADMIN), (req, res) => send(res, async () => {
    const c = brain.registry.get(req.params.id);
    if (!c) return null;
    const t0 = Date.now();
    try {
      const src = await brain.observer._source(c);
      const out = await brain.observer._detect('cctv', src, c.model);
      brain.registry.noteSuccess(c.id, { latencyMs: Date.now() - t0 });
      brain.audit(userOf(req), 'camera_test', c.id + ':ok');
      return { ok: true, status: brain.registry.status(c.id), detections: (out.detections || []).length, latencyMs: Date.now() - t0, frameRef: src.frameRef };
    } catch (err) {
      const msg = (err.response && err.response.data && err.response.data.error) || err.message;
      brain.registry.noteFailure(c.id, msg);
      brain.audit(userOf(req), 'camera_test', c.id + ':failed');
      return { ok: false, status: brain.registry.status(c.id), error: msg, latencyMs: Date.now() - t0 };
    }
  }));

  // ----- per-camera annotated frame (the camera's own last observed frame, cached per frame) -----
  const frameCache = new Map();
  app.get('/api/city/cameras/:id/frame.jpg', async (req, res) => {
    const last = brain.lastFrame.get(req.params.id);
    if (!last) return res.status(404).json({ error: 'No live data available' });
    try {
      let buf = frameCache.get(last.frameRef);
      if (!buf) {
        const FormData = require('form-data');
        const fs = require('fs');
        const axios = require('axios');
        const q = new URLSearchParams({ type: 'cctv' });
        let r;
        if (last.rtspUrl) {
          q.set('rtsp_url', last.rtspUrl);
          r = await axios.get(`${brain.observer.pythonBase}/detect-image?${q}`, { responseType: 'arraybuffer', timeout: 25000 });
        } else {
          const form = new FormData();
          form.append('image', fs.createReadStream(last.framePath));
          r = await axios.post(`${brain.observer.pythonBase}/detect-image?${q}`, form, { headers: form.getHeaders(), responseType: 'arraybuffer', timeout: 25000 });
        }
        buf = Buffer.from(r.data);
        frameCache.set(last.frameRef, buf);
        if (frameCache.size > 12) frameCache.delete(frameCache.keys().next().value);
      }
      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Provenance', last.provenance);
      res.setHeader('X-Frame-Ref', last.frameRef);
      res.setHeader('X-Observed-At', last.timestamp);
      return res.send(buf);
    } catch (err) {
      return res.status(502).json({ error: 'AI detection failed: ' + err.message });
    }
  });

  // ----- observation history (dashboard trend): per-bucket mean per camera, then summed / averaged -----
  app.get('/api/city/history', (req, res) => send(res, async () => {
    const hours = Math.min(168, Math.max(1, Number(req.query.hours) || 24));
    const bucketMin = Math.min(240, Math.max(5, Number(req.query.bucket) || 60));
    if (!brain.db) return { available: false, message: 'No live data available', buckets: [] };
    const from = new Date(Date.now() - hours * 3600e3).toISOString();
    const rows = await brain.db.dbQuery(
      "SELECT CAST(strftime('%s', timestamp) AS INTEGER) / ? AS b, camera_id," + ' AVG(vehicle_count) AS v, AVG(score) AS s, AVG(speed_kmh) AS sp, COUNT(*) AS n, GROUP_CONCAT(DISTINCT provenance) AS p ' +
      'FROM city_observations WHERE timestamp >= ? GROUP BY b, camera_id ORDER BY b', [bucketMin * 60, from]);
    const byBucket = new Map();
    const prov = new Set();
    rows.forEach((r) => {
      const k = r.b;
      const e = byBucket.get(k) || { t: new Date(k * bucketMin * 60 * 1000).toISOString(), vehicles: 0, scoreSum: 0, speeds: [], cameras: 0, samples: 0 };
      e.vehicles += r.v || 0;
      e.scoreSum += r.s || 0;
      if (r.sp != null) e.speeds.push(r.sp);
      e.cameras += 1;
      e.samples += r.n;
      String(r.p || '').split(',').filter(Boolean).forEach((x) => prov.add(x));
      byBucket.set(k, e);
    });
    const buckets = [...byBucket.values()].map((e) => ({
      t: e.t,
      vehicles: Math.round(e.vehicles * 10) / 10,
      score: Math.round((e.scoreSum / e.cameras) * 100) / 100,
      speedKmh: e.speeds.length ? Math.round((e.speeds.reduce((a, x) => a + x, 0) / e.speeds.length) * 10) / 10 : null,
      cameras: e.cameras,
      samples: e.samples,
    }));
    return {
      available: buckets.length > 0, hours, bucketMin, buckets, provenance: [...prov],
      method: 'per bucket: mean vehicles in view per camera, summed over cameras; congestion score averaged; speed only where measured',
    };
  }));

  // ----- decision memory -----
  app.get('/api/city/memory', (req, res) => send(res, async () => {
    const q = req.query || {};
    const rows = await brain.memory.query({ lat: q.lat, lng: q.lng, radiusM: Math.min(5000, Number(q.radius) || 500), from: q.from, to: q.to, kind: q.kind, entityId: q.entityId, limit: q.limit });
    return { records: rows, summary: require('./decision_memory').DecisionMemory.summarize(rows) };
  }));
  app.get('/api/city/memory/chain/:id', (req, res) => send(res, async () => ({ chainId: req.params.id, records: await brain.memory.chain(req.params.id) })));

  // ----- signal controller / signal plans -----
  app.get('/api/city/signals', (req, res) => send(res, async () => ({
    controller: brain.signals.info(),
    intersections: brain.world.intersections().map((i) => ({ id: i.id, name: i.name, cameraId: i.cameraId, lat: i.lat, lng: i.lng })),
  })));
  app.get('/api/city/signals/:id', (req, res) => send(res, async () => brain.signals.state(req.params.id)));
  app.post('/api/city/signals/:id/plans', requireRole(OPERATOR), (req, res) => send(res, async () => ({ plan: brain.signals.propose(req.params.id, req.body || {}, userOf(req)) })));
  app.get('/api/city/signal-plans/:planId', (req, res) => send(res, async () => brain.signals.executionStatus(req.params.planId)));
  app.post('/api/city/signal-plans/:planId/approve', requireRole(OPERATOR), (req, res) => send(res, async () => ({ plan: brain.signals.approve(req.params.planId, userOf(req), (req.body || {}).note) })));
  app.post('/api/city/signal-plans/:planId/reject', requireRole(OPERATOR), (req, res) => send(res, async () => ({ plan: brain.signals.reject(req.params.planId, userOf(req), (req.body || {}).note) })));
  app.post('/api/city/signal-plans/:planId/apply', requireRole(['admin']), (req, res) => send(res, async () => ({ plan: await brain.signals.apply(req.params.planId, userOf(req)) })));

  // ----- weather -----
  app.get('/api/city/weather', (req, res) => send(res, async () => brain.weather.get()));

  // ----- public transport (GTFS / GTFS-RT) -----
  app.get('/api/city/transit', (req, res) => send(res, async () => brain.transit.status()));
  app.get('/api/city/transit/stops', (req, res) => send(res, async () => {
    const lat = Number(req.query.lat); const lng = Number(req.query.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw Object.assign(new Error('lat and lng required'), { statusCode: 400 });
    const stops = brain.transit.stopsNear(lat, lng, Math.min(2000, Number(req.query.radius) || 500));
    return stops == null ? { available: false, message: 'Public transport data unavailable' } : { available: true, stops };
  }));
  app.get('/api/city/transit/vehicles', (req, res) => send(res, async () => {
    const v = brain.transit.vehicles();
    const st = brain.transit.status();
    return v == null ? { available: false, message: 'Public transport data unavailable', reason: st.realtime.reason } : { available: true, vehicles: v, feedTimestamp: st.realtime.feedTimestamp, fetchedAt: st.realtime.fetchedAt, label: 'GTFS-RT' };
  }));
  app.get('/api/city/transit/affected', (req, res) => send(res, async () => brain.transitAffected()));

  // ----- satellite geospatial intelligence -----
  const bigJson = express.json({ limit: '20mb' });
  app.post('/api/city/satellite/analyze', requireRole(OPERATOR), bigJson, (req, res) => send(res, async () => {
    const b = req.body || {};
    const m = String(b.model || 'Statellite_best.pt').split(/[\\/]/).pop();
    if (!['Statellite_best.pt', 'Statellite_car_detection_best.pt', 'Statellite_last.pt'].includes(m)) throw Object.assign(new Error('unknown satellite model'), { statusCode: 400 });
    const b64 = String(b.imageBase64 || '').replace(/^data:image\/[a-z]+;base64,/, '');
    if (!b64 || b64.length > 20e6) throw Object.assign(new Error('imageBase64 required (≤ 15 MB)'), { statusCode: 400 });
    const FormData = require('form-data');
    const axios = require('axios');
    const form = new FormData();
    form.append('image', Buffer.from(b64, 'base64'), { filename: 'upload.jpg' });
    const headers = { ...form.getHeaders(), ...(process.env.AI_SERVICE_TOKEN ? { 'X-Service-Token': process.env.AI_SERVICE_TOKEN } : {}) };
    const det = (await axios.post(`${brain.observer.pythonBase}/detect-json?type=satellite&model=${encodeURIComponent(m)}`, form, { headers, timeout: 60000, maxBodyLength: Infinity })).data;
    const out = satellite.analyze({ detections: det.detections, imageSize: det.image_size, bounds: b.bounds, model: m, capturedAt: b.capturedAt || null });
    if (out.geolocated) {
      const roads = brain.world.roads_();
      out.hotspots.forEach((h) => {
        h.affectedRoads = roads.filter((r) => (r.geometry ? ptLine(h, r.geometry).distance : require('./geo').haversine(h, r)) <= h.radiusM + 50).map((r) => ({ id: r.id, name: r.displayName }));
      });
      out.camerasInBounds = brain.cameras.filter((c) => c.lat <= out.bounds.north && c.lat >= out.bounds.south && c.lng <= out.bounds.east && c.lng >= out.bounds.west).map((c) => c.id);
      if (out.fusable) {
        out.hotspots.forEach((h) => brain.events.ingest({
          type: 'satellite_density', source: 'satellite_ai', latitude: h.lat, longitude: h.lng, confidence: h.confidence, severity: h.densityPerKm2 >= 2000 ? 'high' : 'medium',
          provenance: 'satellite', objects: [{ class: 'car', count: h.vehicleCount }],
          evidence: [{ label: 'Satellite hotspot', value: `${h.vehicleCount} vehicles, ${h.densityPerKm2}/km² (captured ${out.capturedAt})` }],
          description: `Satellite vehicle hotspot (${h.vehicleCount} vehicles)`,
        }));
        out.fusion = 'hotspots ingested as satellite evidence (capture ≤ 30 min old)';
      } else {
        out.fusion = 'not fused with live events: capture time missing or older than 30 min (shown as hotspot layer only)';
      }
    }
    if (brain.db) {
      brain.db.dbRun('INSERT INTO satellite_analyses (timestamp, requested_by, geolocated, json) VALUES (?, ?, ?, ?)', [new Date().toISOString(), userOf(req), out.geolocated ? 1 : 0, JSON.stringify({ ...out, detections: out.detections.slice(0, 500) })]).catch(() => {});
    }
    brain.audit(userOf(req), 'satellite_analyze', `${m}:${out.geolocated ? 'geo' : 'no-geo'}:${out.vehicleCount}`);
    return out;
  }));
  app.get('/api/city/satellite/hotspots', (req, res) => send(res, async () => {
    if (!brain.db) return { analyses: [] };
    const rows = await brain.db.dbQuery('SELECT id, timestamp, json FROM satellite_analyses WHERE geolocated = 1 ORDER BY id DESC LIMIT ?', [Math.min(50, Number(req.query.limit) || 10)]);
    return { analyses: rows.map((r) => { const j = JSON.parse(r.json); return { id: r.id, analyzedAt: r.timestamp, capturedAt: j.capturedAt, model: j.model, bounds: j.bounds, vehicleCount: j.vehicleCount, density: j.density, hotspots: j.hotspots, label: 'SATELLITE (capture time ' + (j.capturedAt || 'unknown') + ')' }; }) };
  }));

  // ----- global search / command -----
  app.get('/api/city/search', (req, res) => send(res, () => {
    const raw = String(req.query.q || '').trim();
    if (!raw || raw.length > 120) throw Object.assign(new Error('q required (max 120 chars)'), { statusCode: 400 });
    const q = raw.toLowerCase();
    const results = [];
    const twin = (type, id) => '/traffic-digital-twin.html?focus=' + encodeURIComponent(type + ':' + id);
    const num = (q.match(/(?:camera|cam)[^0-9]*([0-9]+)/) || [])[1];
    brain.cameras.forEach((c, idx) => {
      const place = brain.world.places[c.id];
      const hay = [c.id, c.name, place && place.label].filter(Boolean).join(' ').toLowerCase();
      if ((num && (c.id === 'cam' + num || String(idx + 1) === num)) || hay.includes(q)) {
        results.push({ type: 'camera', id: c.id, label: c.name, sublabel: place ? place.label : null, lat: c.lat, lng: c.lng, url: twin('camera', c.id) });
      }
    });
    if (num && !results.some((r) => r.type === 'camera')) {
      results.push({ type: 'message', label: 'Camera ' + num + ' is not in this deployment (' + brain.cameras.length + ' cameras configured)' });
    }
    const levelWords = ['free', 'light', 'moderate', 'heavy', 'severe'].filter((l) => q.includes(l));
    brain.world.roads_().forEach((r) => {
      const lvl = r.state && !r.state.stale ? r.state.congestionLevel : null;
      const byName = r.name && r.name.toLowerCase().includes(q);
      const byLevel = (levelWords.length && lvl && levelWords.includes(lvl)) || (q.includes('congestion') && !levelWords.length && ['heavy', 'severe'].includes(lvl));
      if (byName || byLevel) results.push({ type: 'road', id: r.id, label: r.displayName, sublabel: lvl ? lvl + ' (' + r.state.provenance + ')' : 'No live data available', lat: r.lat, lng: r.lng, url: twin('road', r.cameraIds[0]) });
    });
    const hosp = (brain.world.hospitals && brain.world.hospitals.data) || [];
    if (q.includes('hospital')) {
      const lat = Number(req.query.lat);
      const lng = Number(req.query.lng);
      const center = Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng }
        : { lat: brain.cameras.reduce((s, c) => s + c.lat, 0) / brain.cameras.length, lng: brain.cameras.reduce((s, c) => s + c.lng, 0) / brain.cameras.length };
      osm.nearestHospitals(center, hosp, 5).forEach((h) => results.push({ type: 'hospital', id: h.id, label: h.name, sublabel: (h.straightLineM / 1000).toFixed(1) + ' km', lat: h.lat, lng: h.lng, url: twin('hospital', h.id) }));
    } else {
      hosp.filter((h) => h.name && h.name.toLowerCase().includes(q)).slice(0, 5)
        .forEach((h) => results.push({ type: 'hospital', id: h.id, label: h.name, lat: h.lat, lng: h.lng, url: twin('hospital', h.id) }));
    }
    const evQuery = q.includes('incident') ? 'incident' : q;
    (q.includes('incident') ? brain.events.list({}).filter((e) => e.status !== 'resolved' && ['incident', 'hazard'].includes(e.family)) : brain.events.search(evQuery))
      .slice(0, 8).forEach((e) => results.push({ type: 'event', id: e.eventId, label: e.eventId + ' · ' + e.type, sublabel: e.lifecycle + ' · ' + e.severity, lat: e.latitude, lng: e.longitude, url: twin('event', e.eventId) }));
    brain.world.listVehicles().filter((v) => v.id.toLowerCase().includes(q) || (q.includes('ambulance') && v.type === 'ambulance'))
      .forEach((v) => results.push({ type: 'vehicle', id: v.id, label: v.type + ' ' + v.id, sublabel: v.stale ? 'stale GPS' : 'GPS ' + v.ageSec + 's ago', lat: v.lat, lng: v.lng, url: twin('vehicle', v.id) }));
    brain.corridors.list().filter((c) => c.corridorId.toLowerCase().includes(q) || c.vehicleId.toLowerCase().includes(q) || q.includes('corridor'))
      .slice(0, 5).forEach((c) => results.push({ type: 'corridor', id: c.corridorId, label: 'Corridor ' + c.vehicleId + ' → ' + (c.destination ? c.destination.name : '…'), sublabel: c.state, url: twin('corridor', c.corridorId) }));
    if (q.includes('simulat') || q.includes('what if')) results.push({ type: 'action', id: 'simulation', label: 'Open what-if simulation', url: '/traffic-digital-twin.html?mode=SIMULATION' });
    if (q.includes('predict') || q.includes('forecast')) results.push({ type: 'action', id: 'prediction', label: 'Show predicted traffic', url: '/traffic-digital-twin.html?mode=PREDICTED' });
    return { query: raw, results: results.slice(0, 30), message: results.length ? undefined : 'No matching entity' };
  }));

  // ----- knowledge (RAG) -----
  app.post('/api/city/knowledge/ask', (req, res) => send(res, () => {
    const q = String((req.body || {}).question || '').trim();
    if (!q || q.length > 500) throw Object.assign(new Error('question required (max 500 chars)'), { statusCode: 400 });
    return { question: q, ...brain.knowledge.ask(q) };
  }));
  app.get('/api/city/knowledge/sources', (req, res) => send(res, () => ({ sources: brain.knowledge.sources() })));
  app.post('/api/city/knowledge/reload', requireRole(['admin']), (req, res) => send(res, () => ({ chunks: brain.knowledge.load() })));

  // ----- voice -----
  app.post('/api/city/voice', (req, res) => send(res, async () => {
    const out = await handleVoice(brain, { ...(req.body || {}), requester: (getSession(req) || {}).username || req.ip });
    return out || { intent: null, executed: false, response: null, fallback: '/api/ai/voice' };
  }));

  // ----- status -----
  app.get('/api/city/status', (req, res) => send(res, () => {
    const cache = osm.getCache();
    return {
      observer: { ...brain.observer.stats, intervalMs: brain.observer.intervalMs, enabled: !!brain.observer.timer, replayFrames: (brain.observer.files || []).length },
      dataState: brain.world.dataState(brain.pipeline.all().filter((s) => !s.stale).length, brain.cameras.length),
      osm: {
        roads: cache.roads ? { fetchedAt: cache.roads.fetchedAt ? new Date(cache.roads.fetchedAt).toISOString() : null, cameras: Object.keys(cache.roads.data || {}).length, source: cache.roads.source } : null,
        hospitals: cache.hospitals ? { fetchedAt: cache.hospitals.fetchedAt ? new Date(cache.hospitals.fetchedAt).toISOString() : null, count: (cache.hospitals.data || []).length, source: cache.hospitals.source, error: cache.hospitals.error } : null,
      },
      predictionModels: brain.predictions.models.map((m) => m.name),
      events: { active: brain.events.list({}).filter((e) => e.status !== 'resolved').length },
      corridors: brain.corridors.list().length,
      controllerIntegration: !!brain.corridors.controller,
    };
  }));
}

module.exports = { registerCityRoutes, templateWhy };
