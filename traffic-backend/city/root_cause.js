/**
 * Root-cause engine: "WHY is this road congested?"
 * Every candidate cause fires only on concrete evidence from the world model; nothing is assumed.
 * Delay estimate uses the BPR link-performance function t = t0 · (1 + 0.15 · (v/c)^4).
 */
const { haversine, pointToPolyline } = require('./geo');

const FREE_SPEED_KMH = { motorway: 80, trunk: 60, primary: 50, secondary: 40, tertiary: 35, unclassified: 30, residential: 25, living_street: 15 };
const SIGNIFICANT_SCORE = 0.3;

function freeSpeed(road) {
  if (road && road.maxspeedKmh) return road.maxspeedKmh;
  const cls = road && road.highway ? String(road.highway).replace('_link', '') : null;
  return FREE_SPEED_KMH[cls] || 40;
}

/** Extra seconds to traverse `lengthM` at volume/capacity ratio vc (BPR). */
function bprDelaySec(lengthM, vc, speedKmh) {
  const t0 = (lengthM / 1000) / speedKmh * 3600;
  return t0 * 0.15 * Math.pow(Math.max(0, vc), 4);
}

const ACTIONS = {
  reported_incident: [
    { action: 'verify_and_clear_incident', text: 'Dispatch field unit to verify and clear the reported incident' },
    { action: 'publish_diversion', text: 'Publish diversion advisory to alternate roads' },
  ],
  hazard_on_road: [
    { action: 'hazard_warning', text: 'Broadcast hazard warning to drivers approaching this road' },
    { action: 'dispatch_hazard_response', text: 'Dispatch animal-control / hazard response unit' },
  ],
  lane_blockage: [
    { action: 'verify_lane_blockage', text: 'Verify blocked lane on CCTV and dispatch clearance if confirmed' },
  ],
  demand_surge: [
    { action: 'signal_timing_review', text: 'Review green split for this approach (recommendation — no controller integration)' },
    { action: 'route_advisory', text: 'Issue route advisory to spread demand to parallel roads' },
  ],
  capacity_constraint: [
    { action: 'route_advisory', text: 'Advise alternate routes — road is near capacity for its lane count' },
  ],
  upstream_spillback: [
    { action: 'coordinate_upstream', text: 'Coordinate with the congested neighbouring intersection to meter inflow' },
  ],
  pedestrian_activity: [
    { action: 'pedestrian_management', text: 'Deploy pedestrian marshal / review crossing phase' },
  ],
  emergency_operation: [
    { action: 'monitor_corridor_impact', text: 'Monitor cross-traffic impact of the active emergency corridor' },
  ],
  vehicle_slowdown: [
    { action: 'verify_slowdown', text: 'Verify the slowdown on CCTV and check for a blockage downstream' },
    { action: 'route_advisory', text: 'Advise alternate routes while vehicles are moving below half of free-flow speed' },
  ],
  adverse_weather: [
    { action: 'weather_advisory', text: 'Issue a weather advisory (reduced speed, longer headways) for affected roads' },
    { action: 'extend_clearance', text: 'Consider longer all-red / clearance intervals while visibility or grip is reduced (recommendation)' },
  ],
  unexplained_high_density: [
    { action: 'verify_on_cctv', text: 'Verify conditions on CCTV — high density without an identified cause' },
  ],
};

class RootCauseEngine {
  constructor({ world, pipeline, events, predictions, corridors }) {
    this.world = world;
    this.pipeline = pipeline;
    this.events = events;
    this.predictions = predictions;
    this.corridors = corridors;
  }

  async explainSegment(cameraId) {
    const cam = this.world.cameras.find((c) => c.id === cameraId);
    if (!cam) return null;
    const seg = this.pipeline.get(cameraId);
    const road = this.world.road(cameraId);
    const base = {
      target: { kind: 'road', id: road.id, name: road.displayName, cameraId },
      generatedAt: new Date().toISOString(),
    };
    if (!seg) {
      return { ...base, significant: false, dataAvailable: false, primaryCause: null, contributingCauses: [], evidence: [], confidence: 0, explanation: 'No live data available', recommendedActions: [], affectedEntities: [road.id], predictedImpact: null };
    }

    const p = { lat: cam.lat, lng: cam.lng };
    const causes = [];
    const ev = (label, value, ref) => ({ label, value, ref: ref || null });

    // 1-2. incidents / hazards near the road
    this.events.list({}).filter((e) => e.status !== 'resolved').forEach((e) => {
      const d = road.geometry ? pointToPolyline({ lat: e.latitude, lng: e.longitude }, road.geometry).distance
        : haversine(p, { lat: e.latitude, lng: e.longitude });
      if (e.family === 'incident' && d <= 400) {
        causes.push({ cause: 'reported_incident', score: 0.9 * e.confidence, evidence: [ev(`${e.memberTypes ? e.memberTypes.join('+') : e.type} event`, `${Math.round(d)} m from road, confidence ${e.confidence}`, e.eventId)] });
      } else if (e.family === 'hazard' && d <= 300) {
        const what = (e.objects || []).map((o) => o.class).filter(Boolean).join(', ') || e.type;
        causes.push({ cause: 'hazard_on_road', score: 0.7 * e.confidence, evidence: [ev('Hazard detected', `${what} at ${Math.round(d)} m`, e.eventId)] });
      }
    });

    // 3. lane imbalance
    const occ = seg.laneOccupancy.map((l) => l.occupancy).filter((x) => x != null);
    if (occ.length >= 2) {
      const mx = Math.max(...occ);
      const mn = Math.min(...occ);
      if (mx >= 0.7 && mx - mn >= 0.5) {
        causes.push({ cause: 'lane_blockage', score: 0.6, evidence: [ev('Lane occupancy imbalance', seg.laneOccupancy.map((l) => `${l.id} ${Math.round((l.occupancy || 0) * 100)}%`).join(', '))] });
      }
    }

    // 4. demand surge vs baseline
    let surge = false;
    if (seg.baseline && seg.baseline.stdCount > 0) {
      const z = (seg.vehicleCount - seg.baseline.meanCount) / seg.baseline.stdCount;
      if (z >= 2) {
        surge = true;
        causes.push({ cause: 'demand_surge', score: Math.min(0.85, 0.5 + (z - 2) * 0.1), evidence: [ev('Vehicle count above baseline', `${seg.vehicleCount} vs mean ${seg.baseline.meanCount.toFixed(1)} (σ ${seg.baseline.stdCount.toFixed(1)}, z=${z.toFixed(1)}, n=${seg.baseline.samples})`)] });
      }
    }

    // 5. capacity constraint
    if (seg.density >= 0.6 && seg.capacity.lanes <= 2 && !surge) {
      causes.push({ cause: 'capacity_constraint', score: 0.5, evidence: [ev('Density vs lane capacity', `density ${seg.density} on ${seg.capacity.lanes} lane(s) (${seg.capacity.lanesSource})`)] });
    }

    // 6. spillback from neighbouring congested segments
    this.world.cameras.filter((c) => c.id !== cameraId).forEach((c) => {
      const n = this.pipeline.get(c.id);
      const d = haversine(p, c);
      if (n && !n.stale && d <= 800 && n.score >= 0.6) {
        causes.push({ cause: 'upstream_spillback', score: 0.4 * n.confidence, evidence: [ev('Neighbouring segment congested', `${this.world.road(c.id).displayName}: score ${n.score} at ${Math.round(d)} m`, `seg-${c.id}`)] });
      }
    });

    // 6b. tracked slowdown (only from real multi-frame speed estimates)
    if (seg.speed && seg.speed.status === 'ESTIMATED' && seg.speed.estimatedSpeed != null) {
      const free = freeSpeed(road);
      if (seg.speed.estimatedSpeed < 0.5 * free) {
        causes.push({ cause: 'vehicle_slowdown', score: Math.min(0.8, 0.5 * (1 - seg.speed.estimatedSpeed / free) + 0.3 * (seg.speed.speedConfidence || 0)), evidence: [ev('Tracked speed', `${seg.speed.estimatedSpeed} km/h vs free-flow ${free} km/h (${seg.speed.source}, confidence ${seg.speed.speedConfidence})`)] });
      }
    }

    // 7. pedestrians
    if (seg.persons >= 6) {
      causes.push({ cause: 'pedestrian_activity', score: 0.3, evidence: [ev('Pedestrians in frame', `${seg.persons} persons detected`)] });
    }

    // 8. active corridor through this road
    (this.corridors ? this.corridors.list() : []).filter((c) => ['APPROVED', 'ACTIVE'].includes(c.state)).forEach((c) => {
      const coords = c.route && c.route.geometry ? c.route.geometry.coordinates.map((x) => ({ lat: x[1], lng: x[0] })) : [];
      if (coords.length && pointToPolyline(p, coords).distance <= 200) {
        causes.push({ cause: 'emergency_operation', score: 0.35, evidence: [ev('Emergency corridor on this road', `${c.corridorId} (${c.state})`, c.corridorId)] });
      }
    });

    // 9. adverse weather (model-based current conditions; contributing factor, never invented)
    const w = this.weather ? this.weather() : null;
    if (w && w.available && w.impact && w.impact.adverse) {
      causes.push({ cause: 'adverse_weather', score: Math.min(0.45, 0.2 + (1 - w.impact.capacityFactor) * 1.5), evidence: [ev('Weather', `${w.impact.reasons.join(', ')} → capacity × ${w.impact.capacityFactor} (${w.provider}, ${w.observedAt}; estimate)`)] });
    }

    const significant = seg.score >= SIGNIFICANT_SCORE;
    causes.sort((a, b) => b.score - a.score);
    if (significant && !causes.length) {
      causes.push({ cause: 'unexplained_high_density', score: 0.3, evidence: [ev('High density', `score ${seg.score}, no incident/hazard/surge evidence`)] });
    }

    const primary = significant ? causes[0] : null;
    const contributing = causes.slice(significant ? 1 : 0).filter((c) => c.score >= 0.25);
    const prediction = this.predictions ? await this.predictions.predict(`seg-${cameraId}`, [15, 30]) : null;
    const speed = freeSpeed(road);
    const nowDelay = bprDelaySec(300, Math.min(1.2, seg.density), speed);
    const h30 = prediction && prediction.horizons.find((h) => h.horizonMin === 30 && h.available);

    const observedEvidence = [
      ev('Vehicles detected', `${seg.vehicleCount} (${Object.entries(seg.vehiclesByClass).map(([k, v]) => `${v} ${k}`).join(', ') || 'none'})`),
      ev('Density (PCU / jam capacity)', `${seg.pcu} / ${seg.capacity.capacityPcu} = ${seg.density}`),
      ev('Max lane occupancy', `${Math.round(seg.maxLaneOccupancy * 100)}% (default lane zones)`),
      ev('Congestion score', `${seg.score} (${seg.congestionLevel})`),
      ev('Observation', `${seg.provenance}, ${seg.ageSec}s old, confidence ${seg.confidence}`),
    ];

    const caveats = [];
    if (seg.provenance === 'replay') caveats.push('Observation is YOLO on recorded dataset frames (replay), not a live camera.');
    if (seg.stale) caveats.push('Observation is older than 5 minutes.');
    if (seg.confidence == null) caveats.push('No detections in the latest frame — measurement confidence unknown.');
    else if (seg.confidence < 0.4) caveats.push('Low measurement confidence.');

    const result = {
      ...base,
      significant,
      dataAvailable: true,
      congestion: { score: seg.score, level: seg.congestionLevel, density: seg.density, vehicleCount: seg.vehicleCount },
      primaryCause: primary ? { cause: primary.cause, score: Math.round(primary.score * 100) / 100, evidence: primary.evidence } : null,
      contributingCauses: contributing.map((c) => ({ cause: c.cause, score: Math.round(c.score * 100) / 100, evidence: c.evidence })),
      evidence: observedEvidence,
      confidence: seg.confidence == null ? null : primary ? Math.round(primary.score * seg.confidence * 100) / 100 : seg.confidence,
      affectedEntities: [road.id, `int-${cameraId}`, `${cameraId}`, ...seg.laneOccupancy.map((l) => `${cameraId}-${l.id}`)],
      predictedImpact: {
        currentDelaySecPer300m: Math.round(nowDelay),
        method: 'BPR t0·0.15·(v/c)^4 over 300 m at free speed ' + speed + ' km/h',
        forecast: prediction,
        delaySecPer300mAt30m: h30 ? Math.round(bprDelaySec(300, h30.value, speed)) : null,
      },
      recommendedActions: (primary ? [primary, ...contributing] : [])
        .flatMap((c) => (ACTIONS[c.cause] || []).map((a) => ({ ...a, forCause: c.cause, executionMode: 'recommendation', requiresOperatorApproval: true })))
        .filter((a, i, arr) => arr.findIndex((x) => x.action === a.action) === i),
      caveats,
      sourceChain: seg.sourceChain,
    };
    return result;
  }

  async explainEvent(eventId) {
    const e = this.events.get(eventId);
    if (!e) return null;
    const near = this.world.cameras
      .map((c) => ({ c, d: haversine(c, { lat: e.latitude, lng: e.longitude }) }))
      .sort((a, b) => a.d - b.d)[0];
    const segWhy = near && near.d <= 500 ? await this.explainSegment(near.c.id) : null;
    const members = this.events.members(eventId);
    return {
      target: { kind: 'event', id: eventId, type: e.type },
      generatedAt: new Date().toISOString(),
      significant: e.status !== 'resolved',
      dataAvailable: true,
      event: e,
      correlation: {
        sources: e.sources,
        memberTypes: e.memberTypes,
        members: members.map((m) => ({ eventId: m.eventId, type: m.type, source: m.source, confidence: m.confidence, timestamp: m.timestamp })),
        rule: `same family within ${process.env.EVENT_CORRELATION_RADIUS_M || 350} m and 15 min; confidence = noisy-OR over distinct sources`,
      },
      primaryCause: segWhy && segWhy.primaryCause ? segWhy.primaryCause : { cause: e.type, score: e.confidence, evidence: e.evidence.slice(0, 5).map((x) => ({ label: x.label || x.source, value: x.value, ref: x.fromEvent })) },
      contributingCauses: segWhy ? segWhy.contributingCauses : [],
      evidence: e.evidence,
      confidence: e.confidence,
      affectedEntities: (this.world.affectedRoads(eventId) || []).map((r) => r.id),
      predictedImpact: segWhy ? segWhy.predictedImpact : null,
      recommendedActions: segWhy ? segWhy.recommendedActions : [],
      caveats: segWhy ? segWhy.caveats : [],
    };
  }
}

module.exports = { RootCauseEngine, bprDelaySec, freeSpeed, FREE_SPEED_KMH };
