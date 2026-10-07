/**
 * Normalized perception records — one per object class per frame:
 *   { detectionId, source, model, timestamp, location, confidence, objectType, objectCount, metadata }
 * source: 'cctv' | 'lane_ai' | 'satellite_ai'; metadata.provenance tells live / replay / upload.
 * location is null when the image is not geo-referenced (e.g. ad-hoc satellite uploads).
 */
const crypto = require('crypto');

const RING_MAX = 1000;
const RETENTION_DAYS = Number(process.env.DETECTION_RETENTION_DAYS) || 7;

function detId() {
  return `DET-${new Date().getUTCFullYear()}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
}

function group(dets, minConf) {
  const by = new Map();
  (dets || []).forEach((d) => {
    const c = d.confidence == null ? 1 : d.confidence;
    if (c < minConf) return;
    const k = String(d.class_name || d.class_id || 'unknown').toLowerCase();
    const g = by.get(k) || { n: 0, conf: 0 };
    g.n += 1;
    g.conf += c;
    by.set(k, g);
  });
  return by;
}

class Perception {
  constructor({ db }) {
    this.db = db;
    this.ring = [];
    if (db) {
      setInterval(() => {
        const cutoff = new Date(Date.now() - RETENTION_DAYS * 86400000).toISOString();
        db.dbRun('DELETE FROM detections WHERE timestamp < ?', [cutoff]).catch(() => {});
      }, 6 * 3600 * 1000).unref();
    }
  }

  /**
   * @param {object} p { source, model, timestamp, location, provenance, frameRef, detections, minConfidence, onlyClasses }
   * @returns {object[]} normalized records
   */
  record(p) {
    const by = group(p.detections, p.minConfidence ?? 0.25);
    const out = [];
    by.forEach((g, cls) => {
      if (p.onlyClasses && !p.onlyClasses.includes(cls)) return;
      out.push({
        detectionId: detId(),
        source: p.source,
        model: p.model || null,
        timestamp: p.timestamp || new Date().toISOString(),
        location: p.location || null,
        confidence: Math.round((g.conf / g.n) * 100) / 100,
        objectType: cls,
        objectCount: g.n,
        metadata: { provenance: p.provenance || null, frameRef: p.frameRef || null, geoReferenced: !!p.location },
      });
    });
    out.forEach((r) => {
      this.ring.push(r);
      if (this.db) {
        this.db.dbRun(
          'INSERT INTO detections (detection_id, source, model, timestamp, camera_id, lat, lng, object_type, object_count, confidence, provenance, json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          [r.detectionId, r.source, r.model, r.timestamp, r.location && r.location.cameraId, r.location && r.location.lat, r.location && r.location.lng,
            r.objectType, r.objectCount, r.confidence, r.metadata.provenance, JSON.stringify(r.metadata)]
        ).catch(() => {});
      }
    });
    while (this.ring.length > RING_MAX) this.ring.shift();
    return out;
  }

  recent({ cameraId, source, objectType, limit = 100 } = {}) {
    let items = this.ring;
    if (cameraId) items = items.filter((r) => r.location && r.location.cameraId === cameraId);
    if (source) items = items.filter((r) => r.source === source);
    if (objectType) items = items.filter((r) => r.objectType === objectType);
    return items.slice(-Math.min(1000, limit)).reverse();
  }

  /** Detection volume per source/class over the ring (for analytics). */
  volume() {
    const v = {};
    this.ring.forEach((r) => {
      const k = `${r.source}:${r.objectType}`;
      v[k] = (v[k] || 0) + r.objectCount;
    });
    return { windowRecords: this.ring.length, since: this.ring[0] ? this.ring[0].timestamp : null, totals: v };
  }
}

module.exports = { Perception };
