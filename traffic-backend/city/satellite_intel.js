/**
 * Satellite / aerial geospatial intelligence.
 *
 * Input: detections from the satellite model (pixel boxes in the inference frame) + optional
 * geo-reference bounds { north, south, east, west } (north-up image assumption).
 *   - no bounds → vehicle count only; "Geolocation unavailable"; no coordinates are produced
 *   - bounds → each detection centre is projected linearly into the bounds, aggregated into
 *     CELL_M grid cells; cells with count ≥ max(3, mean + 1σ) are hotspots; adjacent hotspot
 *     cells merge (4-neighbour flood fill) into one hotspot with density per km².
 */
const { haversine } = require('./geo');

const CELL_M = Number(process.env.SATELLITE_CELL_M) || 100;
const MAX_SPAN_DEG = 0.2;
const FUSION_MAX_AGE_MS = 30 * 60 * 1000;

function validBounds(b) {
  if (!b) return null;
  const n = Number(b.north); const s = Number(b.south); const e = Number(b.east); const w = Number(b.west);
  if (![n, s, e, w].every(Number.isFinite)) return null;
  if (!(n > s && e > w && n <= 90 && s >= -90 && e <= 180 && w >= -180)) return null;
  if (n - s > MAX_SPAN_DEG || e - w > MAX_SPAN_DEG) return null;
  return { north: n, south: s, east: e, west: w };
}

function analyze({ detections, imageSize, bounds, model, capturedAt }) {
  const [W, H] = imageSize || [640, 640];
  const dets = (detections || []).filter((d) => (d.confidence ?? 1) >= 0.25);
  const meanConf = dets.length ? Math.round((dets.reduce((s, d) => s + (d.confidence ?? 0), 0) / dets.length) * 100) / 100 : null;
  const base = { model, vehicleCount: dets.length, confidence: meanConf, capturedAt: capturedAt || null };
  const b = validBounds(bounds);
  if (!b) {
    return {
      ...base,
      geolocated: false,
      message: 'Geolocation unavailable',
      reason: bounds ? 'invalid bounds (need north>south, east>west, span ≤ 0.2°)' : 'image has no geo-reference — supply bounds to map detections',
      density: null,
      hotspots: [],
      detections: dets.map((d) => ({ bbox: d.bbox, confidence: d.confidence, class: d.class_name })),
    };
  }
  const widthM = haversine({ lat: (b.north + b.south) / 2, lng: b.west }, { lat: (b.north + b.south) / 2, lng: b.east });
  const heightM = haversine({ lat: b.south, lng: b.west }, { lat: b.north, lng: b.west });
  const areaKm2 = (widthM * heightM) / 1e6;
  const geo = dets.map((d) => {
    const cx = (d.bbox[0] + d.bbox[2]) / 2 / W;
    const cy = (d.bbox[1] + d.bbox[3]) / 2 / H;
    return { lat: b.north - cy * (b.north - b.south), lng: b.west + cx * (b.east - b.west), confidence: d.confidence, class: d.class_name, gx: Math.floor((cx * widthM) / CELL_M), gy: Math.floor((cy * heightM) / CELL_M) };
  });
  const cells = new Map();
  geo.forEach((g) => {
    const k = `${g.gx},${g.gy}`;
    const c = cells.get(k) || { gx: g.gx, gy: g.gy, items: [] };
    c.items.push(g);
    cells.set(k, c);
  });
  const counts = [...cells.values()].map((c) => c.items.length);
  const mean = counts.length ? counts.reduce((a, v) => a + v, 0) / counts.length : 0;
  const sd = counts.length > 1 ? Math.sqrt(counts.reduce((a, v) => a + (v - mean) ** 2, 0) / (counts.length - 1)) : 0;
  const threshold = Math.max(3, mean + sd);
  const hot = new Set([...cells.entries()].filter(([, c]) => c.items.length >= threshold).map(([k]) => k));
  const seen = new Set();
  const cellAreaKm2 = (CELL_M * CELL_M) / 1e6;
  const hotspots = [];
  hot.forEach((k) => {
    if (seen.has(k)) return;
    const stack = [k];
    const members = [];
    seen.add(k);
    while (stack.length) {
      const cur = stack.pop();
      members.push(cells.get(cur));
      const [x, y] = cur.split(',').map(Number);
      [[1, 0], [-1, 0], [0, 1], [0, -1]].forEach(([dx, dy]) => {
        const nk = `${x + dx},${y + dy}`;
        if (hot.has(nk) && !seen.has(nk)) { seen.add(nk); stack.push(nk); }
      });
    }
    const items = members.flatMap((m) => m.items);
    const lat = items.reduce((s, i) => s + i.lat, 0) / items.length;
    const lng = items.reduce((s, i) => s + i.lng, 0) / items.length;
    const radiusM = Math.max(CELL_M / 2, ...items.map((i) => haversine({ lat, lng }, i)));
    hotspots.push({
      lat: Math.round(lat * 1e6) / 1e6,
      lng: Math.round(lng * 1e6) / 1e6,
      vehicleCount: items.length,
      cells: members.length,
      radiusM: Math.round(radiusM),
      densityPerKm2: Math.round(items.length / (members.length * cellAreaKm2)),
      confidence: Math.round((items.reduce((s, i) => s + (i.confidence ?? 0), 0) / items.length) * 100) / 100,
    });
  });
  hotspots.sort((a, b2) => b2.vehicleCount - a.vehicleCount);
  return {
    ...base,
    geolocated: true,
    bounds: b,
    areaKm2: Math.round(areaKm2 * 1000) / 1000,
    density: { vehiclesPerKm2: areaKm2 ? Math.round(dets.length / areaKm2) : null },
    cellM: CELL_M,
    hotspotRule: `cell (${CELL_M} m) count ≥ max(3, mean + 1σ) = ${Math.round(threshold * 10) / 10}; adjacent cells merged`,
    hotspots,
    detections: geo.map((g) => ({ lat: Math.round(g.lat * 1e6) / 1e6, lng: Math.round(g.lng * 1e6) / 1e6, confidence: g.confidence, class: g.class })),
    projection: 'linear north-up projection into supplied bounds',
    fusable: !!(capturedAt && Date.now() - Date.parse(capturedAt) <= FUSION_MAX_AGE_MS && Date.parse(capturedAt) <= Date.now() + 60000),
  };
}

module.exports = { analyze, validBounds, CELL_M, FUSION_MAX_AGE_MS };
