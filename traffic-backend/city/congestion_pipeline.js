/**
 * Congestion pipeline: YOLO detections -> vehicle count (PCU) -> density -> lane occupancy
 * -> congestion level, with confidence and a source chain for every number.
 *
 * Method (documented so every output can be audited):
 *   pcu        = Σ PCU(class)                          IRC:106-1990 equivalence factors
 *   capacity   = lanes × JAM_PCU_PER_KM_LANE × VIEW_LENGTH_M / 1000   (jam density in camera view)
 *   density    = pcu / capacity                         (k / k_jam, 0 = empty, 1 = jammed)
 *   occupancy  = Σ area(bbox ∩ lane zone) / area(lane zone), per lane, capped at 1
 *   score      = 0.6·density + 0.4·max(occupancy)    when lane zones available, else density
 * Speed is not observable from single frames, so it is reported as null.
 */

const PCU = { car: 1.0, motorbike: 0.5, motorcycle: 0.5, bicycle: 0.5, bus: 3.0, truck: 3.0 };
const VEHICLE_CLASSES = Object.keys(PCU);
const ANIMAL_CLASSES = ['bird', 'cat', 'dog', 'horse', 'sheep', 'cow', 'elephant', 'bear', 'zebra', 'giraffe'];

const JAM_PCU_PER_KM_LANE = Number(process.env.JAM_PCU_PER_KM_LANE) || 133; // ≈ 7.5 m headway at standstill
const VIEW_LENGTH_M = Number(process.env.CAMERA_VIEW_LENGTH_M) || 60;
const DEFAULT_LANES_BY_CLASS = { motorway: 6, trunk: 6, primary: 4, secondary: 4, tertiary: 2, unclassified: 2, residential: 2, living_street: 1 };
const MIN_DET_CONF = 0.25;
const CALIBRATION_MIN_SAMPLES = Number(process.env.CAPACITY_CALIBRATION_MIN_SAMPLES) || 30;
const HISTORY_MAX = 720;

// Uncalibrated default lane zones (normalised image coords) — same as ai_models/config.py DEFAULT_LANES.
const DEFAULT_LANE_ZONES = [
  { id: 'L1', direction: 'N', rect: [0.0, 0.2, 0.5, 0.8] },
  { id: 'L2', direction: 'S', rect: [0.5, 0.2, 1.0, 0.8] },
];

// FREE / LIGHT / MODERATE / HEAVY / SEVERE; null score → 'unknown' (rendered "No live data available")
const LEVELS = ['free', 'light', 'moderate', 'heavy', 'severe'];
const { polygonRectIntersectionArea, polygonArea } = require('./lane_calibration');

function levelLabel(score) {
  if (score == null || !Number.isFinite(Number(score))) return 'unknown';
  if (score < 0.2) return 'free';
  if (score < 0.4) return 'light';
  if (score < 0.6) return 'moderate';
  if (score < 0.8) return 'heavy';
  return 'severe';
}

function rectIntersectArea(a, b) {
  const w = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0]));
  const h = Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  return w * h;
}

function laneOccupancy(vehicleBoxesNorm, zones) {
  return zones.map((z) => {
    const area = (z.rect[2] - z.rect[0]) * (z.rect[3] - z.rect[1]);
    const covered = vehicleBoxesNorm.reduce((s, b) => s + rectIntersectArea(b, z.rect), 0);
    return { id: z.id, direction: z.direction, occupancy: area ? Math.min(1, covered / area) : null };
  });
}

function polygonOccupancy(boxesNorm, lanes) {
  return lanes.map((l) => {
    const area = polygonArea(l.polygon);
    const covered = boxesNorm.reduce((s, b) => s + polygonRectIntersectionArea(l.polygon, b), 0);
    return { id: l.laneId, direction: l.direction, occupancy: area ? Math.min(1, covered / area) : null, roadId: l.roadId || null };
  });
}

function roadCapacity(road) {
  const osmLanes = road && road.lanes;
  const classLanes = road && road.highway ? DEFAULT_LANES_BY_CLASS[String(road.highway).replace('_link', '')] : null;
  const lanes = osmLanes || classLanes || 2;
  return {
    lanes,
    lanesSource: osmLanes ? `osm:${road.osmId}` : classLanes ? `default-for-${road.highway}` : 'default-2',
    capacityPcu: Math.round(lanes * JAM_PCU_PER_KM_LANE * (VIEW_LENGTH_M / 1000) * 10) / 10,
  };
}

function freshnessFactor(ageMs) {
  if (ageMs == null) return 0;
  const min = ageMs / 60000;
  if (min <= 1) return 1;
  if (min >= 10) return 0.3;
  return 1 - ((min - 1) / 9) * 0.7;
}

class CongestionPipeline {
  constructor() {
    this.state = new Map(); // cameraId -> latest computed segment state
    this.history = new Map(); // cameraId -> [{t, pcu, vehicleCount, density, score}]
    this.recentPositions = new Map(); // cameraId -> recent vehicle bottom-centres (normalized), calibration guide
    this.speeds = new Map(); // cameraId -> latest speed estimate (multi-frame tracking)
  }

  /**
   * @param {object} obs { cameraId, timestamp, provenance, frameRef, model, detections, imageSize, animalDetections }
   * @param {object} road world-model road for this camera ({ name, lanes, highway, osmId } or null)
   */
  ingest(obs, road, calibration) {
    const [W, H] = obs.imageSize || [640, 640];
    const dets = (obs.detections || []).filter((d) => (d.confidence ?? 1) >= MIN_DET_CONF);
    const vehicles = dets.filter((d) => VEHICLE_CLASSES.includes(String(d.class_name).toLowerCase()));
    const persons = dets.filter((d) => String(d.class_name).toLowerCase() === 'person');
    const animals = (obs.animalDetections || []).filter(
      (d) => ANIMAL_CLASSES.includes(String(d.class_name).toLowerCase()) && (d.confidence ?? 0) >= 0.5
    );

    const byClass = {};
    vehicles.forEach((v) => { const c = String(v.class_name).toLowerCase(); byClass[c] = (byClass[c] || 0) + 1; });
    const pcu = vehicles.reduce((s, v) => s + (PCU[String(v.class_name).toLowerCase()] || 1), 0);
    const cap = roadCapacity(road);
    if (calibration && calibration.lanes && calibration.lanes.length) {
      cap.lanes = calibration.lanes.length;
      cap.lanesSource = `calibration v${calibration.version}`;
      const viewM = calibration.visibleLengthM || VIEW_LENGTH_M;
      cap.viewLengthM = viewM;
      cap.capacityPcu = Math.round(cap.lanes * JAM_PCU_PER_KM_LANE * (viewM / 1000) * 10) / 10;
    }
    // The camera's real field of view is unknown; once enough frames exist, use the observed
    // 95th-percentile PCU as a floor for jam capacity so wide views are not read as permanently jammed.
    const prevPcu = (this.history.get(obs.cameraId) || []).map((h) => h.pcu).filter((x) => x != null).sort((a, b) => a - b);
    if (prevPcu.length >= CALIBRATION_MIN_SAMPLES) {
      const p95 = prevPcu[Math.min(prevPcu.length - 1, Math.floor(prevPcu.length * 0.95))];
      if (p95 > cap.capacityPcu) {
        cap.assumedCapacityPcu = cap.capacityPcu;
        cap.capacityPcu = Math.round(p95 * 10) / 10;
        cap.calibration = `observed p95 PCU over ${prevPcu.length} frames`;
      }
    }
    const density = Math.min(1.5, pcu / cap.capacityPcu);

    const boxesNorm = vehicles.map((v) => [v.bbox[0] / W, v.bbox[1] / H, v.bbox[2] / W, v.bbox[3] / H]);
    const calibrated = !!(calibration && calibration.lanes && calibration.lanes.length);
    const lanes = calibrated ? polygonOccupancy(boxesNorm, calibration.lanes) : laneOccupancy(boxesNorm, DEFAULT_LANE_ZONES);
    const pos = (this.recentPositions.get(obs.cameraId) || []).concat(boxesNorm.map((b) => [Math.round(((b[0] + b[2]) / 2) * 1000) / 1000, Math.round(b[3] * 1000) / 1000]));
    this.recentPositions.set(obs.cameraId, pos.slice(-600));
    const maxOcc = lanes.reduce((m, l) => Math.max(m, l.occupancy || 0), 0);
    const score = Math.min(1, 0.6 * Math.min(1, density) + 0.4 * maxOcc);

    // Confidence comes from the detector only: mean box confidence (vehicles, else any detection).
    // No detections at all → null (unknown), never an invented prior.
    const confSource = vehicles.length ? vehicles : dets;
    const meanConf = confSource.length ? confSource.reduce((s, v) => s + (v.confidence ?? 0), 0) / confSource.length : null;
    const capFactor = cap.lanesSource.startsWith('osm') || cap.lanesSource.startsWith('calibration') ? 1 : 0.8;
    const baseConfidence = meanConf == null ? null : Math.round(meanConf * capFactor * 100) / 100;

    const hist = this.history.get(obs.cameraId) || [];
    const t = Date.parse(obs.timestamp) || Date.now();
    hist.push({ t, pcu, vehicleCount: vehicles.length, density, score, provenance: obs.provenance });
    while (hist.length > HISTORY_MAX) hist.shift();
    this.history.set(obs.cameraId, hist);

    const prior = hist.slice(0, -1).slice(-30);
    const baseline = prior.length >= 5 ? {
      meanCount: prior.reduce((s, h) => s + h.vehicleCount, 0) / prior.length,
      stdCount: Math.sqrt(prior.reduce((s, h) => s + (h.vehicleCount - prior.reduce((a, b) => a + b.vehicleCount, 0) / prior.length) ** 2, 0) / prior.length),
      samples: prior.length,
    } : null;

    const seg = {
      segmentId: `seg-${obs.cameraId}`,
      cameraId: obs.cameraId,
      roadName: road && road.name ? road.name : null,
      vehicleCount: vehicles.length,
      pcu: Math.round(pcu * 10) / 10,
      vehiclesByClass: byClass,
      persons: persons.length,
      animals: animals.map((a) => ({ class: a.class_name, confidence: Math.round(a.confidence * 100) / 100 })),
      density: Math.round(density * 100) / 100,
      laneOccupancy: lanes.map((l) => ({ ...l, occupancy: l.occupancy == null ? null : Math.round(l.occupancy * 100) / 100 })),
      maxLaneOccupancy: Math.round(maxOcc * 100) / 100,
      score: Math.round(score * 100) / 100,
      congestionLevel: levelLabel(score),
      speedKmh: null,
      capacity: cap,
      baseline,
      baseConfidence,
      timestamp: new Date(t).toISOString(),
      provenance: obs.provenance,
      sourceChain: [
        { stage: 'frame', source: obs.provenance, ref: obs.frameRef || null },
        { stage: 'detection', model: obs.model || 'CCTVLAST.pt', detections: dets.length, vehicles: vehicles.length, meanConfidence: Math.round(meanConf * 100) / 100 },
        ...(obs.animalDetections ? [{ stage: 'animal-scan', model: 'LaneMangement.pt (COCO)', animals: animals.length }] : []),
        { stage: 'pcu', method: 'IRC:106 factors', pcu: Math.round(pcu * 10) / 10 },
        { stage: 'capacity', lanes: cap.lanes, lanesSource: cap.lanesSource, capacityPcu: cap.capacityPcu, viewLengthM: VIEW_LENGTH_M, assumedCapacityPcu: cap.assumedCapacityPcu || null, calibration: cap.calibration || 'lane-based assumption' },
        { stage: 'lane-occupancy', zones: calibrated ? `calibrated v${calibration.version} (${calibration.lanes.length} lanes)` : 'default (uncalibrated)', max: Math.round(maxOcc * 100) / 100 },
        { stage: 'congestion', method: '0.6·density + 0.4·maxLaneOccupancy', score: Math.round(score * 100) / 100 },
      ],
    };
    this.state.set(obs.cameraId, seg);
    return seg;
  }

  setSpeed(cameraId, est) { this.speeds.set(cameraId, { ...est, measuredAt: new Date().toISOString() }); }

  speedOf(cameraId, now = Date.now()) {
    const s = this.speeds.get(cameraId);
    if (!s) return { estimatedSpeedKmh: null, status: 'UNKNOWN', reason: 'no tracking run yet', speedConfidence: null };
    if (s.status === 'ESTIMATED' && now - Date.parse(s.measuredAt) > 3 * 60 * 1000) {
      return { estimatedSpeedKmh: null, status: 'UNKNOWN', reason: 'last estimate older than 3 min', speedConfidence: null, lastEstimate: s };
    }
    return s;
  }

  /** Current state with read-time confidence (freshness-adjusted). */
  get(cameraId, now = Date.now()) {
    const s = this.state.get(cameraId);
    if (!s) return null;
    const age = now - Date.parse(s.timestamp);
    const sp = this.speedOf(cameraId, now);
    return {
      ...s,
      speedKmh: sp.estimatedSpeedKmh,
      speed: { estimatedSpeed: sp.estimatedSpeedKmh, unit: 'km/h', speedConfidence: sp.speedConfidence, trackingDuration: sp.trackingDuration ?? null, source: sp.source || null, status: sp.status, reason: sp.reason || null, measuredAt: sp.measuredAt || null },
      ageSec: Math.round(age / 1000),
      stale: age > 5 * 60 * 1000,
      confidence: s.baseConfidence == null ? null : Math.round(s.baseConfidence * freshnessFactor(age) * 100) / 100,
    };
  }

  all(now = Date.now()) {
    return [...this.state.keys()].map((id) => this.get(id, now));
  }

  series(cameraId) {
    return (this.history.get(cameraId) || []).slice();
  }

  restoreHistory(cameraId, rows) {
    this.history.set(cameraId, rows.slice(-HISTORY_MAX));
  }
}

module.exports = {
  CongestionPipeline,
  levelLabel,
  LEVELS,
  roadCapacity,
  laneOccupancy,
  PCU,
  VEHICLE_CLASSES,
  ANIMAL_CLASSES,
  DEFAULT_LANE_ZONES,
};
