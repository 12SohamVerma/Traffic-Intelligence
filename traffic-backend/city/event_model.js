/**
 * Canonical traffic event model + cross-source correlation.
 *
 * Atomic events are single observations from one source (one camera frame, one GPS report,
 * one operator report). Correlation folds atomic events of the same family that are close in
 * space and time into ONE correlated event, e.g.
 *   CCTV density increase + lane occupancy high + GPS speed drop  ->  one congestion event.
 */
const crypto = require('crypto');
const { haversine } = require('./geo');

const SOURCES = ['cctv', 'yolo', 'lane_ai', 'satellite_ai', 'routing', 'gps', 'operator', 'system'];
const SEVERITIES = ['info', 'low', 'medium', 'high', 'critical'];
const STATUSES = ['active', 'monitoring', 'resolved'];

// atomic type -> correlated family
const FAMILY = {
  vehicle_density_increase: 'congestion',
  lane_occupancy_high: 'congestion',
  speed_drop: 'congestion',
  satellite_density: 'congestion',
  route_delay: 'congestion',
  cctv_blockage: 'incident',
  incident: 'incident',
  road_closure: 'incident',
  accident: 'incident',
  animal_on_road: 'hazard',
  pedestrian_on_carriageway: 'hazard',
  hazard: 'hazard',
  emergency_vehicle: 'emergency',
};

const CORRELATION_RADIUS_M = Number(process.env.EVENT_CORRELATION_RADIUS_M) || 350;
const CORRELATION_WINDOW_MS = Number(process.env.EVENT_CORRELATION_WINDOW_MS) || 15 * 60 * 1000;
const RESOLVE_AFTER_MS = Number(process.env.EVENT_RESOLVE_AFTER_MS) || 10 * 60 * 1000;
const DEDUPE_WINDOW_MS = 5 * 60 * 1000;
const MAX_EVIDENCE = 25;

function newId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
}

// Traceable IDs: EVT-YYYY-XXXXXX (correlated events), OBS-YYYY-XXXXXX (atomic observations)
function traceId(prefix) {
  return `${prefix}-${new Date().getUTCFullYear()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}

const LIFECYCLE = ['DETECTED', 'CORRELATED', 'INVESTIGATING', 'MITIGATING', 'RESOLVED'];
const OPERATOR_LIFECYCLE = ['INVESTIGATING', 'MITIGATING', 'RESOLVED'];
const MAX_TIMELINE = 50;

function addTimeline(evt, stage, note, by) {
  evt.timeline = evt.timeline || [];
  evt.timeline.push({ stage, at: new Date().toISOString(), by: by || 'system', note: note || null });
  if (evt.timeline.length > MAX_TIMELINE) evt.timeline.splice(1, evt.timeline.length - MAX_TIMELINE);
}

function sevRank(s) {
  return Math.max(0, SEVERITIES.indexOf(s));
}

function clamp01(x) {
  const n = Number(x);
  return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0;
}

/**
 * Build a canonical event. Required: type, source, latitude, longitude.
 * `entityId` (camera id, vehicle id, …) is used for de-duplication of atomic events.
 */
function createEvent(f) {
  if (!f || !f.type) throw new Error('event.type is required');
  if (!SOURCES.includes(f.source)) throw new Error(`event.source must be one of ${SOURCES.join(', ')}`);
  const lat = Number(f.latitude);
  const lng = Number(f.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw new Error('event latitude/longitude required');
  return {
    eventId: f.eventId || traceId('OBS'),
    type: String(f.type),
    kind: 'atomic',
    family: FAMILY[f.type] || 'other',
    source: f.source,
    entityId: f.entityId || null,
    timestamp: f.timestamp || new Date().toISOString(),
    latitude: lat,
    longitude: lng,
    confidence: clamp01(f.confidence != null ? f.confidence : 0.5),
    severity: SEVERITIES.includes(f.severity) ? f.severity : 'low',
    objects: Array.isArray(f.objects) ? f.objects : [],
    evidence: Array.isArray(f.evidence) ? f.evidence : [],
    provenance: f.provenance || 'derived',
    status: STATUSES.includes(f.status) ? f.status : 'active',
    relatedEvents: Array.isArray(f.relatedEvents) ? f.relatedEvents : [],
    description: f.description || null,
    reportedBy: f.reportedBy || null,
  };
}

// noisy-OR over distinct sources (max confidence per source), so repeated frames from one
// camera do not inflate certainty.
function combinedConfidence(members) {
  const bySource = new Map();
  members.forEach((m) => {
    const key = `${m.source}:${m.entityId || m.eventId}`;
    bySource.set(key, Math.max(bySource.get(key) || 0, m.confidence));
  });
  let miss = 1;
  bySource.forEach((c) => { miss *= 1 - c; });
  return Math.min(0.99, 1 - miss);
}

class EventStore {
  constructor({ persist } = {}) {
    this.atomic = new Map();
    this.correlated = new Map();
    this.persist = persist || (() => {});
    this.listeners = [];
  }

  onChange(fn) { this.listeners.push(fn); }
  _emit(evt) { this.listeners.forEach((fn) => { try { fn(evt); } catch (_) {} }); }

  /** Ingest an atomic event; returns the correlated event it belongs to. */
  ingest(fields) {
    const atomic = createEvent(fields);
    const now = Date.parse(atomic.timestamp) || Date.now();

    // de-duplicate: same type + same entity within window -> refresh the existing atomic event
    if (atomic.entityId) {
      for (const prev of this.atomic.values()) {
        if (prev.type === atomic.type && prev.entityId === atomic.entityId && prev.status !== 'resolved' &&
            now - (Date.parse(prev.timestamp) || 0) < DEDUPE_WINDOW_MS) {
          Object.assign(prev, {
            timestamp: atomic.timestamp,
            confidence: atomic.confidence,
            severity: atomic.severity,
            objects: atomic.objects,
            evidence: atomic.evidence,
            latitude: atomic.latitude,
            longitude: atomic.longitude,
          });
          const parent = this._parentOf(prev.eventId);
          if (parent) this._recompute(parent);
          this.persist(prev);
          return parent;
        }
      }
    }

    this.atomic.set(atomic.eventId, atomic);
    let parent = this._findCorrelationTarget(atomic, now);
    if (!parent) {
      parent = {
        eventId: traceId('EVT'),
        type: atomic.family === 'other' ? atomic.type : atomic.family,
        kind: 'correlated',
        family: atomic.family,
        source: 'correlation',
        timestamp: atomic.timestamp,
        firstSeen: atomic.timestamp,
        latitude: atomic.latitude,
        longitude: atomic.longitude,
        confidence: atomic.confidence,
        severity: atomic.severity,
        objects: [],
        evidence: [],
        status: 'active',
        lifecycle: 'DETECTED',
        timeline: [],
        relatedEvents: [],
        sources: [],
        provenance: atomic.provenance,
        description: atomic.description || null,
      };
      addTimeline(parent, 'Detected', `${atomic.type} from ${atomic.source}`);
      this.correlated.set(parent.eventId, parent);
    }
    parent.relatedEvents.push(atomic.eventId);
    atomic.relatedEvents = [parent.eventId];
    this._recompute(parent);
    this._linkAcrossFamilies(parent, now);
    this.persist(atomic);
    this._emit(parent);
    return parent;
  }

  _parentOf(atomicId) {
    for (const c of this.correlated.values()) if (c.relatedEvents.includes(atomicId)) return c;
    return null;
  }

  _findCorrelationTarget(atomic, now) {
    let best = null;
    for (const c of this.correlated.values()) {
      if (c.status === 'resolved' || c.family !== atomic.family) continue;
      if (now - (Date.parse(c.timestamp) || 0) > CORRELATION_WINDOW_MS) continue;
      const d = haversine({ lat: c.latitude, lng: c.longitude }, { lat: atomic.latitude, lng: atomic.longitude });
      if (d <= CORRELATION_RADIUS_M && (!best || d < best.d)) best = { d, c };
    }
    return best ? best.c : null;
  }

  // incidents / hazards near a congestion event are recorded as related (candidate causes)
  _linkAcrossFamilies(parent, now) {
    for (const other of this.correlated.values()) {
      if (other === parent || other.status === 'resolved' || other.family === parent.family) continue;
      if (now - (Date.parse(other.timestamp) || 0) > CORRELATION_WINDOW_MS) continue;
      const d = haversine({ lat: other.latitude, lng: other.longitude }, { lat: parent.latitude, lng: parent.longitude });
      if (d <= CORRELATION_RADIUS_M * 2) {
        parent.crossLinks = parent.crossLinks || [];
        other.crossLinks = other.crossLinks || [];
        if (!parent.crossLinks.includes(other.eventId)) parent.crossLinks.push(other.eventId);
        if (!other.crossLinks.includes(parent.eventId)) other.crossLinks.push(parent.eventId);
      }
    }
  }

  _recompute(parent) {
    const members = parent.relatedEvents.map((id) => this.atomic.get(id)).filter(Boolean);
    if (!members.length) return;
    const wSum = members.reduce((s, m) => s + Math.max(0.05, m.confidence), 0);
    parent.latitude = members.reduce((s, m) => s + m.latitude * Math.max(0.05, m.confidence), 0) / wSum;
    parent.longitude = members.reduce((s, m) => s + m.longitude * Math.max(0.05, m.confidence), 0) / wSum;
    parent.confidence = Math.round(combinedConfidence(members) * 100) / 100;
    const distinctSources = [...new Set(members.map((m) => m.source))];
    parent.sources = distinctSources;
    let sev = members.reduce((s, m) => (sevRank(m.severity) > sevRank(s) ? m.severity : s), 'info');
    if (distinctSources.length >= 3 && sevRank(sev) < sevRank('critical')) sev = SEVERITIES[sevRank(sev) + 1];
    parent.severity = sev;
    parent.timestamp = members.reduce((t, m) => (m.timestamp > t ? m.timestamp : t), parent.timestamp);
    const objs = new Map();
    members.forEach((m) => (m.objects || []).forEach((o) => {
      const k = o.class || o.type || o.id || JSON.stringify(o);
      objs.set(k, o);
    }));
    parent.objects = [...objs.values()];
    parent.evidence = members
      .flatMap((m) => (m.evidence || []).map((e) => ({ ...e, fromEvent: m.eventId, source: m.source, at: m.timestamp })))
      .slice(-MAX_EVIDENCE);
    parent.memberTypes = [...new Set(members.map((m) => m.type))];
    parent.provenance = members.some((m) => m.provenance === 'live') ? 'live'
      : members.some((m) => m.provenance === 'operator') ? 'operator'
        : members[0].provenance;
    parent.status = parent.status === 'resolved' ? 'resolved' : 'active';
    if (!parent.lifecycle) parent.lifecycle = 'DETECTED';
    if (parent.lifecycle === 'DETECTED' && distinctSources.length >= 2) {
      parent.lifecycle = 'CORRELATED';
      addTimeline(parent, 'Correlated', `sources: ${distinctSources.join(' + ')}; confidence ${parent.confidence}`);
    }
    this.persist(parent);
  }

  /** Mark stale events resolved. Call periodically. */
  sweep(now = Date.now()) {
    for (const c of this.correlated.values()) {
      if (c.status !== 'resolved' && now - (Date.parse(c.timestamp) || 0) > RESOLVE_AFTER_MS && !c.sticky) {
        c.status = 'resolved';
        c.lifecycle = 'RESOLVED';
        c.resolvedAt = new Date(now).toISOString();
        addTimeline(c, 'Resolved', `no new evidence for ${Math.round(RESOLVE_AFTER_MS / 60000)} min`);
        c.relatedEvents.forEach((id) => { const a = this.atomic.get(id); if (a) a.status = 'resolved'; });
        this.persist(c);
        this._emit(c);
      }
    }
    // bound memory: drop resolved events older than 2 h
    for (const [id, c] of this.correlated) {
      if (c.status === 'resolved' && now - (Date.parse(c.resolvedAt || c.timestamp) || 0) > 2 * 3600 * 1000) {
        c.relatedEvents.forEach((aid) => this.atomic.delete(aid));
        this.correlated.delete(id);
      }
    }
  }

  resolve(eventId, by) {
    const c = this.correlated.get(eventId);
    if (!c) return null;
    c.status = 'resolved';
    c.lifecycle = 'RESOLVED';
    c.resolvedAt = new Date().toISOString();
    c.resolvedBy = by || null;
    addTimeline(c, 'Resolved', 'resolved by operator', by);
    this.persist(c);
    this._emit(c);
    return c;
  }

  /** Operator lifecycle transition (INVESTIGATING / MITIGATING / RESOLVED). */
  transition(eventId, state, by, note) {
    const c = this.correlated.get(eventId);
    if (!c) return null;
    const target = String(state || '').toUpperCase();
    if (!OPERATOR_LIFECYCLE.includes(target)) {
      throw Object.assign(new Error(`lifecycle must be one of ${OPERATOR_LIFECYCLE.join(', ')}`), { statusCode: 400 });
    }
    if (c.status === 'resolved') throw Object.assign(new Error('event already resolved'), { statusCode: 409 });
    if (target === 'RESOLVED') return this.resolve(eventId, by);
    c.lifecycle = target;
    c.sticky = true; // operator-owned events are not auto-resolved
    addTimeline(c, target === 'INVESTIGATING' ? 'Investigating' : 'Mitigating', note, by);
    this.persist(c);
    this._emit(c);
    return c;
  }

  /** Decision / Action / Outcome entries from the coordinator or corridor service. */
  note(eventId, stage, text, by) {
    const c = this.correlated.get(eventId);
    if (!c) return null;
    const tl = c.timeline || [];
    if (tl.some((t) => t.stage === stage && t.note === text)) return c;
    addTimeline(c, stage, text, by);
    this.persist(c);
    return c;
  }

  search(q, { includeResolved = true } = {}) {
    const words = String(q || '').trim().toLowerCase().split(' ').filter(Boolean);
    return this.list({}).filter((e) => {
      if (!includeResolved && e.status === 'resolved') return false;
      const hay = [e.eventId, e.type, e.family, e.lifecycle, e.severity, e.description, ...(e.memberTypes || []), ...(e.sources || []),
        ...(e.objects || []).map((o) => o.class)].filter(Boolean).join(' ').toLowerCase();
      return words.every((w) => hay.includes(w));
    });
  }

  get(id) { return this.correlated.get(id) || this.atomic.get(id) || null; }

  list({ status, family, includeAtomic } = {}) {
    let items = [...this.correlated.values()];
    if (status) items = items.filter((e) => e.status === status);
    if (family) items = items.filter((e) => e.family === family);
    items.sort((a, b) => (a.timestamp < b.timestamp ? 1 : -1));
    if (includeAtomic) {
      return items.map((e) => ({ ...e, members: e.relatedEvents.map((id) => this.atomic.get(id)).filter(Boolean) }));
    }
    return items;
  }

  members(eventId) {
    const c = this.correlated.get(eventId);
    return c ? c.relatedEvents.map((id) => this.atomic.get(id)).filter(Boolean) : [];
  }

  restore(rows) {
    rows.forEach((e) => {
      if (e.kind === 'correlated') this.correlated.set(e.eventId, e);
      else this.atomic.set(e.eventId, e);
    });
  }
}

module.exports = {
  LIFECYCLE,
  traceId,
  createEvent,
  EventStore,
  combinedConfidence,
  FAMILY,
  SOURCES,
  SEVERITIES,
  CORRELATION_RADIUS_M,
};
