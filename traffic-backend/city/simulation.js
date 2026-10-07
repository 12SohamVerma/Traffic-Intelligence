/**
 * Deterministic what-if simulation over the observed road network.
 *
 * Each monitored road i has demand D_i (observed PCU in view) and capacity C_i (jam PCU in view).
 * Travel time per 300 m link: t_i = t0_i · (1 + 0.15 · (D_i/C_i)^4)          (BPR)
 * Metrics:
 *   meanVC                mean D/C over open roads
 *   roadsOverCapacity     count with D/C ≥ 1
 *   travelTimeIndex       Σ t_i / Σ t0_i
 *   delayIndexPcuSec      Σ D_i · (t_i − t0_i)   (vehicle-seconds per 300 m of monitored road)
 * Incident capacity factors: HCM 2010 Exhibit 10-17 (proportion of capacity available).
 * No randomness: identical inputs always produce identical outputs.
 */
const { haversine } = require('./geo');
const { freeSpeed } = require('./root_cause');

const LINK_M = 300;
const DIVERSION_RADIUS_M = 1500;
const BASE_GREEN_RATIO = 0.45;
const HCM_INCIDENT = {
  // lanes per direction -> [one lane blocked, two lanes blocked, three lanes blocked]
  1: [0, 0, 0],
  2: [0.35, 0, 0],
  3: [0.49, 0.17, 0],
  4: [0.58, 0.25, 0.13],
  5: [0.65, 0.40, 0.20],
};
const SCENARIOS = ['close_road', 'incident', 'surge', 'signal_strategy', 'diversion', 'ambulance', 'weather'];

function round(x, d = 2) { const k = 10 ** d; return Math.round(x * k) / k; }

class SimulationEngine {
  constructor({ world, pipeline, corridors }) {
    this.world = world;
    this.pipeline = pipeline;
    this.corridors = corridors;
  }

  baseline(override) {
    if (Array.isArray(override) && override.length) {
      return {
        provenance: 'operator-supplied',
        links: override.map((o) => {
          const cam = this.world.cameras.find((c) => c.id === o.cameraId);
          if (!cam) throw Object.assign(new Error(`unknown cameraId ${o.cameraId}`), { statusCode: 400 });
          const road = this.world.road(cam.id);
          const capacity = Number(o.capacityPcu) || 16;
          return this._link(cam, road, Number(o.pcu) || 0, capacity, Number(o.lanes) || road.lanes || 2);
        }),
      };
    }
    const links = this.world.cameras
      .map((cam) => ({ cam, seg: this.pipeline.get(cam.id) }))
      .filter((x) => x.seg && !x.seg.stale)
      .map(({ cam, seg }) => this._link(cam, this.world.road(cam.id), seg.pcu, seg.capacity.capacityPcu, seg.capacity.lanes));
    return { provenance: [...new Set(links.map((l) => l.provenance))].join(',') || 'none', links };
  }

  _link(cam, road, demand, capacity, lanes) {
    const seg = this.pipeline.get(cam.id);
    return {
      cameraId: cam.id,
      road: road.displayName,
      lat: cam.lat,
      lng: cam.lng,
      lanes,
      oneway: !!road.oneway,
      demand,
      capacity,
      freeSpeedKmh: freeSpeed(road),
      open: true,
      provenance: seg ? seg.provenance : 'operator-supplied',
    };
  }

  metrics(links) {
    const open = links.filter((l) => l.open && l.capacity > 0);
    const per = links.map((l) => {
      const t0 = (LINK_M / 1000) / l.freeSpeedKmh * 3600;
      if (!l.open || l.capacity <= 0) return { cameraId: l.cameraId, road: l.road, open: false, demand: round(l.demand, 1), capacity: round(l.capacity, 1), vc: null, travelTimeSec: null, freeFlowSec: round(t0, 1) };
      const vc = l.demand / l.capacity;
      const t = t0 * (1 + 0.15 * vc ** 4);
      return { cameraId: l.cameraId, road: l.road, open: true, demand: round(l.demand, 1), capacity: round(l.capacity, 1), vc: round(vc), travelTimeSec: round(t, 1), freeFlowSec: round(t0, 1), delayPcuSec: round(l.demand * (t - t0), 1) };
    });
    const o = per.filter((p) => p.open);
    const sumT = o.reduce((s, p) => s + p.travelTimeSec, 0);
    const sumT0 = o.reduce((s, p) => s + p.freeFlowSec, 0);
    return {
      roads: per,
      summary: {
        openRoads: open.length,
        closedRoads: links.length - open.length,
        meanVC: o.length ? round(o.reduce((s, p) => s + p.vc, 0) / o.length) : null,
        roadsOverCapacity: o.filter((p) => p.vc >= 1).length,
        travelTimeIndex: sumT0 ? round(sumT / sumT0, 3) : null,
        delayIndexPcuSec: round(o.reduce((s, p) => s + p.delayPcuSec, 0), 1),
      },
    };
  }

  _redistribute(links, from, amount) {
    const targets = links
      .filter((l) => l !== from && l.open && l.capacity > 0)
      .map((l) => ({ l, d: haversine(from, l) }))
      .filter((x) => x.d <= DIVERSION_RADIUS_M);
    const w = targets.reduce((s, t) => s + 1 / Math.max(50, t.d), 0);
    targets.forEach((t) => { t.l.demand += amount * (1 / Math.max(50, t.d)) / w; });
    return { divertedTo: targets.map((t) => t.l.cameraId), unassignedPcu: targets.length ? 0 : round(amount, 1) };
  }

  async run(scenario, { baselineOverride } = {}) {
    if (!scenario || !SCENARIOS.includes(scenario.type)) {
      throw Object.assign(new Error(`scenario.type must be one of ${SCENARIOS.join(', ')}`), { statusCode: 400 });
    }
    const p = scenario.params || {};

    if (scenario.type === 'ambulance') {
      if (!this.corridors) throw Object.assign(new Error('corridor service unavailable'), { statusCode: 503 });
      const dry = await this.corridors.dryRun(p);
      return {
        scenario,
        kind: 'emergency-corridor',
        baseline: { etaSec: dry.simulation.baselineEtaSec, description: 'ambulance in normal traffic' },
        result: { etaSec: dry.simulation.corridorEtaSec, description: 'with green-corridor pre-clearing (recommendation)' },
        delta: { timeSavedSec: dry.simulation.timeSavedSec },
        detail: dry,
        method: dry.simulation.method,
        generatedAt: new Date().toISOString(),
      };
    }

    return this.runNetwork(scenario, { baselineOverride });
  }

  /** Synchronous network scenarios (everything except 'ambulance'). */
  runNetwork(scenario, { baselineOverride } = {}) {
    const p = scenario.params || {};
    const base = this.baseline(baselineOverride);
    if (!base.links.length) {
      throw Object.assign(new Error('No live data available — no observed roads to simulate. Supply baselineOverride to run on declared inputs.'), { statusCode: 409 });
    }
    const baseMetrics = this.metrics(base.links);
    const links = base.links.map((l) => ({ ...l }));
    const find = (id) => {
      const l = links.find((x) => x.cameraId === id);
      if (!l) throw Object.assign(new Error(`road for ${id} is not observed / unknown`), { statusCode: 400 });
      return l;
    };
    const notes = [];

    switch (scenario.type) {
      case 'close_road': {
        const l = find(p.cameraId);
        const r = this._redistribute(links, l, l.demand);
        l.open = false;
        notes.push(`Closed ${l.road}; ${round(l.demand, 1)} PCU redistributed by inverse distance to ${r.divertedTo.length} road(s) within ${DIVERSION_RADIUS_M} m.`);
        if (r.unassignedPcu) notes.push(`${r.unassignedPcu} PCU could not be reassigned (no open monitored road nearby).`);
        break;
      }
      case 'incident': {
        const l = find(p.cameraId);
        const blocked = Math.max(1, Math.min(3, Number(p.lanesBlocked) || 1));
        const perDir = Math.max(1, Math.min(5, l.oneway ? l.lanes : Math.ceil(l.lanes / 2)));
        const factor = (HCM_INCIDENT[perDir] || HCM_INCIDENT[5])[blocked - 1];
        l.capacity *= factor;
        notes.push(`${blocked} of ${perDir} lane(s) per direction blocked on ${l.road}: capacity × ${factor} (HCM Exh. 10-17).`);
        if (factor === 0) { l.open = false; this._redistribute(links, l, l.demand); notes.push('Road fully blocked; demand redistributed.'); }
        break;
      }
      case 'surge': {
        const pct = Number(p.percent);
        if (!Number.isFinite(pct)) throw Object.assign(new Error('params.percent required'), { statusCode: 400 });
        const targets = p.cameraId ? [find(p.cameraId)] : links;
        targets.forEach((l) => { l.demand *= 1 + pct / 100; });
        notes.push(`Demand × ${1 + pct / 100} on ${p.cameraId ? targets[0].road : 'all observed roads'}.`);
        break;
      }
      case 'signal_strategy': {
        const l = find(p.cameraId);
        const g = Number(p.greenRatio);
        if (!(g > 0 && g < 1)) throw Object.assign(new Error('params.greenRatio must be between 0 and 1'), { statusCode: 400 });
        l.capacity *= g / BASE_GREEN_RATIO;
        notes.push(`Green ratio ${BASE_GREEN_RATIO} → ${g} on ${l.road}: approach capacity × ${round(g / BASE_GREEN_RATIO)}. Cross-street effect not modelled (not observed). Recommendation only — no controller integration.`);
        break;
      }
      case 'diversion': {
        const from = find(p.fromCameraId);
        const to = find(p.toCameraId);
        const share = Math.max(0, Math.min(1, Number(p.share)));
        const moved = from.demand * share;
        from.demand -= moved;
        to.demand += moved;
        notes.push(`${Math.round(share * 100)}% of demand (${round(moved, 1)} PCU) diverted from ${from.road} to ${to.road}.`);
        break;
      }
      case 'weather': {
        // explicit factor (what-if) or the current provider-derived estimate
        let f = Number(p.capacityFactor);
        let src = 'operator-supplied capacity factor';
        if (!Number.isFinite(f)) {
          const w = this.weather ? this.weather() : null;
          if (!w || !w.available || !w.impact) throw Object.assign(new Error('Weather data unavailable — supply params.capacityFactor for a what-if'), { statusCode: 409 });
          f = w.impact.capacityFactor;
          src = `current weather (${w.provider}, ${w.observedAt}): ${w.impact.reasons.join(', ') || 'no adverse conditions'}`;
        }
        f = Math.max(0.5, Math.min(1, f));
        links.forEach((l) => { l.capacity *= f; });
        notes.push(`All observed roads: capacity × ${f} from ${src} (approximate HCM weather adjustment).`);
        break;
      }
      default: break;
    }

    const res = this.metrics(links);
    const d = (k) => (baseMetrics.summary[k] == null || res.summary[k] == null ? null : round(res.summary[k] - baseMetrics.summary[k], 3));
    return {
      scenario,
      kind: 'network',
      provenance: base.provenance,
      baseline: baseMetrics,
      result: res,
      delta: {
        meanVC: d('meanVC'),
        roadsOverCapacity: d('roadsOverCapacity'),
        travelTimeIndex: d('travelTimeIndex'),
        delayIndexPcuSec: d('delayIndexPcuSec'),
      },
      notes,
      method: 'Static BPR link model over observed roads; demand = observed PCU in view, capacity = jam PCU in view',
      generatedAt: new Date().toISOString(),
    };
  }
}

module.exports = { SimulationEngine, SCENARIOS, HCM_INCIDENT };
