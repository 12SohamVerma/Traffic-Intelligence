/**
 * OBSERVE stage: round-robin YOLO inference per camera.
 *   - RTSP configured for a camera  -> provenance 'live'
 *   - otherwise recorded dataset frames (each camera gets its own disjoint slice of the frame set)
 *                                    -> provenance 'replay'
 * Every frame goes through the CCTV model (vehicles/persons) and, optionally, the COCO lane model
 * (animal scan). Results feed the congestion pipeline and the event store.
 */
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const FormData = require('form-data');

class Observer {
  constructor({ cameras, pythonBase, replayDir, rtspUrls, onObservation, onError, intervalMs, animalScan }) {
    this.cameras = cameras;
    this.pythonBase = pythonBase;
    this.replayDir = replayDir;
    this.rtspUrls = rtspUrls || {};
    this.onObservation = onObservation;
    this.onError = onError || (() => {});
    this.intervalMs = intervalMs || 5000;
    this.animalScan = animalScan !== false;
    this.cursor = 0;
    this.frameIdx = {};
    this.files = null;
    this.timer = null;
    this.busy = false;
    this.stats = { ticks: 0, ok: 0, failed: 0, lastError: null, lastAt: null };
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

  _nextReplayFrame(camIndex) {
    const files = this._replayFiles();
    const n = this.cameras.length;
    const mine = files.filter((_, i) => i % n === camIndex);
    if (!mine.length) return null;
    const k = (this.frameIdx[camIndex] || 0) % mine.length;
    this.frameIdx[camIndex] = k + 1;
    return path.join(this.replayDir, mine[k]);
  }

  async _detect(type, framePath, rtspUrl) {
    const q = new URLSearchParams({ type });
    if (rtspUrl) q.set('rtsp_url', rtspUrl);
    const url = `${this.pythonBase}/detect-json?${q.toString()}`;
    if (rtspUrl) {
      const r = await axios.post(url, {}, { timeout: 25000, headers: { 'Content-Type': 'application/json' } });
      return r.data;
    }
    const form = new FormData();
    form.append('image', fs.createReadStream(framePath));
    const r = await axios.post(url, form, { headers: form.getHeaders(), timeout: 25000, maxBodyLength: Infinity });
    return r.data;
  }

  async tick() {
    if (this.busy || !this.cameras.length) return;
    this.busy = true;
    const camIndex = this.cursor % this.cameras.length;
    this.cursor += 1;
    const cam = this.cameras[camIndex];
    this.stats.ticks += 1;
    try {
      const rtsp = this.rtspUrls[cam.id];
      const framePath = rtsp ? null : this._nextReplayFrame(camIndex);
      if (!rtsp && !framePath) throw new Error(`no frame source for ${cam.id} (replay dir empty or missing)`);
      const t0 = Date.now();
      const cctv = await this._detect('cctv', framePath, rtsp);
      const ms = Date.now() - t0;
      this.stats.lastInferenceMs = ms;
      this._inf = (this._inf || []).concat([ms]).slice(-50);
      this.stats.meanInferenceMs = Math.round(this._inf.reduce((a, b) => a + b, 0) / this._inf.length);
      let animals = null;
      if (this.animalScan) {
        try {
          const lane = await this._detect('lane', framePath, rtsp);
          animals = lane.detections || [];
        } catch (_) { animals = null; }
      }
      this.stats.ok += 1;
      this.stats.lastAt = new Date().toISOString();
      this.onObservation({
        cameraId: cam.id,
        timestamp: new Date().toISOString(),
        provenance: rtsp ? 'live' : 'replay',
        frameRef: rtsp ? `rtsp:${cam.id}` : `replay:${path.basename(framePath)}`,
        framePath: framePath || null,
        rtspUrl: rtsp || null,
        model: 'CCTVLAST.pt',
        detections: cctv.detections || [],
        imageSize: cctv.image_size || [640, 640],
        animalDetections: animals,
      });
    } catch (err) {
      this.stats.failed += 1;
      this.stats.lastError = err.message;
      this.onError(cam.id, err);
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
