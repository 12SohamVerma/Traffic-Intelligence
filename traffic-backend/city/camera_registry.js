/**
 * Camera registry — onboarding, configuration and health for every camera.
 *
 * sourceType: REPLAY (recorded dataset frames) | LIVE_RTSP (rtsp/http stream) | IMAGE (snapshot URL or file) | VIDEO (recorded file)
 * status (derived, never asserted):
 *   LIVE     LIVE_RTSP source with a successfully read frame in the last LIVE_WINDOW_MS
 *   REPLAY   recorded source (REPLAY / VIDEO / IMAGE file) with a recent successful frame
 *   OFFLINE  last attempts failed and nothing succeeded recently (reconnect with exponential backoff)
 *   UNKNOWN  never attempted / disabled
 */
const fs = require('fs');
const path = require('path');

const SOURCE_TYPES = ['REPLAY', 'LIVE_RTSP', 'IMAGE', 'VIDEO'];
const LIVE_WINDOW_MS = 60 * 1000;
const RECORDED_WINDOW_MS = 5 * 60 * 1000;
const MAX_BACKOFF_MS = 5 * 60 * 1000;
const BASE_BACKOFF_MS = 5 * 1000;
const ID_RE = /^[a-z0-9_-]{1,32}$/;
const MODELS = ['CCTVLAST.pt', 'CCTVOB.pt'];

function maskUrl(u) {
  if (!u) return null;
  return String(u).replace(/\/\/([^/@]+)@/, '//***@');
}

class CameraRegistry {
  /**
   * @param {object} o { db, defaults: [{id,name,lat,lng,angle}], replayDir, mediaDir, env }
   */
  constructor({ db, defaults, replayDir, mediaDir, env }) {
    this.db = db;
    this.replayDir = replayDir;
    this.mediaDir = mediaDir ? path.resolve(mediaDir) : null;
    // Normalize the caller's array in place: every module holding this array sees onboarding changes.
    this.cameras = defaults;
    defaults.forEach((c) => Object.assign(c, this._normalize({ ...c, sourceType: 'REPLAY' }, true)));
    this.health = {};
    this.listeners = [];
    const e = env || {};
    this.cameras.forEach((c) => {
      const rtsp = e[`RTSP_${c.id.toUpperCase()}`];
      if (rtsp) Object.assign(c, { sourceType: 'LIVE_RTSP', streamUrl: rtsp, configuredBy: 'env' });
    });
  }

  onChange(fn) { this.listeners.push(fn); }
  _emit(cam) { this.listeners.forEach((fn) => { try { fn(cam); } catch (_) {} }); }

  _normalize(c, isDefault) {
    return {
      id: c.id,
      name: c.name || c.id,
      location: c.location || null,
      lat: Number(c.lat),
      lng: Number(c.lng),
      angle: c.angle || null,
      sourceType: SOURCE_TYPES.includes(c.sourceType) ? c.sourceType : 'REPLAY',
      streamUrl: c.streamUrl || null,
      model: MODELS.includes(c.model) ? c.model : 'CCTVLAST.pt',
      enabled: c.enabled !== false,
      calibrationId: c.calibrationId || null,
      isDefault: !!isDefault,
      configuredBy: c.configuredBy || (isDefault ? 'config' : null),
      updatedAt: c.updatedAt || null,
    };
  }

  /** Restore operator configuration from SQLite (env RTSP_CAMx still wins). */
  async load(env) {
    if (!this.db) return;
    try {
      const rows = await this.db.dbQuery('SELECT json FROM cameras');
      rows.map((r) => JSON.parse(r.json)).forEach((saved) => {
        const i = this.cameras.findIndex((c) => c.id === saved.id);
        const merged = this._normalize(saved, i >= 0 && this.cameras[i].isDefault);
        if (i >= 0) {
          const envSet = this.cameras[i].configuredBy === 'env';
          Object.assign(this.cameras[i], merged, envSet ? { sourceType: 'LIVE_RTSP', streamUrl: this.cameras[i].streamUrl, configuredBy: 'env' } : {});
        } else {
          this.cameras.push(merged);
        }
      });
    } catch (err) {
      console.warn('[cameras] restore failed:', err.message);
    }
    void env;
  }

  get(id) { return this.cameras.find((c) => c.id === id) || null; }

  validate(f) {
    const err = (m) => Object.assign(new Error(m), { statusCode: 400 });
    if (!ID_RE.test(String(f.id || ''))) throw err('id must match [a-z0-9_-]{1,32}');
    const lat = Number(f.lat);
    const lng = Number(f.lng);
    if (!(lat >= -90 && lat <= 90) || !(lng >= -180 && lng <= 180)) throw err('valid lat/lng required');
    if (!SOURCE_TYPES.includes(f.sourceType)) throw err(`sourceType must be one of ${SOURCE_TYPES.join(', ')}`);
    if (f.model && !MODELS.includes(f.model)) throw err(`model must be one of ${MODELS.join(', ')}`);
    const url = f.streamUrl ? String(f.streamUrl) : '';
    if (f.sourceType === 'LIVE_RTSP' && !/^(rtsps?|https?):\/\//i.test(url)) throw err('LIVE_RTSP requires an rtsp://, rtsps:// or http(s):// stream URL');
    if (f.sourceType === 'IMAGE' && url && !/^https?:\/\//i.test(url) && !this._inMedia(url)) throw err('IMAGE source must be an http(s) snapshot URL or a file inside MEDIA_DIR');
    if (f.sourceType === 'VIDEO' && !this._inMedia(url)) throw err('VIDEO source must be a file inside MEDIA_DIR');
    if (f.sourceType === 'REPLAY' && url) throw err('REPLAY uses the replay dataset; streamUrl must be empty');
  }

  _inMedia(p) {
    if (!this.mediaDir || !p) return false;
    const abs = path.resolve(this.mediaDir, p);
    return abs.startsWith(this.mediaDir + path.sep) && fs.existsSync(abs);
  }

  resolveMedia(p) { return path.resolve(this.mediaDir, p); }

  async upsert(fields, user) {
    this.validate(fields);
    const i = this.cameras.findIndex((c) => c.id === fields.id);
    const prev = i >= 0 ? this.cameras[i] : null;
    if (prev && prev.configuredBy === 'env' && fields.sourceType !== 'LIVE_RTSP') {
      throw Object.assign(new Error(`camera ${fields.id} is configured by RTSP_${fields.id.toUpperCase()}; change the environment variable instead`), { statusCode: 409 });
    }
    const next = this._normalize({ ...(prev || {}), ...fields, configuredBy: user, updatedAt: new Date().toISOString() }, prev ? prev.isDefault : false);
    if (i >= 0) Object.assign(this.cameras[i], next); else this.cameras.push(next);
    this.health[next.id] = { consecutiveFailures: 0, lastError: null, nextRetryAt: 0, lastSeen: (this.health[next.id] || {}).lastSeen || null };
    if (this.db) {
      await this.db.dbRun('INSERT INTO cameras (camera_id, json, updated_at, updated_by) VALUES (?, ?, ?, ?) ON CONFLICT(camera_id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at, updated_by = excluded.updated_by',
        [next.id, JSON.stringify(next), next.updatedAt, user]);
    }
    this._emit(this.get(next.id));
    return this.get(next.id);
  }

  async remove(id, user) {
    const c = this.get(id);
    if (!c) return null;
    if (c.isDefault) {
      // defaults are disabled, not deleted, so history stays attributable
      return this.upsert({ ...c, enabled: false }, user);
    }
    this.cameras.splice(this.cameras.indexOf(c), 1);
    if (this.db) await this.db.dbRun('DELETE FROM cameras WHERE camera_id = ?', [id]);
    this._emit({ id, removed: true });
    return { id, removed: true };
  }

  // ---------- health ----------
  shouldAttempt(id, now = Date.now()) {
    const c = this.get(id);
    if (!c || !c.enabled) return false;
    const h = this.health[id];
    return !h || !h.nextRetryAt || now >= h.nextRetryAt;
  }

  noteSuccess(id, info) {
    const prevStatus = this.status(id);
    const h = this.health[id] || {};
    this.health[id] = { ...h, consecutiveFailures: 0, lastError: null, nextRetryAt: 0, lastSeen: new Date().toISOString(), lastLatencyMs: info && info.latencyMs != null ? info.latencyMs : h.lastLatencyMs };
    if (prevStatus !== this.status(id)) this._emit(this.get(id));
  }

  noteFailure(id, err) {
    const prevStatus = this.status(id);
    const h = this.health[id] || {};
    const n = (h.consecutiveFailures || 0) + 1;
    const backoff = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** (n - 1));
    this.health[id] = { ...h, consecutiveFailures: n, lastError: String(err && err.message ? err.message : err).slice(0, 200), lastFailureAt: new Date().toISOString(), nextRetryAt: Date.now() + backoff };
    if (prevStatus !== this.status(id)) this._emit(this.get(id));
  }

  status(id, now = Date.now()) {
    const c = this.get(id);
    if (!c || !c.enabled) return 'UNKNOWN';
    const h = this.health[id];
    if (!h || (!h.lastSeen && !h.consecutiveFailures)) return 'UNKNOWN';
    const age = h.lastSeen ? now - Date.parse(h.lastSeen) : Infinity;
    if (c.sourceType === 'LIVE_RTSP') return age <= LIVE_WINDOW_MS ? 'LIVE' : h.consecutiveFailures ? 'OFFLINE' : 'UNKNOWN';
    if (age <= RECORDED_WINDOW_MS) return 'REPLAY';
    return h.consecutiveFailures ? 'OFFLINE' : 'UNKNOWN';
  }

  provenanceOf(id) {
    const c = this.get(id);
    if (!c) return 'none';
    return { REPLAY: 'replay', LIVE_RTSP: 'live', IMAGE: 'image', VIDEO: 'video' }[c.sourceType];
  }

  /** Public view — stream credentials are never exposed; viewers get no stream URL at all. */
  view(c, { role } = {}) {
    const h = this.health[c.id] || {};
    return {
      cameraId: c.id,
      id: c.id,
      name: c.name,
      location: c.location,
      lat: c.lat,
      lng: c.lng,
      angle: c.angle,
      sourceType: c.sourceType,
      streamUrl: role === 'admin' || role === 'operator' ? maskUrl(c.streamUrl) : undefined,
      status: this.status(c.id),
      model: c.model,
      enabled: c.enabled,
      calibrationId: c.calibrationId,
      lastSeen: h.lastSeen || null,
      health: {
        consecutiveFailures: h.consecutiveFailures || 0,
        lastError: h.lastError || null,
        nextRetryAt: h.nextRetryAt ? new Date(h.nextRetryAt).toISOString() : null,
        lastLatencyMs: h.lastLatencyMs ?? null,
      },
      configuredBy: c.configuredBy,
    };
  }

  list(opts) { return this.cameras.map((c) => this.view(c, opts)); }
}

module.exports = { CameraRegistry, SOURCE_TYPES, maskUrl, MODELS };
