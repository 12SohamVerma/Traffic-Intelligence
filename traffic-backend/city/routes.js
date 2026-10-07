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
  app.get('/api/city/events', (req, res) => send(res, () => ({
    events: brain.events.list({ status: req.query.status, family: req.query.family, includeAtomic: req.query.includeAtomic === '1' }),
  })));
  app.get('/api/city/events/:id', (req, res) => send(res, () => brain.world.incidentRelationships(req.params.id)));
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
    const horizons = req.query.horizons ? String(req.query.horizons).split(',').map(Number).filter((h) => h > 0 && h <= 120) : undefined;
    return brain.predictions.predict(`seg-${camId(req.params.id)}`, horizons);
  }));
  app.get('/api/city/predict', (req, res) => send(res, async () => {
    const out = [];
    for (const c of brain.cameras) out.push(await brain.predictions.predict(`seg-${c.id}`));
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
      recommendedActions: c.state === 'SIMULATED' && c.safety && c.safety.approvable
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
    if (req.query.why === '1') plan.explanation = plan.reasoning.join(' ');
    return plan;
  }));
  app.get('/api/city/route/strategies', (req, res) => res.json({ strategies: STRATEGIES }));

  // ----- simulation -----
  app.post('/api/city/simulate', (req, res) => send(res, () => {
    const b = req.body || {};
    return brain.simulation.run(b.scenario, { baselineOverride: b.baselineOverride });
  }));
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
    app.post(`/api/city/corridors/:id/${op}`, requireRole(OPERATOR), (req, res) => send(res, () => brain.corridors[op](req.params.id, userOf(req), req.body && req.body.note)));
  });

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

  // ----- voice -----
  app.post('/api/city/voice', (req, res) => send(res, async () => {
    const out = await handleVoice(brain, req.body || {});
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
