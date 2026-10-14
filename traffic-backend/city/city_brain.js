/**
 * City Brain orchestrator:
 *   OBSERVE (observer) → FUSE (event correlation) → UNDERSTAND (world model, congestion)
 *   → PREDICT (prediction service) → EXPLAIN (root cause) → SIMULATE → OPTIMIZE (routing)
 *   → DECIDE (coordinator, outside) → RESPOND (corridors, recommendations) → LEARN (outcomes)
 */
const { EventStore } = require('./event_model');
const { CongestionPipeline, levelLabel } = require('./congestion_pipeline');
const { PredictionService } = require('./prediction_service');
const { WorldModel } = require('./world_model');
const { RootCauseEngine } = require('./root_cause');
const { RoutingEngine } = require('./routing_engine');
const { EmergencyCorridorService } = require('./emergency_corridor');
const { SimulationEngine } = require('./simulation');
const { Observer } = require('./observer');
const { Perception } = require('./perception');
const { CalibrationStore } = require('./lane_calibration');
const { estimateCameraSpeed } = require('./speed_estimator');
const { ForecastingService } = require('./forecasting');
const { WeatherService } = require('./weather');
const { TransitService } = require('./transit');
const { SimulationProviders } = require('./sim_providers');
const { SignalPlanService } = require('./signal_controller');
const { DecisionMemory } = require('./decision_memory');
const axios = require('axios');
const { KnowledgeBase } = require('./knowledge');
const path = require('path');
const { ANIMAL_CLASSES } = require('./congestion_pipeline');
const osm = require('./osm_provider');
const geocode = require('./geocode');
const { haversine, pointToPolyline } = require('./geo');

const SUGGESTION = {
  free: 'Flow normal',
  light: 'Light traffic — no action',
  moderate: 'Moderate — monitor',
  heavy: 'Heavy — consider alternate route',
  severe: 'Severe — divert traffic',
};

class CityBrain {
  constructor({ registry, pythonBase, replayDir, db, io, audit }) {
    this.registry = registry;
    this.cameras = registry.cameras;
    const cameras = this.cameras;
    this.db = db; // { dbRun, dbQuery }
    this.io = io;
    this.memory = new DecisionMemory({ db });
    const auditSink = audit || (() => {});
    this.audit = (user, action, id) => { auditSink(user, action, id); this._memAudit(user, action, id); };
    this.forecastCache = new Map();
    this.lastFrame = new Map(); // cameraId -> { framePath, rtspUrl, frameRef, timestamp, provenance }

    this.pipeline = new CongestionPipeline();
    this.weather = new WeatherService();
    this.transit = new TransitService();
    this.perception = new Perception({ db });
    this.calibrations = new CalibrationStore({ db });
    const root = path.join(__dirname, '..', '..');
    this.knowledge = new KnowledgeBase([
      { dir: process.env.KNOWLEDGE_DIR || path.join(root, 'knowledge'), kind: 'knowledge' },
      { dir: path.join(root, 'docs'), kind: 'docs' },
    ]);
    this.events = new EventStore({ persist: (e) => this._persistEvent(e) });
    this.world = new WorldModel({ cameras, pipeline: this.pipeline, events: this.events });
    this.predictions = new PredictionService({ seriesFor: (id) => this._seriesFor(id) });
    this.corridors = new EmergencyCorridorService({
      world: this.world,
      pipeline: this.pipeline,
      predictions: this.predictions,
      onChange: (c) => { if (this.io) this.io.emit('corridor_update', this._corridorSummary(c)); this._memCorridor(c); },
      persist: (c) => this._persistCorridor(c),
      audit: (user, action, id) => this.audit(user, action, id),
    });
    this.forecasting = new ForecastingService({
      loadHistory: (seg) => this._loadObservationHistory(seg),
      incidentAt: (seg) => this._incidentWindows(seg),
      fallback: this.predictions,
      db,
    });
    this.world.setCorridorSource(() => this.corridors.list().map((c) => this._corridorSummary(c)));
    this.rootCause = new RootCauseEngine({ world: this.world, pipeline: this.pipeline, events: this.events, predictions: this.forecasting, corridors: this.corridors });
    this.routing = new RoutingEngine({ world: this.world, pipeline: this.pipeline, events: this.events, predictions: this.forecasting });
    // every consumer forecasts through the trained engine (Holt fallback inside)
    this.corridors.predictions = this.forecasting;
    this.simulation = new SimulationEngine({ world: this.world, pipeline: this.pipeline, corridors: this.corridors });
    this.events.onChange((e) => { if (this.io) this.io.emit('city_event', e); this._memEvent(e); });

    this.world.setRegistry(registry);
    this.world.setWeatherSource(() => this.weather.get());
    this.world.setTransitSource(() => this.transit.status());
    this.rootCause.weather = () => this.weather.get();
    this.simulation.weather = () => this.weather.get();
    this.simProviders = new SimulationProviders(this.simulation);
    this.signals = new SignalPlanService({
      intersections: () => this.world.intersections(),
      simulate: (scenario) => this.simulation.run(scenario),
      db,
      audit: (user, action, id) => this.audit(user, action, id),
      onChange: (p) => this.io && this.io.emit('signal_plan', p),
    });
    this.world.setSignalInfo(() => this.signals.info());
    this.corridors.registerSignals(this.signals);
    this.observer = new Observer({
      registry,
      pythonBase,
      replayDir,
      serviceToken: process.env.AI_SERVICE_TOKEN || null,
      intervalMs: Number(process.env.CITY_OBSERVE_INTERVAL_MS) || 5000,
      animalScan: process.env.CITY_ANIMAL_SCAN !== 'off',
      // Pay-per-request AI hosting (e.g. AWS Lambda): skip inference while no browser is connected
      isActive: () => process.env.CITY_OBSERVE_ONLY_WITH_VIEWERS !== 'on' || !this.io || this.io.engine.clientsCount > 0,
      onObservation: (obs) => this.ingestObservation(obs),
      onError: (camId, err) => this.world.noteFeed(camId, { lastError: err.message }),
    });
  }

  // ---------- lifecycle ----------
  async init() {
    await this.registry.load();
    await this.calibrations.load();
    this.registry.onChange((cam) => {
      if (this.io) this.io.emit('camera_status', cam && cam.id && !cam.removed ? this.registry.view(cam, {}) : cam);
      if (cam && !cam.removed && !this.world.roads[cam.id]) this._loadReferenceData();
    });
    await this._restore();
    await this.signals.load();
    if (process.env.CITY_OBSERVER !== 'off') this.observer.start();
    this._loadReferenceData();
    setInterval(() => this.events.sweep(), 30000);
    this.speedTimer = setInterval(() => this._speedTick().catch(() => {}), Number(process.env.SPEED_INTERVAL_MS) || 60000);
    setInterval(() => this._refreshForecasts().catch(() => {}), 30000);
    this.forecasting.train().then((s) => console.log('[forecast] trained:', Object.values(s.horizons).map((h) => `+${h.horizonMin}m ${h.served}`).join(', '))).catch((e) => console.warn('[forecast] training failed:', e.message));
    setInterval(() => this.forecasting.train().catch(() => {}), Number(process.env.FORECAST_RETRAIN_MS) || 30 * 60 * 1000);
    setInterval(() => this._loadReferenceData(), 6 * 3600 * 1000);
    this._initWeather();
    this._initTransit();
  }

  _initTransit() {
    this.transit.loadStatic().then((s) => { if (s) console.log(`[transit] GTFS static: ${s.stops.length} stops, ${s.routes.size} routes`); else if (this.transit.staticError) console.warn('[transit] GTFS static failed:', this.transit.staticError); });
    if (this.transit.rtUrl) {
      const tick = () => this.transit.refreshRealtime().then(() => { if (this.io) this.io.emit('transit_vehicles', { vehicles: this.transit.vehicles(), status: this.transit.status() }); }).catch(() => {});
      tick();
      this.transitTimer = setInterval(tick, Number(process.env.TRANSIT_RT_INTERVAL_MS) || 30000);
    }
  }

  transitAffected() {
    const congested = this.world.roads_().filter((r) => r.state && !r.state.stale && ['heavy', 'severe'].includes(r.state.congestionLevel))
      .map((r) => ({ id: r.id, name: r.displayName, lat: r.lat, lng: r.lng }));
    const routes = this.transit.affectedRoutes(congested);
    return routes == null
      ? { available: false, message: 'Public transport data unavailable', congestedRoads: congested.length }
      : { available: true, congestedRoads: congested.length, routes, method: 'GTFS routes serving stops within 150 m of observed heavy/severe roads' };
  }

  _initWeather() {
    const cams = this.cameras.filter((c) => c.enabled !== false && Number.isFinite(c.lat) && Number.isFinite(c.lng));
    if (!cams.length) return;
    this.weather.setLocation(cams.reduce((s, c) => s + c.lat, 0) / cams.length, cams.reduce((s, c) => s + c.lng, 0) / cams.length);
    const tick = () => this.weather.refresh().then((w) => { if (this.io) this.io.emit('weather', w); }).catch(() => {});
    tick();
    this.weatherTimer = setInterval(tick, this.weather.ttlMs);
  }

  async _loadReferenceData() {
    const center = {
      lat: this.cameras.reduce((s, c) => s + c.lat, 0) / this.cameras.length,
      lng: this.cameras.reduce((s, c) => s + c.lng, 0) / this.cameras.length,
    };
    try {
      const roads = await osm.loadRoads(this.cameras);
      this.world.setRoads(roads.data);
    } catch (err) { console.warn('[city] roads:', err.message); }
    for (const cam of this.cameras) {
      if (this.world.places[cam.id]) continue;
      this.world.setPlace(cam.id, await geocode.reverse(cam.lat, cam.lng));
    }
    try {
      const h = await osm.loadHospitals(center, Number(process.env.HOSPITAL_SEARCH_RADIUS_M) || 6000);
      this.world.setHospitals(h);
    } catch (err) { console.warn('[city] hospitals:', err.message); }
  }

  async _restore() {
    if (!this.db) return;
    const since = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
    try {
      const rows = await this.db.dbQuery('SELECT camera_id, timestamp, vehicle_count, pcu, density, score, provenance FROM city_observations WHERE timestamp >= ? ORDER BY timestamp ASC', [since]);
      const byCam = {};
      rows.forEach((r) => {
        (byCam[r.camera_id] = byCam[r.camera_id] || []).push({ t: Date.parse(r.timestamp), pcu: r.pcu, vehicleCount: r.vehicle_count, density: r.density, score: r.score, provenance: r.provenance });
      });
      Object.entries(byCam).forEach(([cam, h]) => this.pipeline.restoreHistory(cam, h));
    } catch (err) { console.warn('[city] restore observations:', err.message); }
    try {
      const ev = await this.db.dbQuery("SELECT json FROM city_events WHERE status != 'resolved' AND timestamp >= ?", [since]);
      this.events.restore(ev.map((r) => JSON.parse(r.json)));
    } catch (err) { console.warn('[city] restore events:', err.message); }
    try {
      const cs = await this.db.dbQuery("SELECT json FROM emergency_corridors WHERE state NOT IN ('COMPLETED','CANCELLED','FAILED')");
      this.corridors.restore(cs.map((r) => JSON.parse(r.json)));
    } catch (err) { console.warn('[city] restore corridors:', err.message); }
  }

  _persistEvent(e) {
    if (!this.db) return;
    this.db.dbRun(
      'INSERT INTO city_events (event_id, kind, type, status, timestamp, json) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(event_id) DO UPDATE SET status = excluded.status, timestamp = excluded.timestamp, json = excluded.json',
      [e.eventId, e.kind, e.type, e.status, e.timestamp, JSON.stringify(e)]
    ).catch(() => {});
  }

  _persistCorridor(c) {
    if (!this.db) return;
    this.db.dbRun(
      'INSERT INTO emergency_corridors (corridor_id, state, updated_at, json) VALUES (?, ?, ?, ?) ON CONFLICT(corridor_id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at, json = excluded.json',
      [c.corridorId, c.state, c.updatedAt, JSON.stringify(c)]
    ).catch(() => {});
  }

  // ---------- OBSERVE / FUSE ----------
  ingestObservation(obs) {
    const cam = this.cameras.find((c) => c.id === obs.cameraId);
    if (!cam) return null;
    const cal = this.calibrations.get(obs.cameraId);
    const seg = this.pipeline.ingest(obs, this.world.roads[obs.cameraId] || null, cal ? { ...cal, visibleLengthM: this.calibrations.visibleLengthM(cal) } : null);
    if (obs.framePath || obs.rtspUrl) {
      this.lastFrame.set(obs.cameraId, { framePath: obs.framePath, rtspUrl: obs.rtspUrl, frameRef: obs.frameRef, timestamp: obs.timestamp, provenance: obs.provenance });
    }
    this.world.noteFeed(obs.cameraId, { provenance: obs.provenance, lastFrameAt: obs.timestamp, lastError: null });
    const loc = { lat: cam.lat, lng: cam.lng, cameraId: cam.id, name: cam.name };
    this.perception.record({ source: 'cctv', model: obs.model || 'CCTVLAST.pt', timestamp: seg.timestamp, location: loc, provenance: obs.provenance, frameRef: obs.frameRef, detections: obs.detections });
    if (obs.animalDetections) {
      this.perception.record({ source: 'lane_ai', model: 'LaneMangement.pt', timestamp: seg.timestamp, location: loc, provenance: obs.provenance, frameRef: obs.frameRef, detections: obs.animalDetections, minConfidence: 0.5, onlyClasses: ANIMAL_CLASSES });
    }
    if (this.db) {
      this.db.dbRun(
        'INSERT INTO city_observations (camera_id, timestamp, vehicle_count, pcu, density, score, provenance, occupancy, speed_kmh) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [obs.cameraId, seg.timestamp, seg.vehicleCount, seg.pcu, seg.density, seg.score, seg.provenance, seg.maxLaneOccupancy, this.pipeline.speedOf(obs.cameraId).estimatedSpeedKmh]
      ).catch(() => {});
    }
    this._eventsFromSegment(seg, cam);
    if (this.io) {
      this.io.emit('city_observation', {
        cameraId: seg.cameraId, score: seg.score, congestionLevel: seg.congestionLevel,
        vehicleCount: seg.vehicleCount, density: seg.density, timestamp: seg.timestamp, provenance: seg.provenance,
      });
    }
    return seg;
  }

  /**
   * Multi-frame tracking → speed for one eligible camera per tick (LIVE_RTSP / VIDEO with a
   * metric calibration). Everything else gets an explicit UNKNOWN with its reason.
   */
  async _speedTick() {
    if (this._speedBusy) return;
    this.cameras.forEach((c) => {
      const cal = this.calibrations.get(c.id);
      if (c.sourceType === 'REPLAY' || !cal || !cal._H) {
        this.pipeline.setSpeed(c.id, estimateCameraSpeed({ sourceType: c.sourceType, calibration: cal && cal._H ? cal : null }));
      }
    });
    const eligible = this.cameras.filter((c) => ['LIVE_RTSP', 'VIDEO'].includes(c.sourceType) && c.enabled &&
      ['LIVE', 'REPLAY'].includes(this.registry.status(c.id)) && (this.calibrations.get(c.id) || {})._H);
    if (!eligible.length) return;
    this._speedCursor = ((this._speedCursor || 0) + 1) % eligible.length;
    const cam = eligible[this._speedCursor];
    this._speedBusy = true;
    try {
      const q = new URLSearchParams({ rtsp_url: cam.sourceType === 'VIDEO' ? this.registry.resolveMedia(cam.streamUrl) : cam.streamUrl, frames: '12', interval_ms: '200' });
      if (cam.sourceType === 'VIDEO') q.set('video_pos_ms', String(this.observer.videoPos[cam.id] || 0));
      const headers = process.env.AI_SERVICE_TOKEN ? { 'X-Service-Token': process.env.AI_SERVICE_TOKEN } : {};
      const r = await axios.post(`${this.observer.pythonBase}/track-clip?${q}`, {}, { timeout: 120000, headers });
      const cal = this.calibrations.get(cam.id);
      const est = estimateCameraSpeed({
        sourceType: cam.sourceType, tracks: r.data.tracks, calibration: cal,
        toGround: (pt) => this.calibrations.toGround(cal, pt), framesRead: r.data.framesRead,
        source: `${cam.sourceType === 'VIDEO' ? 'video' : 'live'}:${cam.id} (${r.data.framesRead} frames)`,
      });
      this.pipeline.setSpeed(cam.id, est);
      if (est.status === 'ESTIMATED' && est.estimatedSpeedKmh < 10 && est.tracksUsed >= 2) {
        this.events.ingest({
          type: 'speed_drop', source: 'cctv', entityId: cam.id + ':tracking', latitude: cam.lat, longitude: cam.lng,
          confidence: est.speedConfidence, severity: 'medium', provenance: this.registry.provenanceOf(cam.id),
          evidence: [{ label: 'Tracked speed', value: `${est.estimatedSpeedKmh} km/h median over ${est.tracksUsed} vehicles` }],
          description: `Vehicles slowed to ${est.estimatedSpeedKmh} km/h at ${cam.name}`,
        });
      }
    } catch (err) {
      this.pipeline.setSpeed(cam.id, { estimatedSpeedKmh: null, status: 'UNKNOWN', reason: 'tracking failed: ' + ((err.response && err.response.data && err.response.data.error) || err.message), speedConfidence: null });
    } finally {
      this._speedBusy = false;
    }
  }

  /** Detections from other entry points (operator upload, RTSP poll). */
  ingestDetections(cameraId, data, provenance) {
    if (!data || !Array.isArray(data.detections)) return null;
    return this.ingestObservation({
      cameraId,
      timestamp: new Date().toISOString(),
      provenance,
      frameRef: provenance,
      model: 'CCTVLAST.pt',
      detections: data.detections,
      imageSize: data.image_size || [640, 640],
      animalDetections: null,
    });
  }

  _eventsFromSegment(seg, cam) {
    const base = { latitude: cam.lat, longitude: cam.lng, entityId: cam.id, provenance: seg.provenance, timestamp: seg.timestamp };
    if (seg.score >= 0.55) {
      const z = seg.baseline && seg.baseline.stdCount > 0 ? (seg.vehicleCount - seg.baseline.meanCount) / seg.baseline.stdCount : null;
      this.events.ingest({
        ...base,
        type: 'vehicle_density_increase',
        source: 'yolo',
        confidence: seg.baseConfidence,
        severity: seg.score >= 0.8 ? 'high' : 'medium',
        objects: Object.entries(seg.vehiclesByClass).map(([k, v]) => ({ class: k, count: v })),
        evidence: [
          { label: 'Vehicles detected', value: `${seg.vehicleCount} (${seg.pcu} PCU)` },
          { label: 'Density', value: `${seg.density} of jam capacity` },
          ...(z != null ? [{ label: 'vs baseline', value: `z=${z.toFixed(1)}` }] : []),
        ],
        description: `High vehicle density at ${cam.name}`,
      });
    }
    if (seg.maxLaneOccupancy >= 0.6) {
      this.events.ingest({
        ...base,
        type: 'lane_occupancy_high',
        source: 'lane_ai',
        confidence: seg.baseConfidence,
        severity: seg.maxLaneOccupancy >= 0.85 ? 'high' : 'medium',
        objects: [],
        evidence: [{ label: 'Lane occupancy', value: seg.laneOccupancy.map((l) => `${l.id} ${Math.round((l.occupancy || 0) * 100)}%`).join(', ') }],
        description: `Lane occupancy high at ${cam.name}`,
      });
    }
    if (seg.animals && seg.animals.length) {
      this.events.ingest({
        ...base,
        type: 'animal_on_road',
        source: 'lane_ai',
        confidence: Math.max(...seg.animals.map((a) => a.confidence)),
        severity: 'high',
        objects: seg.animals,
        evidence: [{ label: 'Animal detected (COCO lane model)', value: seg.animals.map((a) => `${a.class} ${a.confidence}`).join(', ') }],
        description: `${seg.animals.map((a) => a.class).join(', ')} detected on road at ${cam.name}`,
      });
    }
  }

  /** GPS report from a vehicle (ambulance, patrol, probe). */
  reportVehicle(v) {
    const rec = this.world.upsertVehicle(v);
    if (rec.speedKmh != null && rec.speedKmh < 10 && !['ambulance', 'police', 'fire', 'fire_truck', 'emergency'].includes(rec.type)) {
      const near = this.cameras
        .map((c) => ({ c, d: haversine(c, rec) }))
        .filter((x) => x.d <= 150)
        .sort((a, b) => a.d - b.d)[0];
      if (near) {
        this.events.ingest({
          type: 'speed_drop', source: 'gps', entityId: rec.id, latitude: rec.lat, longitude: rec.lng,
          confidence: rec.accuracyM != null && rec.accuracyM <= 30 ? 0.7 : 0.5, severity: 'medium', provenance: 'gps',
          evidence: [{ label: 'GPS speed', value: `${rec.speedKmh} km/h near ${near.c.name}` }],
          description: `Probe vehicle slowed to ${rec.speedKmh} km/h`,
        });
      }
    }
    this.corridors.onVehiclePosition(rec.id, rec);
    if (this.io) this.io.emit('city_vehicle', { ...rec, track: undefined });
    return rec;
  }

  reportEvent(fields, user) {
    return this.events.ingest({ ...fields, reportedBy: user, provenance: fields.source === 'operator' ? 'operator' : (fields.provenance || 'derived') });
  }

  // ---------- PREDICT ----------
  _seriesFor(entityId) {
    const camId = String(entityId).replace(/^seg-|^road-|^int-/, '');
    const hist = this.pipeline.series(camId);
    if (!hist.length) return null;
    const cam = this.cameras.find((c) => c.id === camId);
    return {
      series: hist.map((h) => ({ t: h.t, value: h.score })),
      provenance: hist[hist.length - 1].provenance,
      location: cam ? { lat: cam.lat, lng: cam.lng, name: this.world.road(camId).displayName, roadId: `road-${camId}` } : null,
    };
  }

  /** Observation history for training (14 days, all roads) or features (2 h, one road). */
  async _loadObservationHistory(seg) {
    if (!this.db) return {};
    const since = new Date(Date.now() - (seg ? 2 * 3600e3 : 14 * 86400e3)).toISOString();
    const rows = await this.db.dbQuery(
      seg
        ? 'SELECT camera_id, timestamp, vehicle_count, score, occupancy, speed_kmh FROM city_observations WHERE camera_id = ? AND timestamp >= ? ORDER BY timestamp ASC'
        : 'SELECT camera_id, timestamp, vehicle_count, score, occupancy, speed_kmh FROM city_observations WHERE timestamp >= ? ORDER BY timestamp ASC LIMIT 300000',
      seg ? [seg, since] : [since]
    );
    const out = {};
    rows.forEach((r) => {
      (out[r.camera_id] = out[r.camera_id] || []).push({ t: Date.parse(r.timestamp), score: r.score, vehicleCount: r.vehicle_count, occupancy: r.occupancy, speed: r.speed_kmh });
    });
    return out;
  }

  /** (t) → whether an incident/hazard event was active within 400 m of the road at time t. */
  _incidentWindows(seg) {
    const cam = this.cameras.find((c) => c.id === seg);
    if (!cam) return () => false;
    const wins = [...this.events.correlated.values()]
      .filter((e) => (e.family === 'incident' || e.family === 'hazard') && haversine(cam, { lat: e.latitude, lng: e.longitude }) <= 400)
      .map((e) => [Date.parse(e.firstSeen || e.timestamp), e.resolvedAt ? Date.parse(e.resolvedAt) : Date.now()]);
    return (t) => wins.some(([a, b]) => t >= a && t <= b);
  }

  async _refreshForecasts() {
    for (const cam of this.cameras) {
      const f = await this.forecasting.predict(`seg-${cam.id}`, [15]);
      this.forecastCache.set(cam.id, f);
    }
  }

  // ---------- compatibility frame for existing UI / agents ----------
  legacyFrame() {
    const now = Date.now();
    const segs = this.cameras.map((c) => ({ cam: c, seg: this.pipeline.get(c.id, now) })).filter((x) => x.seg && !x.seg.stale);
    const congestion = segs.map(({ cam, seg }) => {
      const road = this.world.road(cam.id);
      const g = road.geometry && road.geometry.length >= 2 ? road.geometry : null;
      return {
        id: seg.segmentId,
        cameraId: cam.id,
        name: road.displayName,
        lat1: g ? g[0].lat : cam.lat,
        lng1: g ? g[0].lng : cam.lng,
        lat2: g ? g[g.length - 1].lat : cam.lat,
        lng2: g ? g[g.length - 1].lng : cam.lng,
        geometry: g ? g.map((p) => [p.lat, p.lng]) : null,
        level: seg.score,
        congestionLevel: seg.congestionLevel,
        suggestion: SUGGESTION[seg.congestionLevel],
        vehicleCount: seg.vehicleCount,
        density: seg.density,
        confidence: seg.confidence,
        timestamp: seg.timestamp,
        provenance: seg.provenance,
        sourceChain: seg.sourceChain,
      };
    });
    const lanes = segs.map(({ cam }) => this.world.lanes(cam.id));
    const emergency = this.world.listVehicles({ emergencyOnly: true }).filter((v) => !v.stale);
    const priorityVehicles = emergency.map((v) => {
      const near = this.cameras.map((c) => ({ c, d: haversine(c, v) })).sort((a, b) => a.d - b.d)[0];
      return {
        id: v.id, type: v.type, lat: v.lat, lng: v.lng, heading: v.heading, speedKmh: v.speedKmh,
        priority: v.priority || 1, cameraId: near && near.d <= 300 ? near.c.id : null,
        provenance: v.provenance, updatedAt: v.lastSeen,
      };
    });
    const predictiveWarnings = [];
    this.forecastCache.forEach((f, camId) => {
      const h = f && f.horizons && f.horizons.find((x) => x.horizonMin === 15 && x.available);
      if (h && h.value >= 0.6) {
        predictiveWarnings.push({
          segmentId: `seg-${camId}`, name: this.world.road(camId).displayName, level: Math.round(h.value * 100),
          horizonMin: 15, confidence: h.confidence, model: f.model,
          warning: `Forecast ${h.level} in 15 min (score ${h.value}, ${f.model})`,
        });
      }
    });
    const dataState = this.world.dataState(segs.length, this.cameras.length);
    const confs = segs.map((x) => x.seg.confidence).filter((c) => c != null);
    const meanConf = confs.length ? confs.reduce((s, c) => s + c, 0) / confs.length : 0;
    const reliability = !segs.length ? 'none' : dataState.coverage >= 0.8 && meanConf >= 0.6 ? 'high' : dataState.coverage >= 0.5 && meanConf >= 0.4 ? 'medium' : 'low';
    const allLanes = lanes.flatMap((j) => j.lanes);
    return {
      lanes,
      priorityVehicles,
      congestion,
      predictiveWarnings,
      summary: {
        openLanes: allLanes.filter((l) => l.state === 'open').length,
        priorityCount: priorityVehicles.length,
        avgCongestion: congestion.length ? (congestion.reduce((s, r) => s + r.level, 0) / congestion.length).toFixed(2) : null,
        reliability,
        dataState: dataState.label,
      },
      dataState,
      maxOccupancy: allLanes.reduce((m, l) => Math.max(m, l.occupancy || 0), 0),
      events: this.enrichEvents(this.events.list({}).filter((e) => e.status !== 'resolved')).slice(0, 20),
      corridors: this.corridors.list().filter((c) => !['COMPLETED', 'CANCELLED', 'FAILED', 'REJECTED'].includes(c.state)).map((c) => this._corridorSummary(c)),
    };
  }

  /**
   * Smart alert priority (policy weights, not ML):
   *   0.35·severity + 0.25·confidence + 0.20·emergency relevance + 0.10·affected roads + 0.10·propagation risk
   *   ≥0.75 CRITICAL, ≥0.5 HIGH, ≥0.3 MEDIUM, else LOW; emergency-family events are at least HIGH.
   */
  prioritize(e) {
    const sevScore = { info: 0, low: 0.25, medium: 0.5, high: 0.75, critical: 1 }[e.severity] ?? 0.25;
    const p = { lat: e.latitude, lng: e.longitude };
    const affected = (this.world.affectedRoads(e.eventId) || []).map((r) => r.id);
    const corridorNear = this.corridors.list().some((c) => ['APPROVED', 'ACTIVE', 'PENDING_APPROVAL'].includes(c.state) &&
      c.route && c.route.geometry && pointToPolyline(p, c.route.geometry.coordinates.map((x) => ({ lat: x[1], lng: x[0] }))).distance <= 500);
    const emergency = e.family === 'emergency' || corridorNear ? 1 : 0;
    const congestedNear = this.cameras.filter((c) => {
      const s = this.pipeline.get(c.id);
      return s && !s.stale && s.score >= 0.6 && haversine(p, c) <= 800;
    }).length;
    const propagation = Math.min(1, ((e.crossLinks || []).length + congestedNear) / 3);
    const roadsScore = Math.min(1, affected.length / 3);
    const score = 0.35 * sevScore + 0.25 * (e.confidence || 0) + 0.2 * emergency + 0.1 * roadsScore + 0.1 * propagation;
    let label = score >= 0.75 ? 'CRITICAL' : score >= 0.5 ? 'HIGH' : score >= 0.3 ? 'MEDIUM' : 'LOW';
    if (e.family === 'emergency' && (label === 'LOW' || label === 'MEDIUM')) label = 'HIGH';
    return {
      label,
      score: Math.round(score * 100) / 100,
      factors: [
        { factor: 'severity', value: e.severity, weight: 0.35 },
        { factor: 'confidence', value: e.confidence, weight: 0.25 },
        { factor: 'emergency relevance', value: e.family === 'emergency' ? 'emergency event' : corridorNear ? 'active corridor within 500 m' : 'none', weight: 0.2 },
        { factor: 'affected roads', value: affected.length, weight: 0.1 },
        { factor: 'propagation risk', value: `${(e.crossLinks || []).length} linked event(s), ${congestedNear} congested road(s) within 800 m`, weight: 0.1 },
      ],
      affectedRoads: affected,
    };
  }

  enrichEvents(list) {
    return list.map((e) => ({ ...e, priority: this.prioritize(e) }))
      .sort((a, b) => b.priority.score - a.priority.score);
  }

  /**
   * Evidence graph for a correlated event:
   *   event ├─ cctv ├─ lane ├─ satellite ├─ route ├─ gps ├─ operator └─ historical
   * Leaves are the atomic observations (with their own evidence and provenance); the historical
   * branch lists earlier resolved events of the same family within 400 m from SQLite.
   */
  async evidenceGraph(eventId) {
    const e = this.events.get(eventId);
    if (!e || e.kind !== 'correlated') return null;
    const branchOf = { yolo: 'cctv', cctv: 'cctv', lane_ai: 'lane', satellite_ai: 'satellite', routing: 'route', gps: 'gps', operator: 'operator', system: 'operator' };
    const branches = { cctv: [], lane: [], satellite: [], route: [], gps: [], operator: [], historical: [] };
    this.events.members(eventId).forEach((m) => {
      branches[branchOf[m.source] || 'operator'].push({
        eventId: m.eventId, type: m.type, source: m.source, entityId: m.entityId, confidence: m.confidence,
        timestamp: m.timestamp, provenance: m.provenance, evidence: m.evidence,
      });
    });
    if (this.db) {
      try {
        const rows = await this.db.dbQuery("SELECT json FROM city_events WHERE kind = 'correlated' AND status = 'resolved' AND event_id != ? ORDER BY timestamp DESC LIMIT 400", [eventId]);
        rows.map((r) => JSON.parse(r.json))
          .filter((h) => h.family === e.family && haversine({ lat: h.latitude, lng: h.longitude }, { lat: e.latitude, lng: e.longitude }) <= 400)
          .slice(0, 10)
          .forEach((h) => branches.historical.push({ eventId: h.eventId, type: h.type, sources: h.sources, confidence: h.confidence, timestamp: h.firstSeen || h.timestamp, resolvedAt: h.resolvedAt || null, provenance: h.provenance }));
      } catch (_) { /* history unavailable */ }
    }
    const present = Object.entries(branches).filter(([k, v]) => k !== 'historical' && v.length).map(([k]) => k);
    return {
      event: { eventId: e.eventId, type: e.type, family: e.family, lifecycle: e.lifecycle, confidence: e.confidence, severity: e.severity, sources: e.sources },
      branches,
      fusion: {
        independentBranches: present,
        rule: 'same family within 350 m and 15 min; confidence = noisy-OR over distinct sources',
        historicalRecurrence: branches.historical.length,
      },
    };
  }

  /** Routing evidence: a monitored road on a requested route is predicted to add ≥ 60 s of delay. */
  noteRouteDelay(plan) {
    (plan.candidates || []).forEach((c) => (c.monitoredRoads || []).forEach((r) => {
      if (!r.observed || (r.predictedDelaySec || 0) < 60) return;
      const cam = this.cameras.find((x) => x.id === r.cameraId);
      if (!cam) return;
      this.events.ingest({
        type: 'route_delay', source: 'routing', entityId: cam.id + ':routing', latitude: cam.lat, longitude: cam.lng,
        confidence: r.confidence != null ? r.confidence : 0.4, severity: r.predictedDelaySec >= 180 ? 'high' : 'medium', provenance: 'derived',
        evidence: [{ label: 'Routing delay', value: `${r.road}: +${r.predictedDelaySec}s predicted (${r.predictedAtHorizonMin ? 'forecast +' + r.predictedAtHorizonMin + 'm' : 'current state'})` }],
        description: `Routing engine predicts +${r.predictedDelaySec}s on ${r.road}`,
      });
    }));
  }

  feedHealth() {
    const out = {};
    this.cameras.forEach((c) => {
      const s = this.world.camera(c.id).feed.status;
      out[c.id] = s === 'reporting' ? 'online' : s === 'stale' ? 'stale' : 'offline';
    });
    return out;
  }

  yoloByCamera() {
    const out = {};
    this.cameras.forEach((c) => {
      const s = this.pipeline.get(c.id);
      if (s) out[c.id] = { vehicle_count: s.vehicleCount, traffic_level: (s.congestionLevel || '').toUpperCase(), updatedAt: s.timestamp, provenance: s.provenance };
    });
    return out;
  }

  freshness() {
    const segs = this.pipeline.all();
    const latest = (arr) => (arr.length ? arr.sort().slice(-1)[0] : null);
    const vehicles = this.world.listVehicles();
    return {
      traffic: latest(segs.map((s) => s.timestamp)),
      lanes: latest(segs.map((s) => s.timestamp)),
      congestion: latest(segs.map((s) => s.timestamp)),
      priority: latest(vehicles.filter((v) => ['ambulance', 'police', 'fire', 'fire_truck'].includes(v.type)).map((v) => v.lastSeen)),
      provenance: this.world.dataState(segs.filter((s) => !s.stale).length, this.cameras.length).provenance,
    };
  }

  closures() {
    return this.events.list({}).filter((e) => e.status !== 'resolved' && (e.memberTypes || [e.type]).includes('road_closure')).map((e) => ({
      id: e.eventId, name: e.description || 'Road closure', lat: e.latitude, lng: e.longitude,
      reason: (this.events.members(e.eventId).find((m) => m.type === 'road_closure') || {}).description || 'Operator report',
      until: null, reportedBy: (this.events.members(e.eventId)[0] || {}).reportedBy || null,
    }));
  }

  // ---------- decision memory hooks ----------
  _locate(id) {
    if (!id) return {};
    const e = this.events.get(id);
    if (e) return { lat: e.latitude, lng: e.longitude, entityId: e.entityId || null, chainId: e.eventId };
    const c = this.corridors.get(id) || this.corridors.list().find((k) => k.vehicleId === id && !['COMPLETED', 'CANCELLED', 'REJECTED', 'FAILED'].includes(k.state));
    if (c) return { lat: c.origin && c.origin.lat, lng: c.origin && c.origin.lng, entityId: c.vehicleId, chainId: c.corridorId };
    const p = this.signals && this.signals.plans.get(id);
    if (p) {
      const it = this.world.intersections().find((i) => i.id === p.intersectionId);
      return { lat: it && it.lat, lng: it && it.lng, entityId: p.intersectionId, chainId: p.corridorId || p.planId };
    }
    const cam = this.cameras.find((x) => x.id === id || `seg-${x.id}` === id || `road-${x.id}` === id);
    if (cam) return { lat: cam.lat, lng: cam.lng, entityId: cam.id, chainId: id };
    return { chainId: id };
  }

  _memEvent(e) {
    if (!e || !e.eventId || e.kind === 'atomic') return;
    this._memEventState = this._memEventState || new Map();
    const st = `${e.status}|${e.lifecycle || ''}|${e.severity}`;
    if (this._memEventState.get(e.eventId) === st) return;
    const first = !this._memEventState.has(e.eventId);
    this._memEventState.set(e.eventId, st);
    if (this._memEventState.size > 5000) this._memEventState.clear();
    this.memory.record({
      kind: 'event', refId: e.eventId, chainId: e.eventId, entityId: e.entityId || null, lat: e.latitude, lng: e.longitude,
      summary: `${first ? '' : 'updated: '}${e.type} (${e.severity}, ${e.status}${e.lifecycle ? '/' + e.lifecycle : ''}) — ${e.description || (e.memberTypes || []).join(' + ') || e.type}`,
      data: { sources: e.sources, confidence: e.confidence, provenance: e.provenance, evidence: (e.evidence || []).slice(0, 6) },
    });
  }

  _memAudit(user, action, id) {
    const a = String(action || '');
    const isDecision = /(approve|reject|lifecycle|event_|modify|escalate|cancel|complete|propose|calibration|camera_)/.test(a) && !/simulated|executed/.test(a);
    const loc = this._locate(id);
    this.memory.record({
      kind: isDecision ? 'decision' : 'action', refId: id || null, chainId: loc.chainId || id, entityId: loc.entityId, lat: loc.lat, lng: loc.lng,
      actor: user, summary: `${a.replace(/_/g, ' ')} ${id || ''} by ${user}`.trim(),
    });
  }

  _memCorridor(c) {
    if (!['COMPLETED', 'FAILED'].includes(c.state)) return;
    const eta = c.eta || {};
    this.memory.record({
      kind: 'outcome', refId: c.corridorId, chainId: c.corridorId, entityId: c.vehicleId, lat: c.destination ? c.destination.lat : c.origin && c.origin.lat, lng: c.destination ? c.destination.lng : c.origin && c.origin.lng,
      summary: `corridor ${c.corridorId} ${c.state.toLowerCase()}${eta.actualEtaSec != null ? `: actual ${eta.actualEtaSec} s vs planned ${eta.plannedEtaSec} s${eta.timeSavedSec != null ? `, ${eta.timeSavedSec} s saved vs model` : ''}` : ''}; signals changed: ${c.signalsChanged ? 'yes (confirmed)' : 'no'}`,
      data: { eta, signalPlans: c.signalPlans || [], signalsChanged: !!c.signalsChanged },
    });
  }

  /** Coordinator output → proposals (once per action/target per 10 min) and evaluated outcomes. */
  recordCoordination(coordinated) {
    if (!coordinated) return;
    this._memProposal = this._memProposal || new Map();
    this._memOutcome = this._memOutcome || new Set();
    const now = Date.now();
    (coordinated.recommendations || []).forEach((r) => {
      const key = `${r.action}::${r.target}`;
      if (now - (this._memProposal.get(key) || 0) < 10 * 60 * 1000) return;
      this._memProposal.set(key, now);
      const loc = this._locate((r.relatedEvents || [])[0] || r.target);
      this.memory.record({
        kind: 'proposal', refId: key, chainId: (r.relatedEvents || [])[0] || loc.chainId || r.target, entityId: r.target, lat: loc.lat, lng: loc.lng, actor: 'coordinator',
        summary: `${r.recommendation} (${Math.round((r.confidence || 0) * 100)}%, ${r.executionMode || 'advisory'})`,
        data: { action: r.action, confidence: r.confidence, confidenceBasis: r.confidenceBasis, contributors: r.contributors, evidence: (r.evidence || []).slice(0, 5), executionMode: r.executionMode },
      });
    });
    (coordinated.outcomes || []).forEach((o) => {
      const key = `${o.key}@${o.evaluatedAt}`;
      if (this._memOutcome.has(key)) return;
      this._memOutcome.add(key);
      const loc = this._locate(o.cameraId);
      this.memory.record({
        kind: 'outcome', refId: o.key, chainId: o.target, entityId: o.cameraId, lat: loc.lat, lng: loc.lng,
        summary: `after "${o.action}" on ${o.target}: ${o.outcome} (score ${o.baselineScore} → ${o.laterScore ?? 'n/a'}; ${o.note})`,
        data: o,
      });
    });
  }

  _corridorSummary(c) {
    return {
      corridorId: c.corridorId, vehicleId: c.vehicleId, state: c.state, mode: c.mode, signalsChanged: c.signalsChanged,
      destination: c.destination || null, route: c.route ? { distanceKm: c.route.distanceKm, freeFlowMin: c.route.freeFlowMin, geometry: c.route.geometry } : null,
      intersections: (c.intersections || []).map((i) => ({
        intersectionId: i.intersectionId, name: i.name, lat: i.lat, lng: i.lng, etaSec: i.etaSec, plan: i.plan,
        condition: i.condition, expectedQueuePcuPerLane: i.expectedQueuePcuPerLane, readiness: i.readiness, risk: i.risk, recommendedStrategy: i.recommendedStrategy,
      })),
      summary: c.summary || null,
      escalated: c.escalated || null,
      simulation: c.simulation ? { baselineEtaSec: c.simulation.baselineEtaSec, corridorEtaSec: c.simulation.corridorEtaSec, timeSavedSec: c.simulation.timeSavedSec } : null,
      safety: c.safety ? { approvable: c.safety.approvable, checks: c.safety.checks } : null,
      progress: c.progress || null, updatedAt: c.updatedAt, createdAt: c.createdAt,
      eta: c.eta || null,
      signalPlans: c.signalPlans || [],
      controller: c.controller || null,
    };
  }

  segmentAt(lat, lng) {
    return this.cameras
      .map((c) => {
        const road = this.world.road(c.id);
        const d = road.geometry ? pointToPolyline({ lat, lng }, road.geometry).distance : haversine({ lat, lng }, c);
        return { cameraId: c.id, d };
      })
      .sort((a, b) => a.d - b.d)[0];
  }
}

module.exports = { CityBrain, SUGGESTION, levelLabel };
