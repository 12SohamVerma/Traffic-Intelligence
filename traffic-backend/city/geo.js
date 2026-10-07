/**
 * Geometry helpers (WGS84, small-area approximations are fine at city scale).
 */
const R = 6371000;
const toRad = (d) => (d * Math.PI) / 180;

function haversine(a, b) {
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

// Equirectangular projection around a reference latitude, in metres.
function project(p, refLat) {
  const k = Math.cos(toRad(refLat));
  return { x: toRad(p.lng) * R * k, y: toRad(p.lat) * R };
}

function pointToSegmentMeters(p, a, b) {
  const ref = (a.lat + b.lat + p.lat) / 3;
  const P = project(p, ref);
  const A = project(a, ref);
  const B = project(b, ref);
  const dx = B.x - A.x;
  const dy = B.y - A.y;
  const len2 = dx * dx + dy * dy;
  let t = len2 ? ((P.x - A.x) * dx + (P.y - A.y) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  const cx = A.x + t * dx;
  const cy = A.y + t * dy;
  return { distance: Math.hypot(P.x - cx, P.y - cy), t };
}

/** Distance from point to polyline [{lat,lng}], plus distance along the line to the closest point. */
function pointToPolyline(p, line) {
  let best = { distance: Infinity, along: 0, index: 0 };
  let acc = 0;
  for (let i = 0; i < line.length - 1; i++) {
    const seg = pointToSegmentMeters(p, line[i], line[i + 1]);
    const segLen = haversine(line[i], line[i + 1]);
    if (seg.distance < best.distance) {
      best = { distance: seg.distance, along: acc + seg.t * segLen, index: i };
    }
    acc += segLen;
  }
  if (line.length === 1) best = { distance: haversine(p, line[0]), along: 0, index: 0 };
  return best;
}

function polylineLength(line) {
  let acc = 0;
  for (let i = 0; i < line.length - 1; i++) acc += haversine(line[i], line[i + 1]);
  return acc;
}

/** Keep the part of a polyline within `radius` metres of `center`. */
function clipPolylineToRadius(line, center, radius) {
  const kept = line.filter((pt) => haversine(pt, center) <= radius);
  return kept.length >= 2 ? kept : null;
}

/** GeoJSON LineString coordinates [[lng,lat],...] → [{lat,lng}] */
function fromGeoJsonLine(coords) {
  return (coords || []).map((c) => ({ lat: c[1], lng: c[0] }));
}

module.exports = {
  haversine,
  pointToSegmentMeters,
  pointToPolyline,
  polylineLength,
  clipPolylineToRadius,
  fromGeoJsonLine,
};
