/**
 * OBSERVE stage: round-robin YOLO inference per camera, driven by the camera registry.
 *   REPLAY     recorded dataset frames (each replay camera gets its own disjoint slice)  → provenance 'replay'
 *   LIVE_RTSP  rtsp/http stream read by the AI service                                    → provenance 'live'
 *   IMAGE      http(s) snapshot URL or file in MEDIA_DIR                                   → provenance 'image'
 *   VIDEO      recorded file in MEDIA_DIR, read sequentially (position advances)          → provenance 'video'
 * Failures are reported to the registry, which applies exponential reconnect backoff so one
 * unreachable stream never stalls the others.
 */
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const FormData = require('form-data');

class Observer {
  constructor({ registry, pythonBase, replayDir, onObservation, onError, intervalMs, animalScan, serviceToken, isActive }) {
    this.registry = registry;
    this.pythonBase = pythonBase;
    this.replayDir = replayDir;
    this.onObservation = onObservation;
    this.onError = onError || (() => {});
    this.intervalMs = intervalMs || 5000;
    this.animalScan = animalScan !== false;
    this.serviceToken = serviceToken || null;
    this.isActive = isActive || (() => true);
    this.cursor = 0;
    this.frameIdx = {};
    this.videoPos = {};
    this.files = null;
    this.timer = null;
    this.busy = false;
    this.stats = { ticks: 0, ok: 0, failed: 0, lastError: null, lastAt: null };
  }

  get cameras() { return this.registry.cameras; }

  _headers(extra) {
    return { ...(extra || {}), ...(this.serviceToken ? { 'X-Service-Token': this.serviceToken } : {}) };
  }

  _replayFiles() {
    if (this.files) return this.files;
    try {
      this.files = fs.existsSync(this.replayDir)
        ? fs.readdirSync(this.replayDir).filter((n) => /\.(jpe?g|png)$/i.test(n)).sort()
        : [];
    } catch (_) {
      this.files = [];
    }
    return this.files;
  }

  _nextReplayFrame(cam) {
    const replayCams = this.cameras.filter((c) => c.sourceType === 'REPLAY');
    const slot = replayCams.indexOf(cam);
    const n = Math.max(1, replayCams.length);
    const mine = this._replayFiles().filter((_, i) => i % n === slot);
    if (!mine.length) return null;
    const k = (this.frameIdx[cam.id] || 0) % mine.length;
    this.frameIdx[cam.id] = k + 1;
    return path.join(this.replayDir, mine[k]);
  }

  /** Resolve what to send to the AI service for this camera. */
  async _source(cam) {
    if (cam.sourceType === 'REPLAY') {
      const f = this._nextReplayFrame(cam);
      if (!f) throw new Error('replay dataset empty or missing');
      return { kind: 'file', file: f, frameRef: `replay:${path.basename(f)}` };
    }
    if (cam.sourceType === 'LIVE_RTSP') return { kind: 'stream', url: cam.streamUrl, frameRef: `live:${cam.id}:${Date.now()}` };
    if (cam.sourceType === 'VIDEO') {
      const pos = this.videoPos[cam.id] || 0;
      return { kind: 'stream', url: this.registry.resolveMedia(cam.streamUrl), posMs: pos, frameRef: `video:${path.basename(cam.streamUrl)}@${pos}ms` };
    }
    if (/^https?:\/\//i.test(cam.streamUrl || '')) {
      const r = await axios.get(cam.streamUrl, { responseType: 'arraybuffer', timeout: 10000, maxContentLength: 15 * 1024 * 1024 });
      return { kind: 'buffer', buffer: Buffer.from(r.data), frameRef: `image:${cam.id}:${Date.now()}` };
    }
    return { kind: 'file', file: this.registry.resolveMedia(cam.streamUrl), frameRef: `image:${path.basename(cam.streamUrl || '')}` };
  }

  async _detect(type, src, model) {
    const q = new URLSearchParams({ type });
    if (model && type === 'cctv') q.set('model', model);
    if (src.kind === 'stream') {
      q.set('rtsp_url', src.url);
      if (src.posMs != null) q.set('video_pos_ms', String(src.posMs));
      const r = await axios.post(`${this.pythonBase}/detect-json?${q}`, {}, { timeout: 25000, headers: this._headers({ 'Content-Type': 'application/json' }) });
      return r.data;
    }
    const form = new FormData();
    if (src.kind === 'buffer') form.append('image', src.buffer, { filename: 'frame.jpg' });
    else form.append('image', fs.createReadStream(src.file));
    const r = await axios.post(`${this.pythonBase}/detect-json?${q}`, form, { headers: this._headers(form.getHeaders()), timeout: 25000, maxBodyLength: Infinity });
    return r.data;
  }

  _nextCamera() {
    const n = this.cameras.length;
    for (let k = 0; k < n; k++) {
      const cam = this.cameras[this.cursor % n];
      this.cursor += 1;
      if (this.registry.shouldAttempt(cam.id)) return cam;
    }
    return null;
  }

  async tick() {
    if (this.busy || !this.cameras.length || !this.isActive()) return;
    const cam = this._nextCamera();
    if (!cam) return;
    this.busy = true;
    this.stats.ticks += 1;
    try {
      const src = await this._source(cam);
      const t0 = Date.now();
      const cctv = await this._detect('cctv', src, cam.model);
      const ms = Date.now() - t0;
      this.stats.lastInferenceMs = ms;
      this._inf = (this._inf || []).concat([ms]).slice(-50);
      this.stats.meanInferenceMs = Math.round(this._inf.reduce((a, b) => a + b, 0) / this._inf.length);
      let animals = null;
      if (this.animalScan) {
        try {
          animals = (await this._detect('lane', src)).detections || [];
        } catch (_) { animals = null; }
      }
      if (cam.sourceType === 'VIDEO') this.videoPos[cam.id] = (this.videoPos[cam.id] || 0) + this.intervalMs;
      this.stats.ok += 1;
      this.stats.lastAt = new Date().toISOString();
      this.registry.noteSuccess(cam.id, { latencyMs: ms });
      this.onObservation({
        cameraId: cam.id,
        timestamp: new Date().toISOString(),
        provenance: this.registry.provenanceOf(cam.id),
        sourceType: cam.sourceType,
        frameRef: src.frameRef,
        framePath: src.kind === 'file' ? src.file : null,
        rtspUrl: src.kind === 'stream' ? src.url : null,
        videoPosMs: src.posMs ?? null,
        model: cam.model,
        detections: cctv.detections || [],
        imageSize: cctv.image_size || [640, 640],
        animalDetections: animals,
      });
    } catch (err) {
      if (cam.sourceType === 'VIDEO' && this.videoPos[cam.id]) this.videoPos[cam.id] = 0; // end of file → loop
      this.stats.failed += 1;
      const msg = (err.response && err.response.data && err.response.data.error) || err.message;
      this.stats.lastError = `${cam.id}: ${msg}`;
      this.registry.noteFailure(cam.id, msg);
      this.onError(cam.id, new Error(msg));
    } finally {
      this.busy = false;
    }
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => { this.tick().catch(() => {}); }, this.intervalMs);
    setTimeout(() => this.tick().catch(() => {}), 1500);
  }

  stop() { clearInterval(this.timer); this.timer = null; }
}

module.exports = { Observer };
