/**
 * Node.js bridge to Python AI modules (detection, tracking, prediction).
 * Use this to plug AI into existing /api/ai/* routes without changing API shape.
 *
 * Prerequisites:
 *   - Python 3.8+ with ai_models/requirements.txt installed
 *   - From traffic-backend: pip install -r ai_models/requirements.txt
 *
 * Usage in server.js:
 *   const aiBridge = require('./ai_bridge');
 *   // Optional: merge AI result into getCombinedFrame()
 *   aiBridge.runDetect('cam1', framePath).then(result => { ... });
 */

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const axios = require('axios');
const FormData = require('form-data');

const AI_DIR = path.join(__dirname, 'ai_models');
const BRIDGE_SCRIPT = path.join(AI_DIR, 'run_ai_bridge.py');
const PYTHON = process.env.PYTHON_PATH || 'python3';
const PYTHON_AI_DETECT_URL = process.env.PYTHON_AI_DETECT_URL || 'http://127.0.0.1:5000/detect';

function withEndpoint(baseOrDetectUrl, endpointPath) {
  // Accept either "http://host:5000" or "http://host:5000/detect"
  try {
    const u = new URL(baseOrDetectUrl);
    u.pathname = endpointPath;
    u.search = '';
    return u.toString();
  } catch (_) {
    return baseOrDetectUrl;
  }
}

function runBridge(input) {
  return new Promise((resolve, reject) => {
    const proc = spawn(PYTHON, [BRIDGE_SCRIPT], {
      cwd: path.dirname(BRIDGE_SCRIPT),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (d) => { stdout += d.toString(); });
    proc.stderr.on('data', (d) => { stderr += d.toString(); });
    proc.on('error', (err) => reject(err));
    proc.on('close', (code) => {
      try {
        const out = JSON.parse(stdout || '{}');
        if (code !== 0) {
          reject(new Error(out.error || stderr || `exit ${code}`));
        } else {
          resolve(out);
        }
      } catch (e) {
        reject(new Error(stderr || stdout || e.message));
      }
    });
    proc.stdin.write(JSON.stringify(input));
    proc.stdin.end();
  });
}

/**
 * Run detection on a frame (file path or base64 image).
 * Returns API-shaped object: { lanes, priority_vehicles, congestion_segment, density, congestion_level, updatedAt, junctionId }.
 * @param {string} cameraId - e.g. 'cam1'
 * @param {{ framePath?: string, frameBase64?: string, lat?: number, lng?: number }} opts
 */
async function runDetect(cameraId, opts = {}) {
  const payload = {
    action: 'detect',
    camera_id: cameraId,
    lat: opts.lat,
    lng: opts.lng,
  };
  if (opts.framePath) payload.frame_path = opts.framePath;
  if (opts.frameBase64) payload.frame_b64 = opts.frameBase64;
  return runBridge(payload);
}

/**
 * Update tracker with detections; returns tracks.
 * @param {string} cameraId
 * @param {Array<{bbox: number[], class_name?: string, confidence?: number}>} detections
 */
async function runTrack(cameraId, detections) {
  return runBridge({ action: 'track', camera_id: cameraId, detections });
}

/**
 * LSTM flow prediction for a segment.
 * @param {string} segmentId - e.g. 'cam1' or 'R1'
 * @param {number[]} [history] - optional time series; if omitted, Python uses CSV history
 */
async function runPredict(segmentId, history = null) {
  const payload = { action: 'predict', segment_id: segmentId };
  if (history && Array.isArray(history)) payload.history = history;
  return runBridge(payload);
}

/**
 * Append one value to CSV for LSTM training/history.
 * @param {string} segmentId
 * @param {number} value - e.g. density 0–1 or vehicle count
 */
async function appendHistory(segmentId, value) {
  return runBridge({ action: 'append_history', segment_id: segmentId, value });
}

/**
 * Check if AI bridge is available (Python + script present).
 */
function isAvailable() {
  return fs.existsSync(BRIDGE_SCRIPT);
}

/**
 * Send image file to Python AI API and return JSON response.
 * @param {string} imagePath
 */
async function detectFromAI(imagePath) {
  if (!imagePath) {
    const err = new Error('imagePath is required');
    err.statusCode = 400;
    throw err;
  }

  if (!fs.existsSync(imagePath)) {
    const err = new Error(`Image not found: ${imagePath}`);
    err.statusCode = 400;
    throw err;
  }

  const form = new FormData();
  form.append('image', fs.createReadStream(imagePath));

  const jsonUrl = withEndpoint(PYTHON_AI_DETECT_URL, '/detect-json');

  try {
    const response = await axios.post(jsonUrl, form, {
      headers: form.getHeaders(),
      timeout: 30000,
    });
    return response.data;
  } catch (error) {
    const details =
      error?.response?.data?.error ||
      error?.response?.data?.message ||
      error.message ||
      'AI detection failed';
    const err = new Error(`AI detection failed: ${details}`);
    err.statusCode = error?.response?.status || 502;
    throw err;
  }
}

/**
 * Send image file to Python AI API and return annotated image bytes.
 * @param {string|null} imagePath
 * @param {string} [feedType='cctv']
 * @param {string|null} [rtspUrl=null]
 * @returns {Promise<{buffer: Buffer, contentType: string}>}
 */
async function detectImageFromAI(imagePath, feedType = 'cctv', rtspUrl = null) {
  if (!imagePath && !rtspUrl) {
    const err = new Error('imagePath or rtspUrl is required');
    err.statusCode = 400;
    throw err;
  }
  if (imagePath && !fs.existsSync(imagePath)) {
    const err = new Error(`Image not found: ${imagePath}`);
    err.statusCode = 400;
    throw err;
  }

  const form = new FormData();
  if (imagePath) form.append('image', fs.createReadStream(imagePath));
  const query = new URLSearchParams();
  query.set('type', String(feedType || 'cctv'));
  if (rtspUrl) query.set('rtsp_url', String(rtspUrl));
  const baseImgUrl = withEndpoint(PYTHON_AI_DETECT_URL, '/detect-image');
  const detectUrl = `${baseImgUrl}?${query.toString()}`;

  try {
    const response = await axios.post(detectUrl, form, {
      headers: form.getHeaders(),
      timeout: 30000,
      responseType: 'arraybuffer',
    });
    return {
      buffer: Buffer.from(response.data),
      contentType: response.headers['content-type'] || 'image/jpeg',
    };
  } catch (error) {
    const details =
      error?.response?.data?.error ||
      error?.response?.data?.message ||
      error.message ||
      'AI detection failed';
    const err = new Error(`AI detection failed: ${details}`);
    err.statusCode = error?.response?.status || 502;
    throw err;
  }
}

module.exports = {
  runBridge,
  runDetect,
  runTrack,
  runPredict,
  appendHistory,
  isAvailable,
  detectFromAI,
  detectImageFromAI,
};
