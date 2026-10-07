/**
 * Speed estimation from multi-frame tracks:
 *   tracks (normalized bottom-centre per frame) → ground plane (camera homography, metres)
 *   → displacement / time → km/h, per track, then a robust per-camera aggregate.
 * Without a metric calibration, or on REPLAY stills (independent images), speed is UNKNOWN.
 */
const MIN_POINTS = 4;
const MIN_DURATION_S = 0.8;
const MAX_PLAUSIBLE_KMH = 150;

function median(a) {
  if (!a.length) return null;
  const s = a.slice().sort((x, y) => x - y);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function unknown(reason, extra) {
  return { estimatedSpeedKmh: null, status: 'UNKNOWN', reason, speedConfidence: null, ...(extra || {}) };
}

/**
 * @param {object[]} tracks [{ trackId, class, points:[{t,x,y}] }]
 * @param {(pt:[number,number]) => [number,number]|null} toGround normalized image point → metres
 */
function estimateTrackSpeeds(tracks, toGround) {
  const out = [];
  (tracks || []).forEach((tr) => {
    const pts = (tr.points || []).filter((p) => Number.isFinite(p.t));
    if (pts.length < MIN_POINTS) return;
    const dur = pts[pts.length - 1].t - pts[0].t;
    if (dur < MIN_DURATION_S) return;
    const g = pts.map((p) => toGround([p.x, p.y]));
    if (g.some((x) => !x)) return;
    const segSpeeds = [];
    for (let i = 1; i < g.length; i++) {
      const dt = pts[i].t - pts[i - 1].t;
      if (dt <= 0) continue;
      segSpeeds.push(Math.hypot(g[i][0] - g[i - 1][0], g[i][1] - g[i - 1][1]) / dt);
    }
    const net = Math.hypot(g[g.length - 1][0] - g[0][0], g[g.length - 1][1] - g[0][1]) / dur; // m/s
    const kmh = net * 3.6;
    if (!Number.isFinite(kmh) || kmh > MAX_PLAUSIBLE_KMH) return;
    const mean = segSpeeds.reduce((s, v) => s + v, 0) / Math.max(1, segSpeeds.length);
    const sd = Math.sqrt(segSpeeds.reduce((s, v) => s + (v - mean) ** 2, 0) / Math.max(1, segSpeeds.length));
    const cv = mean > 0.3 ? sd / mean : 0; // near-stationary tracks: jitter dominates, don't penalize
    // confidence from track evidence: number of points, duration and speed consistency
    const conf = Math.min(1, pts.length / 10) * Math.min(1, dur / 2) * Math.max(0, 1 - Math.min(1, cv));
    out.push({ trackId: tr.trackId, class: tr.class, speedKmh: Math.round(kmh * 10) / 10, points: pts.length, durationS: Math.round(dur * 100) / 100, confidence: Math.round(conf * 100) / 100 });
  });
  return out;
}

/**
 * @returns {{estimatedSpeedKmh, speedConfidence, trackingDuration, tracksUsed, status, source, reason?}}
 */
function estimateCameraSpeed({ sourceType, tracks, calibration, toGround, framesRead, source }) {
  if (sourceType === 'REPLAY') return unknown('REPLAY frames are independent stills — no motion between frames');
  if (!calibration || !toGround) return unknown('camera has no metric ground-plane calibration');
  const speeds = estimateTrackSpeeds(tracks, toGround);
  if (!speeds.length) return unknown('no vehicle was tracked long enough (≥ 4 frames over ≥ 0.8 s)', { tracksSeen: (tracks || []).length, framesRead });
  const weights = speeds.map((s) => Math.max(0.05, s.confidence));
  const med = median(speeds.map((s) => s.speedKmh));
  return {
    estimatedSpeedKmh: Math.round(med * 10) / 10,
    speedConfidence: Math.round((weights.reduce((a, b) => a + b, 0) / weights.length) * Math.min(1, speeds.length / 3) * 100) / 100,
    trackingDuration: Math.round(Math.max(...speeds.map((s) => s.durationS)) * 100) / 100,
    tracksUsed: speeds.length,
    tracks: speeds,
    framesRead,
    status: 'ESTIMATED',
    source,
    method: 'median of per-track net ground displacement / time (homography calibration)',
  };
}

module.exports = { estimateTrackSpeeds, estimateCameraSpeed, MIN_POINTS, MIN_DURATION_S };
