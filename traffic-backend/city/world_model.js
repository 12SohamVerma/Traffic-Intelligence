/**
 * City world model: one queryable state built only from real inputs —
 * camera deployment config, OpenStreetMap roads/hospitals, YOLO observations,
 * GPS reports, operator reports and correlated events.
 */
const { haversine, pointToPolyline, clipPolylineToRadius } = require('./geo');

const EMERGENCY_TYPES = new Set(['ambulance', 'police', 'fire_truck', 'fire', 'emergency']);
const VEHICLE_STALE_MS = 2 * 60 * 1000;
const VEHICLE_EXPIRE_MS = 15 * 60 * 1000;
const ROAD_HALF_LENGTH_M = 150;

class WorldModel {
  constructor({ cameras, pipeline, events }) {
    this.cameras = cameras;
    this.pipeline = pipeline;
    this.events = events;
    this.roads = {}; // cameraId -> OSM road info
    this.hospitals = { data: [], source: null, fetchedAt: 0 };
    this.vehicles = new Map();
    this.cameraFeeds = {}; // cameraId -> { provenance, lastFrameAt, lastError }
    this.corridorsRef = () => [];
    this.places = {}; // cameraId -> Nominatim place hierarchy
  }

  setPlace(cameraId, place) { if (place) this.places[cameraId] = place; }

  setRoads(roads) { this.roads = roads || {}; }
  setRegistry(r) { this.registry = r; }
  setHospitals(h) { this.hospitals = h || { data: [] }; }
  setCorridorSource(fn) { this.corridorsRef = fn; }

  noteFeed(cameraId, info) {
    this.cameraFeeds[cameraId] = { ...(this.cameraFeeds[cameraId] || {}), ...info };
  }

  // ---------- vehicles (GPS) ----------
  upsertVehicle(v) {
    const now = Date.now();
    const id = String(v.id);
    const prev = this.vehicles.get(id);
    const rec = {
      id,
      entityType: 'vehicle',
      type: String(v.type || (prev && prev.type) || 'vehicle').toLowerCase(),
      lat: Number(v.lat),
      lng: Number(v.lng),
      speedKmh: v.speedKmh != null ? Number(v.speedKmh) : null,
      heading: v.heading != null ? Number(v.heading) : null,
      accuracyM: v.accuracy != null ? Number(v.accuracy) : null,
      priority: v.priority != null ? Number(v.priority) : (prev ? prev.priority : null),
      provenance: v.provenance || 'gps',
      reportedBy: v.reportedBy || null,
      lastSeen: new Date(now).toISOString(),
      track: ((prev && prev.track) || []).concat([{ lat: Number(v.lat), lng: Number(v.lng), t: now }]).slice(-50),
    };
    if (prev && rec.speedKmh == null && prev.track.length) {
      const last = prev.track[prev.track.length - 1];
      const dt = (now - last.t) / 1000;
      if (dt >= 2 && dt <= 120) rec.speedKmh = Math.round((haversine(last, rec) / dt) * 3.6);
    }
    this.vehicles.set(id, rec);
    return rec;
  }

  removeVehicle(id) { return this.vehicles.delete(String(id)); }

  listVehicles({ emergencyOnly = false } = {}) {
    const now = Date.now();
    const out = [];
    for (const [id, v] of this.vehicles) {
      const age = now - Date.parse(v.lastSeen);
      if (age > VEHICLE_EXPIRE_MS) { this.vehicles.delete(id); continue; }
      if (emergencyOnly && !EMERGENCY_TYPES.has(v.type)) continue;
      out.push({ ...v, stale: age > VEHICLE_STALE_MS, ageSec: Math.round(age / 1000), track: undefined });
    }
    return out;
  }

  // ---------- derived entities ----------
  road(cameraId) {
    const cam = this.cameras.find((c) => c.id === cameraId);
    const r = this.roads[cameraId] || null;
    const geometry = r && r.geometry ? (clipPolylineToRadius(r.geometry, cam, ROAD_HALF_LENGTH_M) || r.geometry) : null;
    const seg = this.pipeline.get(cameraId);
    return {
      id: `road-${cameraId}`,
      entityType: 'road',
      name: (r && r.name) || null,
      displayName: (r && r.name) ? r.name : `${cam.name} (unnamed road)`,
      osmId: r ? r.osmId : null,
      highway: r ? r.highway : null,
      lanes: r ? r.lanes : null,
      oneway: r ? r.oneway : null,
      maxspeedKmh: r ? r.maxspeedKmh : null,
      geometry,
      lat: cam.lat,
      lng: cam.lng,
      cameraIds: [cameraId],
      geometrySource: r ? r.source : null,
      state: seg ? {
        congestionScore: seg.score,
        congestionLevel: seg.congestionLevel,
        density: seg.density,
        vehicleCount: seg.vehicleCount,
        confidence: seg.confidence,
        timestamp: seg.timestamp,
        stale: seg.stale,
        provenance: seg.provenance,
      } : null,
    };
  }

  roads_() { return this.cameras.map((c) => this.road(c.id)); }

  intersection(cameraId) {
    const cam = this.cameras.find((c) => c.id === cameraId);
    const r = this.roads[cameraId];
    return {
      id: `int-${cameraId}`,
      entityType: 'intersection',
      name: cam.name,
      lat: (r && r.snapped && r.snapped.lat) || cam.lat,
      lng: (r && r.snapped && r.snapped.lng) || cam.lng,
      cameraId,
      place: this.places[cameraId] || null,
      roadIds: [`road-${cameraId}`],
      // No traffic-signal controller integration exists in this deployment.
      controller: this._controller(),
    };
  }

  intersections() { return this.cameras.map((c) => this.intersection(c.id)); }

  camera(cameraId) {
    const cam = this.cameras.find((c) => c.id === cameraId);
    if (!cam) return null;
    const feed = this.cameraFeeds[cameraId] || {};
    const seg = this.pipeline.get(cameraId);
    const reg = this.registry ? this.registry.view(cam, {}) : null;
    return {
      ...cam,
      entityType: 'camera',
      place: this.places[cameraId] || null,
      feed: {
        provenance: feed.provenance || 'none',
        lastFrameAt: feed.lastFrameAt || null,
        lastError: feed.lastError || null,
        status: !feed.lastFrameAt ? 'no-data' : (Date.now() - Date.parse(feed.lastFrameAt) > 5 * 60 * 1000 ? 'stale' : 'reporting'),
      },
      lastObservation: seg ? { vehicleCount: seg.vehicleCount, score: seg.score, timestamp: seg.timestamp } : null,
      status: reg ? reg.status : 'UNKNOWN',
      sourceType: reg ? reg.sourceType : null,
      model: reg ? reg.model : null,
      lastSeen: reg ? reg.lastSeen : null,
      health: reg ? reg.health : null,
      streamUrl: undefined,
    };
  }

  lanes(cameraId) {
    const seg = this.pipeline.get(cameraId);
    const cam = this.cameras.find((c) => c.id === cameraId);
    return {
      junctionId: cameraId,
      name: cam.name,
      zoneCalibration: seg ? ((seg.sourceChain.find((x) => x.stage === 'lane-occupancy') || {}).zones || 'default (uncalibrated)') : 'default (uncalibrated)',
      lanes: seg ? seg.laneOccupancy.map((l) => ({
        id: `${cameraId}-${l.id}`,
        laneId: l.id,
        entityType: 'lane',
        direction: l.direction,
        occupancy: l.occupancy,
        state: l.occupancy == null ? 'unknown' : l.occupancy >= 0.85 ? 'saturated' : 'open',
        suggested: l.occupancy != null && l.occupancy < 0.5,
      })) : [],
      updatedAt: seg ? seg.timestamp : null,
      provenance: seg ? seg.provenance : 'none',
    };
  }

  incidents() {
    return this.events.list({}).filter((e) => e.status !== 'resolved' && (e.family === 'incident' || e.family === 'hazard'));
  }

  // ---------- queries ----------
  setWeatherSource(fn) { this.weatherSource = fn; }

  setTransitSource(fn) { this.transitSource = fn; }

  setSignalInfo(fn) { this.signalInfo = fn; }

  _controller() {
    const i = this.signalInfo ? this.signalInfo() : null;
    if (!i || !i.integrated) return { integrated: false, type: i ? i.type : null, note: 'No signal-controller API configured; plans are recommended/simulated only, never actuated.' };
    return { integrated: true, type: i.type, note: 'Plans are EXECUTED only after controller confirmation.' };
  }

  snapshot() {
    const roads = this.roads_();
    const observed = roads.filter((r) => r.state && !r.state.stale);
    return {
      timestamp: new Date().toISOString(),
      roads,
      intersections: this.intersections(),
      lanes: this.cameras.map((c) => this.lanes(c.id)),
      cameras: this.cameras.map((c) => this.camera(c.id)),
      vehicles: this.listVehicles(),
      emergencyVehicles: this.listVehicles({ emergencyOnly: true }),
      incidents: this.incidents(),
      events: this.events.list({}).filter((e) => e.status !== 'resolved'),
      hospitals: this.hospitals.data || [],
      infrastructure: {
        cameras: this.cameras.length,
        signalControllers: this._controller().integrated ? [this._controller()] : [],
        note: this._controller().integrated ? 'Signal controller integrated: EXECUTED only on controller confirmation.' : 'No traffic-signal controller integration; corridor and signal actions are recommendation/simulation only.',
      },
      corridors: this.corridorsRef(),
      weather: this.weatherSource ? this.weatherSource() : { available: false, message: 'Weather data unavailable' },
      transit: this.transitSource ? this.transitSource() : { available: false, message: 'Public transport data unavailable' },
      dataState: this.dataState(observed.length, roads.length),
      sources: {
        roads: Object.values(this.roads).some((r) => r && r.source === 'openstreetmap') ? 'OpenStreetMap (ODbL)' : 'OSRM nearest / none',
        hospitals: this.hospitals.data && this.hospitals.data.length ? 'OpenStreetMap (ODbL)' : 'unavailable',
      },
    };
  }

  dataState(observed, total) {
    const feeds = Object.values(this.cameraFeeds);
    const provenances = [...new Set(feeds.map((f) => f.provenance).filter(Boolean))];
    return {
      observedSegments: observed,
      totalSegments: total,
      coverage: total ? Math.round((observed / total) * 100) / 100 : 0,
      provenance: provenances.length ? provenances : ['none'],
      live: provenances.includes('live'),
      label: !observed ? 'No live data available' : provenances.includes('live') ? 'LIVE' : 'REPLAY',
    };
  }

  allEntities() {
    return [
      ...this.roads_(),
      ...this.intersections(),
      ...this.cameras.map((c) => this.camera(c.id)),
      ...this.cameras.flatMap((c) => this.lanes(c.id).lanes.map((l) => ({ ...l, lat: c.lat, lng: c.lng, cameraId: c.id }))),
      ...this.listVehicles(),
      ...this.events.list({}).filter((e) => e.status !== 'resolved').map((e) => ({ ...e, id: e.eventId, entityType: 'event', lat: e.latitude, lng: e.longitude })),
      ...(this.hospitals.data || []).map((h) => ({ ...h, entityType: 'hospital' })),
    ];
  }

  entity(id) {
    return this.allEntities().find((e) => e.id === id || e.eventId === id) || null;
  }

  nearby(lat, lng, radiusM = 500, types = null) {
    const p = { lat: Number(lat), lng: Number(lng) };
    return this.allEntities()
      .filter((e) => e.lat != null && e.lng != null)
      .filter((e) => !types || types.includes(e.entityType))
      .map((e) => ({ ...e, distanceM: Math.round(haversine(p, e)) }))
      .filter((e) => e.distanceM <= radiusM)
      .sort((a, b) => a.distanceM - b.distanceM);
  }

  /** Roads within reach of an event (geometry distance when known, else camera distance). */
  affectedRoads(eventId, radiusM = 400) {
    const evt = this.events.get(eventId);
    if (!evt) return null;
    const p = { lat: evt.latitude, lng: evt.longitude };
    return this.roads_()
      .map((r) => {
        const d = r.geometry ? pointToPolyline(p, r.geometry).distance : haversine(p, r);
        return { ...r, distanceM: Math.round(d) };
      })
      .filter((r) => r.distanceM <= radiusM)
      .sort((a, b) => a.distanceM - b.distanceM);
  }

  incidentRelationships(eventId) {
    const evt = this.events.get(eventId);
    if (!evt) return null;
    const p = { lat: evt.latitude, lng: evt.longitude };
    return {
      event: evt,
      members: this.events.members(eventId),
      linkedEvents: (evt.crossLinks || []).map((id) => this.events.get(id)).filter(Boolean),
      affectedRoads: this.affectedRoads(eventId),
      cameras: this.nearby(p.lat, p.lng, 500, ['camera']),
      vehicles: this.nearby(p.lat, p.lng, 1000, ['vehicle']),
      hospitals: this.nearby(p.lat, p.lng, 3000, ['hospital']).slice(0, 3),
      corridors: this.corridorsRef().filter((c) => (c.route && c.route.geometry) &&
        pointToPolyline(p, c.route.geometry.coordinates.map((x) => ({ lat: x[1], lng: x[0] }))).distance < 300),
    };
  }
}

module.exports = { WorldModel, EMERGENCY_TYPES };
