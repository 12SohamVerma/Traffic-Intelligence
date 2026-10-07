/**
 * Strategy-aware routing on top of OSRM alternatives.
 * Strategies: fastest | shortest | low-congestion | safest | emergency | alternate
 *
 * Route cost = OSRM free-flow duration + Σ BPR delay on monitored roads the route traverses,
 * using the forecast at the time the vehicle reaches each road when a forecast exists.
 */
const axios = require('axios');
const { haversine, pointToPolyline, fromGeoJsonLine, polylineLength } = require('./geo');
const { bprDelaySec, freeSpeed } = require('./root_cause');

const OSRM_BASE = process.env.OSRM_BASE || 'https://router.project-osrm.org';
const STRATEGIES = ['fastest', 'shortest', 'low-congestion', 'safest', 'emergency', 'alternate'];
const TRAVERSE_M = 60;
const OBSERVED_LENGTH_M = 300;
const EMERGENCY_DELAY_FACTOR = 0.5; // assumption: emergency vehicles bypass ~half of queue delay

async function osrmRoute(points, profile, alternatives) {
  const coords = points.map((p) => `${p.lng},${p.lat}`).join(';');
  const url = `${OSRM_BASE}/route/v1/${profile}/${coords}?alternatives=${alternatives ? 'true' : 'false'}&overview=full&geometries=geojson&steps=false`;
  const res = await axios.get(url, { timeout: 20000 });
  if (res.data.code !== 'Ok' || !res.data.routes || !res.data.routes.length) return [];
  return res.data.routes;
}

/**
 * OSRM alternatives; when OSRM offers fewer than two, add real road-network detours through
 * via points offset to either side of the trip midpoint (still OSRM routes, never synthetic lines).
 */
async function osrmAlternatives(from, to, profile = 'driving') {
  let routes = await osrmRoute([from, to], profile, true);
  if (!routes.length) {
    const err = new Error('Route not found');
    err.statusCode = 404;
    throw err;
  }
  if (routes.length < 2) {
    const mid = { lat: (from.lat + to.lat) / 2, lng: (from.lng + to.lng) / 2 };
    const dLat = to.lat - from.lat;
    const dLng = to.lng - from.lng;
    const offsets = [0.3, -0.3];
    const vias = await Promise.all(offsets.map((k) =>
      osrmRoute([from, { lat: mid.lat - dLng * k, lng: mid.lng + dLat * k }, to], profile, false).catch(() => [])));
    vias.forEach((r) => {
      const v = r[0];
      if (!v) return;
      const dup = routes.some((x) => Math.abs(x.distance - v.distance) < 50);
      if (!dup && v.duration < routes[0].duration * 1.8) routes.push({ ...v, via: true });
    });
  }
  return routes.slice(0, 4);
}

function nearestHorizon(etaMin) {
  return [5, 15, 30, 60].find((h) => h >= etaMin) || 60;
}

class RoutingEngine {
  constructor({ world, pipeline, events, predictions }) {
    this.world = world;
    this.pipeline = pipeline;
    this.events = events;
    this.predictions = predictions;
  }

  async evaluate(route, label) {
    const line = fromGeoJsonLine(route.geometry.coordinates);
    const total = polylineLength(line) || route.distance;
    const traversed = [];
    for (const cam of this.world.cameras) {
      const hit = pointToPolyline(cam, line);
      if (hit.distance > TRAVERSE_M) continue;
      const seg = this.pipeline.get(cam.id);
      const road = this.world.road(cam.id);
      const etaMin = (route.duration * (hit.along / total)) / 60;
      const item = { cameraId: cam.id, road: road.displayName, etaMin: Math.round(etaMin * 10) / 10, observed: !!(seg && !seg.stale) };
      if (seg && !seg.stale) {
        const speed = freeSpeed(road);
        item.currentScore = seg.score;
        item.level = seg.congestionLevel;
        item.confidence = seg.confidence;
        item.provenance = seg.provenance;
        item.currentDelaySec = Math.round(bprDelaySec(OBSERVED_LENGTH_M, Math.min(1.2, seg.density), speed));
        item.predictedDelaySec = item.currentDelaySec;
        item.persons = seg.persons;
        if (this.predictions) {
          const h = nearestHorizon(etaMin);
          const pred = await this.predictions.predict(`seg-${cam.id}`, [h]);
          const ph = pred.horizons && pred.horizons[0];
          if (ph && ph.available) {
            item.predictedScore = ph.value;
            item.predictedAtHorizonMin = h;
            item.predictedDelaySec = Math.round(bprDelaySec(OBSERVED_LENGTH_M, Math.min(1.2, ph.value), speed));
          }
        }
      }
      traversed.push(item);
    }

    const hazards = [];
    let blocked = false;
    this.events.list({}).filter((e) => e.status !== 'resolved').forEach((e) => {
      const d = pointToPolyline({ lat: e.latitude, lng: e.longitude }, line).distance;
      if (d > 50) return;
      if ((e.memberTypes || [e.type]).includes('road_closure')) blocked = true;
      if (['incident', 'hazard'].includes(e.family)) hazards.push({ eventId: e.eventId, type: e.type, severity: e.severity, distanceM: Math.round(d) });
    });

    const observed = traversed.filter((t) => t.observed);
    const currentDelay = observed.reduce((s, t) => s + t.currentDelaySec, 0);
    const predictedDelay = observed.reduce((s, t) => s + t.predictedDelaySec, 0);
    const sevW = { info: 0, low: 1, medium: 2, high: 3, critical: 4 };
    const safetyRisk = hazards.reduce((s, h) => s + (sevW[h.severity] || 1), 0) +
      observed.filter((t) => (t.persons || 0) >= 6).length * 0.5 +
      observed.filter((t) => t.level === 'severe').length * 0.3;

    return {
      label,
      source: route.via ? 'osrm-via-detour' : 'osrm',
      distanceKm: Math.round(route.distance / 10) / 100,
      freeFlowMin: Math.round(route.duration / 6) / 10,
      currentDelayMin: Math.round(currentDelay / 6) / 10,
      predictedDelayMin: Math.round(predictedDelay / 6) / 10,
      predictedDurationMin: Math.round((route.duration + predictedDelay) / 6) / 10,
      emergencyDurationMin: Math.round((route.duration + predictedDelay * EMERGENCY_DELAY_FACTOR) / 6) / 10,
      congestionExposure: Math.round(observed.reduce((s, t) => s + (t.predictedScore ?? t.currentScore), 0) * 100) / 100,
      safetyRisk: Math.round(safetyRisk * 10) / 10,
      blocked,
      hazards,
      monitoredRoads: traversed,
      observedRoads: observed.length,
      geometry: route.geometry,
    };
  }

  rank(cands, strategy) {
    const open = cands.filter((c) => !c.blocked);
    const pool = open.length ? open : cands;
    const by = (f) => pool.slice().sort((a, b) => f(a) - f(b) || a.predictedDurationMin - b.predictedDurationMin);
    switch (strategy) {
      case 'shortest': return by((c) => c.distanceKm);
      case 'low-congestion': return by((c) => c.congestionExposure);
      case 'safest': return by((c) => c.safetyRisk);
      case 'emergency': return by((c) => c.emergencyDurationMin);
      case 'alternate': {
        const fastest = by((c) => c.predictedDurationMin);
        return fastest.length > 1 ? [fastest[1], fastest[0], ...fastest.slice(2)] : fastest;
      }
      case 'fastest':
      default: return by((c) => c.predictedDurationMin);
    }
  }

  reasoning(strategy, ranked, all) {
    const sel = ranked[0];
    const anyObserved = all.some((c) => c.observedRoads > 0);
    const lines = [];
    if (all.length === 1) lines.push('OSRM returned a single route; no alternatives to compare.');
    if (!anyObserved) lines.push('No live congestion data on candidate routes; ranked by OSRM travel time and distance only.');
    const blocked = all.filter((c) => c.blocked);
    if (blocked.length) lines.push(`${blocked.map((c) => `Route ${c.label}`).join(', ')} excluded: reported road closure on route.`);
    ranked.slice(1).forEach((o) => {
      const dDelay = Math.round((o.predictedDelayMin - sel.predictedDelayMin) * 10) / 10;
      const worst = o.monitoredRoads.filter((t) => t.observed).sort((a, b) => (b.predictedDelaySec || 0) - (a.predictedDelaySec || 0))[0];
      if (strategy === 'alternate') {
        if (o === ranked[1]) lines.push(`Route ${sel.label} is the best alternative to the fastest route (Route ${o.label}, ${o.predictedDurationMin} min vs ${sel.predictedDurationMin} min).`);
      } else if (strategy === 'shortest') {
        lines.push(`Route ${sel.label} is ${Math.round((o.distanceKm - sel.distanceKm) * 100) / 100} km shorter than Route ${o.label}.`);
      } else if (strategy === 'safest' && o.safetyRisk > sel.safetyRisk) {
        lines.push(`Route ${o.label} has higher safety risk (${o.safetyRisk} vs ${sel.safetyRisk}: ${o.hazards.length} hazard/incident event(s) on route).`);
      } else if (dDelay > 0 && worst) {
        lines.push(`Route ${sel.label} selected because Route ${o.label} is predicted to gain ${dDelay} more minutes of delay (worst: ${worst.road}, ${worst.level}).`);
      } else {
        lines.push(`Route ${sel.label}: ${sel.predictedDurationMin} min predicted vs Route ${o.label}: ${o.predictedDurationMin} min.`);
      }
    });
    if (strategy === 'emergency') lines.push(`Emergency ranking assumes the vehicle bypasses ${Math.round(EMERGENCY_DELAY_FACTOR * 100)}% of queue delay.`);
    return lines;
  }

  async plan(from, to, strategy = 'fastest', profile = 'driving') {
    if (!STRATEGIES.includes(strategy)) {
      const err = new Error(`strategy must be one of ${STRATEGIES.join(', ')}`);
      err.statusCode = 400;
      throw err;
    }
    const routes = await osrmAlternatives(from, to, profile);
    const labels = 'ABCD';
    const cands = [];
    for (let i = 0; i < routes.length; i++) cands.push(await this.evaluate(routes[i], labels[i]));
    const ranked = this.rank(cands, strategy);
    return {
      strategy,
      from,
      to,
      selected: ranked[0],
      candidates: cands,
      ranking: ranked.map((c) => c.label),
      reasoning: this.reasoning(strategy, ranked, cands),
      method: 'OSRM alternatives + BPR delay on monitored roads (forecast at ETA when available)',
      generatedAt: new Date().toISOString(),
    };
  }
}

module.exports = { RoutingEngine, STRATEGIES, osrmAlternatives, haversine };
