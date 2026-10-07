/**
 * End-to-end regression against a running stack (local or docker/nginx).
 *   BASE_URL=http://127.0.0.1:8080 node tests/integration.test.js
 * Requires the Flask AI service with model weights, the replay dataset, and internet access for
 * OSRM/OSM. Not run in CI (no models there) — CI runs the unit suite instead.
 */
const BASE = process.env.BASE_URL || 'http://127.0.0.1:3000';
let pass = 0;
let fail = 0;
const failures = [];

function jar() {
  const cookies = {};
  return {
    header() { return Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; '); },
    store(res) {
      const set = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
      set.forEach((c) => { const [kv] = c.split(';'); const i = kv.indexOf('='); cookies[kv.slice(0, i)] = kv.slice(i + 1); });
    },
  };
}
const op = jar();
const viewer = jar();
const admin = jar();

async function call(method, path, { body, as, raw } = {}) {
  const headers = {};
  if (as) headers.cookie = as.header();
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(BASE + path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined, redirect: 'manual', signal: AbortSignal.timeout(90000) });
  if (as) as.store(res);
  let data = null;
  const ct = res.headers.get('content-type') || '';
  if (!raw && ct.includes('json')) data = await res.json();
  else if (!raw) data = await res.text();
  return { status: res.status, data, headers: res.headers };
}

async function check(name, fn) {
  try {
    const out = await fn();
    if (out === false) throw new Error('assertion false');
    pass += 1;
    console.log('PASS', name);
  } catch (err) {
    fail += 1;
    failures.push(name);
    console.log('FAIL', name, '—', err.message);
  }
}
const eq = (a, b, msg) => { if (a !== b) throw new Error(`${msg || 'expected'} ${b}, got ${a}`); };
const ok = (c, msg) => { if (!c) throw new Error(msg || 'condition false'); };

(async () => {
  // ---------- auth / RBAC ----------
  await check('unauthenticated /api/me is 401', async () => eq((await call('GET', '/api/me')).status, 401));
  await check('bad password is 401', async () => eq((await call('POST', '/api/login', { body: { username: 'admin', password: 'nope' } })).status, 401));
  await check('login viewer', async () => eq((await call('POST', '/api/login', { body: { username: 'viewer', password: 'viewer123' }, as: viewer })).status, 200));
  await check('login operator', async () => eq((await call('POST', '/api/login', { body: { username: 'operator', password: 'operator123' }, as: op })).status, 200));
  await check('login admin redirects to City Command', async () => {
    const r = await call('POST', '/api/login', { body: { username: 'admin', password: 'admin123' }, as: admin });
    eq(r.status, 200); eq(r.data.redirect, '/city-command.html');
  });
  await check('viewer cannot change config (403)', async () => eq((await call('POST', '/api/config', { body: { key: 'k', value: 1 }, as: viewer })).status, 403));
  await check('admin config persists in SQLite', async () => {
    eq((await call('POST', '/api/config', { body: { key: 'itest', value: 'ok' }, as: admin })).status, 200);
    ok((await call('GET', '/api/config', { as: admin })).data.config.some((c) => c.key === 'itest'));
  });

  // ---------- security ----------
  await check('SQLite file not downloadable', async () => eq((await call('GET', '/traffic-backend/traffic.db', { raw: true })).status, 404));
  await check('backend source not downloadable', async () => eq((await call('GET', '/traffic-backend/server.js', { raw: true })).status, 404));
  await check('encoded traversal blocked', async () => eq((await call('GET', '/traffic-backend%2Fdatabase.js', { raw: true })).status, 404));
  await check('model path traversal falls back to default model', async () => eq((await call('GET', '/detect-image?type=satellite&model=..%2F..%2Fai_api.py', { raw: true, as: viewer })).status, 200));
  await check('rate-limit headers on /api/city', async () => ok((await call('GET', '/api/city/status')).headers.get('ratelimit-limit')));
  await check('security headers present', async () => ok((await call('GET', '/login.html', { raw: true })).headers.get('x-content-type-options') === 'nosniff'));
  await check('malformed route input → 400', async () => eq((await call('GET', '/api/city/route?from=abc&to=1,2')).status, 400));
  await check('malformed scenario → 400', async () => eq((await call('POST', '/api/city/simulate', { body: { scenario: { type: 'meteor' } } })).status, 400));
  await check('oversized search query → 400', async () => eq((await call('GET', '/api/city/search?q=' + 'x'.repeat(200))).status, 400));

  // ---------- health / monitoring ----------
  for (const p of ['/api/health', '/api/monitoring/health', '/api/monitoring/summary', '/api/monitoring/bridge', '/api/monitoring/agents']) {
    await check('GET ' + p, async () => eq((await call('GET', p)).status, 200));
  }
  await check('metrics: measured components with health states', async () => {
    const m = (await call('GET', '/api/monitoring/metrics')).data;
    ['node', 'python', 'yolo', 'database', 'socketio', 'routing'].forEach((k) => ok(['HEALTHY', 'DEGRADED', 'OFFLINE', 'UNKNOWN'].includes(m.components[k].state), k));
    ok(m.components.node.rssMb > 0);
  });

  // ---------- legacy AI / routing / CCTV ----------
  for (const p of ['/api/cameras', '/api/ai/combined', '/api/ai/multi-agent', '/api/ai/decisions', '/api/ai/reasoning', '/api/ai/rl-signal', '/api/data-freshness', '/api/road-closures', '/api/ai/lanes', '/api/ai/priority', '/api/ai/congestion']) {
    await check('GET ' + p, async () => eq((await call('GET', p)).status, 200));
  }
  await check('GPS location post/get', async () => {
    eq((await call('POST', '/api/location', { body: { lat: 28.6139, lng: 77.209 }, as: op })).status, 200);
    eq((await call('GET', '/api/location')).status, 200);
  });
  await check('legacy voice', async () => eq((await call('POST', '/api/ai/voice', { body: { text: 'traffic status' } })).status, 200));
  await check('OSRM single route', async () => ok((await call('GET', '/api/route/driving?from=77.2090,28.6139&to=77.2295,28.6129')).data.distance_km));
  await check('OSRM multi-stop route', async () => eq((await call('POST', '/api/route/multi', { body: { waypoints: [{ lat: 28.6139, lng: 77.209 }, { lat: 28.6129, lng: 77.2295 }, { lat: 28.6315, lng: 77.2167 }] } })).status, 200));
  for (const t of ['cctv', 'lane', 'satellite']) {
    await check('YOLO ' + t, async () => eq((await call('GET', '/detect-image?type=' + t, { raw: true, as: viewer })).status, 200));
  }
  await check('YOLO alternate satellite model', async () => eq((await call('GET', '/detect-image?type=satellite&model=Statellite_last.pt', { raw: true, as: viewer })).status, 200));
  await check('Socket.IO handshake', async () => ok(String((await call('GET', '/socket.io/?EIO=4&transport=polling')).data).includes('sid')));
  for (const p of ['/login.html', '/city-command.html', '/traffic-dashboard.html', '/traffic-management.html', '/traffic-digital-twin.html', '/ai-command-center.html', '/ai-operations-center.html', '/satellite-prediction.html', '/index.html', '/logs-dashboard.html']) {
    await check('page ' + p, async () => eq((await call('GET', p, { raw: true })).status, 200));
  }

  // ---------- no fake live data ----------
  await check('no hard-coded ambulance/fictional segments/closures', async () => {
    const c = JSON.stringify((await call('GET', '/api/ai/combined')).data);
    ok(!c.includes('"PV1"') && !c.includes('Ring Road N') && !c.includes('Highway E'));
    ok(!JSON.stringify((await call('GET', '/api/road-closures')).data).includes('rc1'));
  });
  await check('replay data never labelled live', async () => {
    const s = (await call('GET', '/api/city/state')).data;
    ok(s.dataState.label === 'REPLAY' || s.dataState.label === 'LIVE' || s.dataState.label === 'No live data available');
    if (!s.dataState.live) ok(!s.cameras.some((x) => x.feed.provenance === 'live'));
  });
  await check('camera frame page has no synthetic overlay', async () => ok(!String((await call('GET', '/api/camera/cam1/frame')).data).includes('randomDetections')));

  // ---------- city brain ----------
  await check('city state: world model', async () => {
    const s = (await call('GET', '/api/city/state')).data;
    ok(s.roads.length && s.intersections.length && Array.isArray(s.hospitals));
    eq(s.infrastructure.signalControllers.length, 0, 'signal controllers');
  });
  await check('congestion pipeline with source chain', async () => {
    const d = (await call('GET', '/api/city/congestion')).data;
    ok(d.segments.length, 'no observations yet'); ok(d.segments[0].sourceChain.some((x) => x.stage === 'pcu'));
    ok(['free', 'light', 'moderate', 'heavy', 'severe'].includes(d.segments[0].congestionLevel));
  });
  await check('perception: normalized detections', async () => {
    const d = (await call('GET', '/api/city/detections?limit=5')).data;
    ok(d.detections.length); const r = d.detections[0];
    ['detectionId', 'source', 'model', 'timestamp', 'confidence', 'objectType', 'objectCount'].forEach((k) => ok(k in r, k));
  });
  await check('prediction contract', async () => {
    const p = (await call('GET', '/api/city/predict/cam1')).data;
    ok('available' in p && Array.isArray(p.horizons));
    p.horizons.filter((h) => h.available).forEach((h) => ok('probability' in h && 'predictedLevel' in h && 'factors' in h));
  });
  await check('viewer cannot report event', async () => eq((await call('POST', '/api/city/events', { body: { type: 'incident', lat: 28.627, lng: 77.215 }, as: viewer })).status, 403));
  let eventId = null;
  await check('operator reports accident → EVT id', async () => {
    const r = await call('POST', '/api/city/events', { body: { type: 'accident', lat: 28.6271, lng: 77.2152, severity: 'high', description: 'itest accident' }, as: op });
    eq(r.status, 200); eventId = r.data.event.eventId; ok(/^EVT-/.test(eventId) || /^cevt-/.test(eventId));
  });
  await check('GPS speed drop fuses into a correlated event', async () => {
    eq((await call('POST', '/api/city/vehicles/probe-it/position', { body: { type: 'car', lat: 28.6265, lng: 77.2146, speedKmh: 5, accuracy: 10 }, as: op })).status, 200);
    ok((await call('GET', '/api/city/events')).data.events.some((e) => (e.sources || []).includes('gps')));
  });
  await check('events carry priority and timeline', async () => {
    const e = (await call('GET', '/api/city/events?q=itest')).data.events[0];
    ok(e && e.priority && ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'].includes(e.priority.label) && Array.isArray(e.timeline));
  });
  await check('incident lifecycle INVESTIGATING → RESOLVED', async () => {
    eq((await call('POST', `/api/city/events/${eventId}/lifecycle`, { body: { state: 'INVESTIGATING', note: 'unit sent' }, as: op })).status, 200);
    eq((await call('POST', `/api/city/events/${eventId}/lifecycle`, { body: { state: 'BOGUS' }, as: op })).status, 400);
    const r = await call('POST', `/api/city/events/${eventId}/lifecycle`, { body: { state: 'RESOLVED' }, as: op });
    eq(r.data.event.lifecycle, 'RESOLVED');
  });
  await check('WHY road (structured + explanation)', async () => {
    const w = (await call('GET', '/api/city/why/road/cam2')).data;
    ok('primaryCause' in w && 'evidence' in w && 'recommendedActions' in w && w.explanation);
  });
  await check('WHY decision', async () => eq((await call('GET', '/api/city/why/decision')).status, 200));
  await check('route strategies with reasoning', async () => {
    for (const s of ['fastest', 'low-congestion', 'alternate']) {
      const r = (await call('GET', `/api/city/route?from=77.1960,28.6080&to=77.2290,28.6330&strategy=${s}`)).data;
      ok(r.selected && r.reasoning.length, s);
    }
  });
  await check('simulation: close road, labelled SIMULATION, persisted', async () => {
    const r = (await call('POST', '/api/city/simulate', { body: { scenario: { type: 'close_road', params: { cameraId: 'cam2' } } } })).data;
    eq(r.label, 'SIMULATION'); ok(r.baseline.summary && r.result.summary);
    ok((await call('GET', '/api/city/simulate/history')).data.results.length);
  });
  await check('simulation: deterministic', async () => {
    const a = (await call('POST', '/api/city/simulate', { body: { scenario: { type: 'surge', params: { percent: 20 } } } })).data;
    const b = (await call('POST', '/api/city/simulate', { body: { scenario: { type: 'surge', params: { percent: 20 } } } })).data;
    ok(JSON.stringify(a.delta) === JSON.stringify(b.delta) || a.baseline.summary.openRoads !== b.baseline.summary.openRoads);
  });
  await check('viewer cannot create corridor', async () => eq((await call('POST', '/api/city/corridors', { body: { lat: 28.615, lng: 77.2 }, as: viewer })).status, 403));
  let cid = null;
  await check('corridor lifecycle → PENDING_APPROVAL, summary, per-intersection plan', async () => {
    const r = await call('POST', '/api/city/corridors', { body: { vehicleId: 'AMB-IT', lat: 28.6239, lng: 77.203, destination: { lat: 28.6269, lng: 77.22, name: 'itest destination' } }, as: op });
    eq(r.status, 200); cid = r.data.corridorId; eq(r.data.state, 'PENDING_APPROVAL'); eq(r.data.mode, 'RECOMMENDATION');
    ok(r.data.summary && 'confidence' in r.data.summary);
    (r.data.intersections || []).forEach((i) => ok(i.readiness && i.risk && i.recommendedStrategy));
  });
  await check('corridor guards: activate before approve → 409', async () => eq((await call('POST', `/api/city/corridors/${cid}/activate`, { as: op })).status, 409));
  await check('corridor re-simulate + escalate', async () => {
    eq((await call('POST', `/api/city/corridors/${cid}/simulate`, { as: op })).status, 200);
    eq((await call('POST', `/api/city/corridors/${cid}/escalate`, { body: { note: 'itest' }, as: op })).status, 200);
  });
  await check('corridor approve → activate never claims a signal change', async () => {
    eq((await call('POST', `/api/city/corridors/${cid}/approve`, { as: op })).status, 200);
    const r = await call('POST', `/api/city/corridors/${cid}/activate`, { as: op });
    eq(r.data.state, 'ACTIVE'); eq(r.data.signalsChanged, false);
    ok(r.data.eta && r.data.eta.plannedEtaSec != null && r.data.eta.actualEtaSec === null, 'planned ETA recorded, no actual yet');
    (r.data.signalPlans || []).forEach((p) => eq(p.status, 'SIMULATED', 'no controller → per-intersection plans SIMULATED'));
    (r.data.intersections || []).forEach((i) => ok(i.plan.signalPlanId || i.plan.status === 'FAILED'));
  });
  await check('WHY corridor', async () => ok((await call('GET', `/api/city/why/corridor/${cid}`)).data.explanation.includes('RECOMMENDATION')));
  await check('corridor complete', async () => eq((await call('POST', `/api/city/corridors/${cid}/complete`, { as: op })).data.state, 'COMPLETED'));
  await check('second corridor can be rejected', async () => {
    const r = await call('POST', '/api/city/corridors', { body: { vehicleId: 'AMB-IT2', lat: 28.6239, lng: 77.203, destination: { lat: 28.6269, lng: 77.22 } }, as: op });
    eq((await call('POST', `/api/city/corridors/${r.data.corridorId}/reject`, { body: { reason: 'itest' }, as: op })).data.state, 'REJECTED');
  });
  await check('global search: camera / not-in-deployment / hospital', async () => {
    ok((await call('GET', '/api/city/search?q=camera%201')).data.results.some((x) => x.type === 'camera'));
    ok((await call('GET', '/api/city/search?q=camera%2042')).data.results.some((x) => x.type === 'message'));
    ok((await call('GET', '/api/city/search?q=nearest%20hospital')).data.results.some((x) => x.type === 'hospital'));
  });
  await check('knowledge RAG cites sources', async () => {
    const r = (await call('POST', '/api/city/knowledge/ask', { body: { question: 'Can the corridor change traffic signals?' } })).data;
    ok(r.sources.length && r.sources[0].file);
  });
  await check('voice: why here / unsafe refused / camera 42 / policy', async () => {
    const v = async (text) => (await call('POST', '/api/city/voice', { body: { text, lat: 28.6268, lng: 77.2149 } })).data;
    eq((await v('Why is traffic bad here?')).intent, 'why_here');
    const u = await v('Turn the signal green'); eq(u.intent, 'unsafe_control'); eq(u.executed, false);
    ok(/not in this deployment/.test((await v('Show camera 42')).response));
    eq((await v('What is the procedure for a green corridor?')).intent, 'policy');
  });
  await check('domain API aliases', async () => {
    eq((await call('GET', '/api/traffic/state')).status, 200);
    eq((await call('GET', '/api/incidents')).status, 200);
    eq((await call('GET', '/api/digital-twin/state')).status, 200);
    eq((await call('GET', '/api/agents')).status, 200);
  });
  await check('camera annotated frame', async () => eq((await call('GET', '/api/city/cameras/cam1/frame.jpg', { raw: true })).status, 200));

  // ---------- Stage 13: camera onboarding, calibration, speed ----------
  await check('camera registry: statuses, no stream URLs for viewers', async () => {
    const d = (await call('GET', '/api/city/cameras', { as: viewer })).data;
    ok(d.cameras.length >= 1);
    d.cameras.forEach((c) => { ok(['LIVE', 'REPLAY', 'OFFLINE', 'UNKNOWN'].includes(c.status), c.status); eq(c.streamUrl, undefined, 'viewer stream url'); });
  });
  await check('viewer cannot configure cameras', async () => eq((await call('POST', '/api/city/cameras', { body: { id: 'itest-x', lat: 28.6, lng: 77.2, sourceType: 'REPLAY' }, as: viewer })).status, 403));
  await check('RTSP unavailable → OFFLINE, credentials masked', async () => {
    const r = await call('POST', '/api/city/cameras', { body: { id: 'itest-rtsp', name: 'itest', lat: 28.61, lng: 77.2, sourceType: 'LIVE_RTSP', streamUrl: 'rtsp://u:p@127.0.0.1:9/none' }, as: admin });
    eq(r.status, 200); ok(!JSON.stringify(r.data).includes('u:p@'));
    const t = (await call('POST', '/api/city/cameras/itest-rtsp/test', { as: admin })).data;
    eq(t.ok, false); eq(t.status, 'OFFLINE');
    eq((await call('DELETE', '/api/city/cameras/itest-rtsp', { as: admin })).status, 200);
  });
  await check('invalid camera config rejected (path traversal / scheme)', async () => {
    eq((await call('POST', '/api/city/cameras', { body: { id: 'itest-v', lat: 28.6, lng: 77.2, sourceType: 'VIDEO', streamUrl: '../../etc/passwd' }, as: admin })).status, 400);
    eq((await call('POST', '/api/city/cameras', { body: { id: 'itest-v', lat: 28.6, lng: 77.2, sourceType: 'LIVE_RTSP', streamUrl: 'file:///etc/passwd' }, as: admin })).status, 400);
  });
  await check('lane calibration save/version/validate + speed UNKNOWN on replay', async () => {
    eq((await call('POST', '/api/city/cameras', { body: { id: 'itest-cal', name: 'itest cal', lat: 28.62, lng: 77.21, sourceType: 'REPLAY' }, as: admin })).status, 200);
    eq((await call('PUT', '/api/city/cameras/itest-cal/calibration', { body: { lanes: [{ laneId: 'X', direction: 'N', polygon: [[0, 0], [0, 0], [0, 0]] }] }, as: admin })).status, 400);
    const c = (await call('PUT', '/api/city/cameras/itest-cal/calibration', { body: {
      lanes: [{ laneId: 'NB1', direction: 'N', polygon: [[0, 0.3], [0.5, 0.3], [0.5, 1], [0, 1]] }],
      groundPlane: { imagePoints: [[0, 1], [1, 1], [1, 0.3], [0, 0.3]], worldPoints: [[0, 0], [10, 0], [10, 50], [0, 50]] } }, as: admin })).data;
    eq(c.calibration.version, 1); eq(c.calibration.metric, true);
    eq((await call('PUT', '/api/city/cameras/itest-cal/calibration', { body: { lanes: [{ laneId: 'L1', direction: 'N', polygon: [[0, 0], [1, 0], [1, 1]] }] }, as: viewer })).status, 403);
    const sp = (await call('GET', '/api/city/cameras/cam1/speed')).data;
    ok(sp.estimatedSpeedKmh === null || sp.status === 'ESTIMATED');
    if (sp.sourceType === 'REPLAY') eq(sp.estimatedSpeedKmh, null, 'replay speed must be unknown');
    eq((await call('DELETE', '/api/city/cameras/itest-cal/calibration', { as: admin })).status, 200);
    eq((await call('DELETE', '/api/city/cameras/itest-cal', { as: admin })).status, 200);
  });
  await check('sensor fusion: evidence graph with independent branches', async () => {
    const r = await call('POST', '/api/city/events', { body: { type: 'accident', lat: 28.6268, lng: 77.2150, severity: 'medium', description: 'itest fusion' }, as: op });
    await call('POST', '/api/city/vehicles/probe-fusion/position', { body: { type: 'car', lat: 28.6266, lng: 77.2148, speedKmh: 4, accuracy: 10 }, as: op });
    const g = (await call('GET', `/api/city/events/${r.data.event.eventId}/evidence-graph`)).data;
    ok(g.branches && Array.isArray(g.branches.operator) && g.branches.operator.length >= 1);
    ok(Array.isArray(g.fusion.independentBranches) && 'historicalRecurrence' in g.fusion);
  });
  await check('forecast models: evaluation only from validation data', async () => {
    const s = (await call('GET', '/api/city/forecast/models')).data;
    Object.values(s.horizons || {}).forEach((h) => {
      if (h.evaluation) ok(h.evaluation.persistence.samples >= 10, 'validation samples');
      else ok(h.reason, 'reason when no evaluation');
    });
    const p = (await call('GET', '/api/city/predict/cam1')).data;
    p.horizons.forEach((h) => ok(h.available ? ('modelVersion' in h && 'forecastTimestamp' in h) : (h.reason || h.servedReason)));
  });
  await check('segment exposes speed object (UNKNOWN with reason when not measurable)', async () => {
    const s = (await call('GET', '/api/city/congestion/cam1')).data;
    ok(s.speed && 'estimatedSpeed' in s.speed && s.speed.status);
    if (s.speed.status === 'UNKNOWN') ok(s.speed.reason);
  });

  await check('weather: provider + observation time, or explicit unavailable', async () => {
    const w = (await call('GET', '/api/city/weather')).data;
    ok(w.provider);
    if (w.available) ok(w.observedAt && w.fetchedAt && typeof w.temperatureC === 'number' && w.impact && w.label);
    else eq(w.message, 'Weather data unavailable');
    const st = (await call('GET', '/api/city/state')).data;
    ok(st.weather && 'available' in st.weather, 'state carries weather');
  });
  await check('weather what-if scenario applies capacity factor', async () => {
    const r = await call('POST', '/api/city/simulate', { body: { scenario: { type: 'weather', params: { capacityFactor: 0.85 } } }, as: op });
    if (r.status === 409) return; // no observed roads yet
    eq(r.status, 200);
    ok(r.data.result.summary.meanVC >= r.data.baseline.summary.meanVC);
  });

  await check('public transport: explicit unavailable state or real feed', async () => {
    const t = (await call('GET', '/api/city/transit')).data;
    ok('available' in t && t.static && t.realtime);
    if (!t.available) eq(t.message, 'Public transport data unavailable');
    const v = (await call('GET', '/api/city/transit/vehicles')).data;
    if (!v.available) eq(v.message, 'Public transport data unavailable');
    eq((await call('GET', '/api/city/transit/stops')).status, 400);
    const a = (await call('GET', '/api/city/transit/affected')).data;
    ok('available' in a && typeof a.congestedRoads === 'number');
  });

  await check('simulation engines: deterministic available, SUMO reported honestly', async () => {
    const e = (await call('GET', '/api/city/simulate/engines')).data.engines;
    ok(e.find((x) => x.name === 'deterministic-bpr').available);
    const sumo = e.find((x) => x.name === 'sumo');
    ok(sumo && (sumo.available ? sumo.binary : sumo.message === 'SUMO not installed'));
    const r = await call('POST', '/api/city/simulate', { body: { engine: 'sumo', scenario: { type: 'close_road', params: { cameraId: 'cam1' } } }, as: op });
    ok([400, 409].includes(r.status), 'unsupported scenario or not installed');
  });

  await check('signal plans: role-gated lifecycle, simulation controller → SIMULATED (never EXECUTED)', async () => {
    const info = (await call('GET', '/api/city/signals')).data;
    ok(info.controller && info.intersections.length);
    const id = info.intersections[0].id;
    const body = { cycleSec: 90, phases: [{ name: 'Main', greenSec: 45 }, { name: 'Side', greenSec: 35 }], reason: 'itest' };
    eq((await call('POST', '/api/city/signals/' + id + '/plans', { body, as: viewer })).status, 403, 'viewer');
    eq((await call('POST', '/api/city/signals/' + id + '/plans', { body: { ...body, cycleSec: 20 }, as: op })).status, 400, 'unsafe');
    const p = (await call('POST', '/api/city/signals/' + id + '/plans', { body, as: op })).data.plan;
    eq(p.status, 'RECOMMENDED');
    eq((await call('POST', '/api/city/signal-plans/' + p.planId + '/apply', { as: op })).status, 403, 'operator cannot apply');
    eq((await call('POST', '/api/city/signal-plans/' + p.planId + '/approve', { as: op })).data.plan.status, 'APPROVED');
    const applied = (await call('POST', '/api/city/signal-plans/' + p.planId + '/apply', { as: admin })).data.plan;
    if (!info.controller.integrated) { eq(applied.status, 'SIMULATED'); eq(applied.execution.confirmed, false); }
    const st = (await call('GET', '/api/city/signals/' + id)).data;
    ok(st.plans.some((x) => x.planId === p.planId));
    if (!info.controller.integrated) eq(st.activePlan, null, 'no controller-confirmed plan');
  });

  await check('decision memory: corridor + signal chain recorded; place query; voice "what happened here"', async () => {
    const m = (await call('GET', '/api/city/memory?limit=500')).data;
    ok(Array.isArray(m.records) && m.summary && m.summary.counts);
    ok(m.records.some((r) => r.kind === 'decision' && r.actor === 'operator'), 'operator decisions recorded');
    ok(m.records.some((r) => r.kind === 'action'), 'actions recorded');
    const ch = (await call('GET', '/api/city/memory/chain/' + cid)).data.records;
    ok(ch.length >= 2 && ch.every((r) => r.chainId === cid), 'corridor chain');
    const v = (await call('POST', '/api/city/voice', { body: { text: 'What happened here today?', lat: 28.6239, lng: 77.209 } })).data;
    eq(v.intent, 'history_here'); eq(v.executed, false);
    ok(v.data.memory && v.data.memory.window.label === 'today');
  });

  await check('security: detect proxies require login; password change validates', async () => {
    eq((await call('GET', '/detect-image?type=cctv')).status, 401, 'anon detect-image');
    eq((await call('POST', '/detect-json?type=cctv', { body: {} })).status, 401, 'anon detect-json');
    eq((await call('POST', '/api/account/password', { body: { currentPassword: 'x', newPassword: 'y' } })).status, 401, 'anon password change');
    eq((await call('POST', '/api/account/password', { body: { currentPassword: 'wrong', newPassword: 'Strong-Password-99' }, as: viewer })).status, 401, 'wrong current');
    eq((await call('POST', '/api/account/password', { body: { currentPassword: 'viewer123', newPassword: 'short' }, as: viewer })).status, 400, 'weak');
  });

  await check('satellite analyze: role-gated, validated; hotspots list is labelled', async () => {
    eq((await call('POST', '/api/city/satellite/analyze', { body: {} })).status, 401, 'anonymous');
    eq((await call('POST', '/api/city/satellite/analyze', { body: {}, as: viewer })).status, 403, 'viewer');
    eq((await call('POST', '/api/city/satellite/analyze', { body: { imageBase64: 'AAAA', model: '../x.pt' }, as: op })).status, 400, 'bad model');
    eq((await call('POST', '/api/city/satellite/analyze', { body: { model: 'Statellite_best.pt' }, as: op })).status, 400, 'no image');
    const h = (await call('GET', '/api/city/satellite/hotspots', { as: op })).data;
    ok(Array.isArray(h.analyses));
    h.analyses.forEach((a) => ok(a.bounds && /^SATELLITE/.test(a.label), 'only geo-referenced, labelled analyses'));
  });

  console.log(`\n${pass} passed, ${fail} failed${fail ? ': ' + failures.join('; ') : ''}`);
  process.exitCode = fail ? 1 : 0;
})();
