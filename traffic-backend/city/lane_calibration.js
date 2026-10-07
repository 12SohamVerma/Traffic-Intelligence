/**
 * Lane calibration per camera (operator-drawn; the lane model is a vehicle detector, not a lane segmenter).
 *
 * calibration = {
 *   cameraId, version, status: 'CALIBRATED',
 *   lanes: [{ laneId, direction, polygon: [[x,y]...] (normalized 0..1 image coords), roadId? }],
 *   groundPlane?: { imagePoints: [[x,y]x4] (normalized), worldPoints: [[east_m, north_m]x4] },
 *   calibratedBy, calibratedAt, notes
 * }
 * groundPlane gives a homography image → metres, used for speed estimation and visible road length.
 */
const DIRECTIONS = ['N', 'S', 'E', 'W', 'NE', 'NW', 'SE', 'SW', 'IN', 'OUT'];

// ---------- geometry ----------
function polygonArea(poly) {
  let a = 0;
  for (let i = 0; i < poly.length; i++) {
    const [x1, y1] = poly[i];
    const [x2, y2] = poly[(i + 1) % poly.length];
    a += x1 * y2 - x2 * y1;
  }
  return Math.abs(a) / 2;
}

/** Sutherland–Hodgman clip of a polygon by an axis-aligned rectangle [x0,y0,x1,y1]. */
function clipPolygonToRect(poly, rect) {
  const [x0, y0, x1, y1] = rect;
  const edges = [
    (p) => p[0] >= x0, (p) => p[0] <= x1, (p) => p[1] >= y0, (p) => p[1] <= y1,
  ];
  const cuts = [
    (a, b) => [x0, a[1] + ((b[1] - a[1]) * (x0 - a[0])) / (b[0] - a[0])],
    (a, b) => [x1, a[1] + ((b[1] - a[1]) * (x1 - a[0])) / (b[0] - a[0])],
    (a, b) => [a[0] + ((b[0] - a[0]) * (y0 - a[1])) / (b[1] - a[1]), y0],
    (a, b) => [a[0] + ((b[0] - a[0]) * (y1 - a[1])) / (b[1] - a[1]), y1],
  ];
  let out = poly.slice();
  for (let e = 0; e < 4 && out.length; e++) {
    const input = out;
    out = [];
    for (let i = 0; i < input.length; i++) {
      const cur = input[i];
      const prev = input[(i + input.length - 1) % input.length];
      const curIn = edges[e](cur);
      const prevIn = edges[e](prev);
      if (curIn) {
        if (!prevIn) out.push(cuts[e](prev, cur));
        out.push(cur);
      } else if (prevIn) {
        out.push(cuts[e](prev, cur));
      }
    }
  }
  return out;
}

function polygonRectIntersectionArea(poly, rect) {
  const c = clipPolygonToRect(poly, rect);
  return c.length >= 3 ? polygonArea(c) : 0;
}

/** Homography H (3x3) mapping 4 src points to 4 dst points (DLT with h33 = 1, Gaussian elimination). */
function computeHomography(src, dst) {
  const A = [];
  const b = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = src[i];
    const [u, v] = dst[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
  }
  const n = 8;
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    if (Math.abs(A[p][c]) < 1e-12) throw new Error('ground points are degenerate (collinear or duplicated)');
    [A[c], A[p]] = [A[p], A[c]];
    [b[c], b[p]] = [b[p], b[c]];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = A[r][c] / A[c][c];
      for (let k = c; k < n; k++) A[r][k] -= f * A[c][k];
      b[r] -= f * b[c];
    }
  }
  const h = b.map((v, i) => v / A[i][i]);
  return [[h[0], h[1], h[2]], [h[3], h[4], h[5]], [h[6], h[7], 1]];
}

function applyHomography(H, [x, y]) {
  const w = H[2][0] * x + H[2][1] * y + H[2][2];
  return [(H[0][0] * x + H[0][1] * y + H[0][2]) / w, (H[1][0] * x + H[1][1] * y + H[1][2]) / w];
}

// ---------- store ----------
class CalibrationStore {
  constructor({ db }) {
    this.db = db;
    this.byCamera = new Map();
  }

  async load() {
    if (!this.db) return;
    try {
      const rows = await this.db.dbQuery('SELECT json FROM camera_calibrations');
      rows.forEach((r) => { const c = JSON.parse(r.json); this._index(c); });
    } catch (err) {
      console.warn('[calibration] restore failed:', err.message);
    }
  }

  _index(c) {
    if (c.groundPlane) {
      try { c._H = computeHomography(c.groundPlane.imagePoints, c.groundPlane.worldPoints); } catch (_) { c._H = null; }
    }
    this.byCamera.set(c.cameraId, c);
  }

  get(cameraId) { return this.byCamera.get(cameraId) || null; }

  view(c) {
    if (!c) return null;
    const { _H, ...rest } = c;
    return { ...rest, metric: !!_H, visibleLengthM: this.visibleLengthM(c) };
  }

  validate(cameraId, data) {
    const err = (m) => Object.assign(new Error(m), { statusCode: 400 });
    const lanes = data && data.lanes;
    if (!Array.isArray(lanes) || !lanes.length || lanes.length > 12) throw err('lanes: 1–12 lane polygons required');
    const ids = new Set();
    lanes.forEach((l) => {
      if (!/^[A-Za-z0-9_-]{1,12}$/.test(String(l.laneId || ''))) throw err('laneId must be 1–12 alphanumeric characters');
      if (ids.has(l.laneId)) throw err(`duplicate laneId ${l.laneId}`);
      ids.add(l.laneId);
      if (!DIRECTIONS.includes(l.direction)) throw err(`direction must be one of ${DIRECTIONS.join(', ')}`);
      if (!Array.isArray(l.polygon) || l.polygon.length < 3 || l.polygon.length > 32) throw err('polygon needs 3–32 points');
      l.polygon.forEach((p) => { if (!(p[0] >= 0 && p[0] <= 1 && p[1] >= 0 && p[1] <= 1)) throw err('polygon points must be normalized image coordinates 0..1'); });
      if (polygonArea(l.polygon) < 0.001) throw err(`lane ${l.laneId} polygon is degenerate`);
    });
    if (data.groundPlane) {
      const g = data.groundPlane;
      if (!Array.isArray(g.imagePoints) || g.imagePoints.length !== 4 || !Array.isArray(g.worldPoints) || g.worldPoints.length !== 4) throw err('groundPlane needs exactly 4 imagePoints and 4 worldPoints (metres)');
      g.imagePoints.forEach((p) => { if (!(p[0] >= 0 && p[0] <= 1 && p[1] >= 0 && p[1] <= 1)) throw err('imagePoints must be normalized 0..1'); });
      g.worldPoints.forEach((p) => { if (!Number.isFinite(p[0]) || !Number.isFinite(p[1]) || Math.abs(p[0]) > 2000 || Math.abs(p[1]) > 2000) throw err('worldPoints must be metres within ±2000'); });
      computeHomography(g.imagePoints, g.worldPoints); // throws on degenerate input
    }
    void cameraId;
  }

  async save(cameraId, data, user) {
    try { this.validate(cameraId, data); } catch (e) { throw Object.assign(e, { statusCode: 400 }); }
    const prev = this.get(cameraId);
    const c = {
      cameraId,
      version: prev ? prev.version + 1 : 1,
      status: 'CALIBRATED',
      lanes: data.lanes.map((l) => ({ laneId: l.laneId, direction: l.direction, polygon: l.polygon.map((p) => [Number(p[0]), Number(p[1])]), roadId: l.roadId || null })),
      groundPlane: data.groundPlane || null,
      notes: data.notes ? String(data.notes).slice(0, 300) : null,
      calibratedBy: user,
      calibratedAt: new Date().toISOString(),
    };
    this._index(c);
    if (this.db) {
      await this.db.dbRun('INSERT INTO camera_calibrations (camera_id, version, json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?) ON CONFLICT(camera_id) DO UPDATE SET version = excluded.version, json = excluded.json, updated_at = excluded.updated_at, updated_by = excluded.updated_by',
        [cameraId, c.version, JSON.stringify(c), c.calibratedAt, user]);
    }
    return c;
  }

  async remove(cameraId) {
    this.byCamera.delete(cameraId);
    if (this.db) await this.db.dbRun('DELETE FROM camera_calibrations WHERE camera_id = ?', [cameraId]);
  }

  /** Normalized image point → ground metres, or null without a ground plane. */
  toGround(c, pt) { return c && c._H ? applyHomography(c._H, pt) : null; }

  /** Longest ground-plane extent of any lane polygon (visible road length), or null. */
  visibleLengthM(c) {
    if (!c || !c._H) return null;
    let best = 0;
    c.lanes.forEach((l) => {
      const g = l.polygon.map((p) => applyHomography(c._H, p));
      for (let i = 0; i < g.length; i++) for (let j = i + 1; j < g.length; j++) best = Math.max(best, Math.hypot(g[i][0] - g[j][0], g[i][1] - g[j][1]));
    });
    return best ? Math.round(best * 10) / 10 : null;
  }
}

module.exports = { CalibrationStore, computeHomography, applyHomography, polygonArea, clipPolygonToRect, polygonRectIntersectionArea, DIRECTIONS };
