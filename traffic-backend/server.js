const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const cookieParser = require('cookie-parser');
const { detectImageFromAI, runPredict, isAvailable: aiBridgeAvailable } = require('./ai_bridge');
const { runAgenticDecisions } = require('./traffic_agent');
const { explainTraffic, answerVoiceCommand } = require('./traffic_llm');
const { coordinateAgents } = require('./multi_agent_coordinator');
const { runLangChainWorkflow, runRlSignal, runLlmPython, isAvailable: advancedAiAvailable } = require('./advanced_ai_bridge');
const monitoring = require('./monitoring');
const axios = require('axios');

const PYTHON_AI_BASE = (process.env.PYTHON_AI_DETECT_URL || 'http://127.0.0.1:5000/detect').replace(/\/detect(\?.*)?$/i, '');

// Latest YOLO / Flask detection cache (feeds agentic layer; does not replace YOLO)
const latestYoloByCamera = new Map();
const predictionCache = new Map();
const recentAnimalAlerts = [];
const MAX_ANIMAL_ALERTS = 10;

const { dbRun, dbQuery } = require('./database');

// Load recent animal alerts from SQLite on startup
dbQuery('SELECT * FROM alerts WHERE type = ? ORDER BY timestamp DESC LIMIT ?', ['animal_crossing', MAX_ANIMAL_ALERTS])
  .then((rows) => {
    rows.forEach((r) => {
      recentAnimalAlerts.push({
        id: r.id,
        type: r.type,
        cameraId: r.cameraId,
        cameraName: r.cameraName,
        lat: r.lat,
        lng: r.lng,
        animal: r.message.split(' crossing ')[0] || 'Animal',
        message: r.message,
        timestamp: r.timestamp,
        severity: r.severity || 'high',
      });
    });
    console.log('Loaded', recentAnimalAlerts.length, 'animal alerts from SQLite.');
  })
  .catch((err) => {
    console.error('Failed to load animal alerts from SQLite:', err.message);
  });

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' }
});

// ----- Auth: JWT & SQLite (Phase 8.3) -----
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { dbGet } = require('./database');

const SESSION_COOKIE = 'traffic_session';
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  console.warn('WARNING: JWT_SECRET environment variable is not set. Generating a dynamic runtime secret.');
}
const SECRET = JWT_SECRET || require('crypto').randomBytes(32).toString('hex');

function getSession(req) {
  const token = req.cookies && req.cookies[SESSION_COOKIE];
  if (!token) return null;
  try {
    const payload = jwt.verify(token, SECRET);
    
    // Update last_seen asynchronously in SQLite (non-blocking)
    const now = new Date().toISOString();
    dbRun('UPDATE user_sessions SET last_seen = ? WHERE session_id = ?', [now, payload.sessionId])
      .catch(() => {});

    return {
      username: payload.username,
      role: payload.role,
      sessionId: payload.sessionId,
    };
  } catch (e) {
    return null;
  }
}

function requireAuth(req, res, next) {
  const session = getSession(req);
  if (session) {
    req.user = session;
    return next();
  }
  return res.status(401).json({ error: 'Unauthorized', message: 'Please log in.' });
}

function requireRole(roles) {
  return (req, res, next) => {
    const session = getSession(req);
    if (!session) {
      return res.status(401).json({ error: 'Unauthorized', message: 'Please log in.' });
    }
    if (!roles.includes(session.role)) {
      return res.status(403).json({ error: 'Forbidden', message: 'Insufficient role permissions.' });
    }
    req.user = session;
    next();
  };
}

const helmet = require('helmet');
const rateLimit = require('express-rate-limit');

const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  message: { error: 'Too many requests', message: 'Rate limit exceeded, please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
});

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: { error: 'Too many login attempts', message: 'Rate limit exceeded, please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
});

app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors({ origin: true, credentials: true }));
app.use(express.json());
app.use(cookieParser());

app.use('/api/ai/', apiLimiter);
app.use('/api/login', loginLimiter);

// Serve root HTML (login, traffic-dashboard, traffic-management) from parent folder
app.use(express.static(path.join(__dirname, '..')));
// Serve traffic-public (index, ai-dashboard, etc.) - more specific paths
app.use('/public', express.static(path.join(__dirname, '..', 'traffic-public')));

// Compatibility routes: allow accessing traffic-public files at root
// (Many pages link to /index.html and /ai-dashboard.html directly.)
app.get('/index.html', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'traffic-public', 'index.html'));
});

app.get('/ai-dashboard.html', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'traffic-public', 'ai-dashboard.html'));
});

app.get('/ai-operations-center.html', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'ai-operations-center.html'));
});

app.get('/ai-view.html', (req, res) => {
  res.redirect(302, '/ai-operations-center.html');
});

app.get('/sw.js', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'traffic-public', 'sw.js'));
});

// Default route: redirect to login
app.get('/', (req, res) => {
  if (getSession(req)) {
    return res.redirect('/traffic-dashboard.html');
  }
  res.redirect('/login.html');
});

// Auth API
app.post('/api/login', async (req, res) => {
  const { username, password } = req.body || {};
  const uname = String(username || '').trim();
  const pwd = String(password || '');

  if (!uname || !pwd) {
    return res.status(400).json({ ok: false, message: 'Username and password are required.' });
  }

  try {
    const user = await dbGet('SELECT * FROM users WHERE username = ?', [uname]);
    if (!user) {
      return res.status(401).json({ ok: false, message: 'Invalid username or password.' });
    }

    const match = bcrypt.compareSync(pwd, user.password_hash);
    if (!match) {
      return res.status(401).json({ ok: false, message: 'Invalid username or password.' });
    }

    const sessionId = require('crypto').randomBytes(24).toString('hex');
    const token = jwt.sign({ username: user.username, role: user.role, sessionId }, SECRET, { expiresIn: '24h' });

    // Store session in SQLite user_sessions table
    const ip = req.ip || req.headers['x-forwarded-for'] || req.socket.remoteAddress || '127.0.0.1';
    const now = new Date().toISOString();
    dbRun(
      'INSERT INTO user_sessions (session_id, username, role, login_time, last_seen, ip_address) VALUES (?, ?, ?, ?, ?, ?)',
      [sessionId, user.username, user.role, now, now, ip]
    ).catch((err) => console.error('Failed to save session to SQLite:', err.message));

    // Audit log login success
    dbRun('INSERT INTO audit_log (timestamp, username, action, resource, result) VALUES (?, ?, ?, ?, ?)', [
      now, user.username, 'login', 'session', 'success'
    ]).catch(() => {});

    res.cookie(SESSION_COOKIE, token, {
      httpOnly: true,
      maxAge: 24 * 60 * 60 * 1000,
      sameSite: 'lax',
      path: '/'
    });

    res.json({ ok: true, username: user.username, role: user.role, redirect: '/traffic-dashboard.html' });
  } catch (err) {
    console.error('Login error:', err.message);
    res.status(500).json({ ok: false, message: 'Internal server error.' });
  }
});

app.post('/api/logout', (req, res) => {
  const session = getSession(req);
  if (session) {
    const now = new Date().toISOString();
    // Audit log logout
    dbRun('INSERT INTO audit_log (timestamp, username, action, resource, result) VALUES (?, ?, ?, ?, ?)', [
      now, session.username, 'logout', 'session', 'success'
    ]).catch(() => {});

    // Delete session from SQLite
    dbRun('DELETE FROM user_sessions WHERE session_id = ?', [session.sessionId])
      .catch((err) => console.error('Failed to delete user session:', err.message));
  }
  res.clearCookie(SESSION_COOKIE, { path: '/' });
  res.json({ ok: true });
});

app.get('/api/me', (req, res) => {
  const session = getSession(req);
  if (!session) return res.status(401).json({ error: 'Unauthorized' });
  res.json({ ok: true, username: session.username, role: session.role });
});

app.get('/api/auth/profile', requireAuth, (req, res) => {
  const role = req.user.role || 'viewer';
  const rolePermissions = {
    admin: ['*'],
    operator: ['operational_controls', 'incident_management'],
    viewer: ['read_only']
  };
  res.json({
    username: req.user.username,
    role: role,
    permissions: rolePermissions[role] || ['read_only']
  });
});

app.get('/api/config', requireAuth, async (req, res) => {
  try {
    const rows = await dbQuery('SELECT * FROM system_config');
    res.json({ ok: true, config: rows });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/config', requireRole(['admin']), async (req, res) => {
  const { key, value } = req.body || {};
  if (!key) return res.status(400).json({ ok: false, error: 'key is required' });
  try {
    const now = new Date().toISOString();
    await dbRun(
      'INSERT INTO system_config (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
      [key, String(value), now]
    );
    // Audit log
    dbRun('INSERT INTO audit_log (timestamp, username, action, resource, result) VALUES (?, ?, ?, ?, ?)', [
      now, req.user.username, 'update_config', 'system_config:' + key, 'success'
    ]).catch(() => {});

    res.json({ ok: true, message: 'Configuration saved' });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

const PORT = process.env.PORT || 3000;
const OSRM_BASE = 'https://router.project-osrm.org/route/v1';

// Camera list (360° coverage - 6 cameras around area)
const CAMERAS = [
  { id: 'cam1', name: 'North - Junction A', lat: 28.6239, lng: 77.2090, angle: '0°' },
  { id: 'cam2', name: 'NE - Ring Road', lat: 28.6269, lng: 77.2150, angle: '60°' },
  { id: 'cam3', name: 'East - Highway', lat: 28.6189, lng: 77.2220, angle: '120°' },
  { id: 'cam4', name: 'South - Sector 18', lat: 28.6089, lng: 77.2090, angle: '180°' },
  { id: 'cam5', name: 'SW - Main Ave', lat: 28.6129, lng: 77.1980, angle: '240°' },
  { id: 'cam6', name: 'West - Park Rd', lat: 28.6189, lng: 77.1960, angle: '300°' }
];

// Optional: map camera IDs to real HTTP/MJPEG snapshot URLs (CCTV / RTSP gateway)
// Edit these URLs to match your real cameras. Leave empty to keep simulated feed.
// Example: 'cam1': 'http://192.168.1.50:8080/video'
const CAMERA_STREAM_URLS = {
  // cam1: 'http://<camera-ip-1>/snapshot.jpg',
  // cam2: 'http://<camera-ip-2>/snapshot.jpg',
  // ...
};

// RTSP IP cameras — real-time OpenCV + YOLO via Flask /rtsp/mjpeg/:id
const CAMERA_RTSP_URLS = {
  // cam1: 'rtsp://user:pass@192.168.1.50:554/stream1',
  // cam2: 'rtsp://192.168.1.51:554/h264',
};

let llmCache = { reasoning: '', provider: 'template', updatedAt: 0 };
let langchainCache = { steps: [], conclusion: '', updatedAt: 0 };
let rlCache = { green_seconds: 25, junction_id: 'cam1', updatedAt: 0 };

// Store latest GPS from clients (for accuracy / multi-device)
const recentLocations = new Map();

// REST: list cameras
app.get('/api/cameras', (req, res) => {
  res.json({ cameras: CAMERAS });
});

// REST: submit GPS location (high accuracy)
app.post('/api/location', requireRole(['admin', 'operator']), (req, res) => {
  const { lat, lng, accuracy, userId = 'user' } = req.body;
  if (typeof lat !== 'number' || typeof lng !== 'number') {
    return res.status(400).json({ error: 'lat and lng required' });
  }
  recentLocations.set(userId, {
    lat,
    lng,
    accuracy: accuracy || null,
    timestamp: Date.now()
  });

  // Log audit
  dbRun('INSERT INTO audit_log (timestamp, username, action, resource, result) VALUES (?, ?, ?, ?, ?)', [
    new Date().toISOString(), req.user.username, 'update_location', 'userId:' + userId, 'success'
  ]).catch(() => {});

  res.json({ ok: true, lat, lng });
});

// REST: get latest location (optional)
app.get('/api/location', (req, res) => {
  const userId = req.query.userId || 'user';
  const loc = recentLocations.get(userId);
  if (!loc) return res.status(404).json({ error: 'No location' });
  res.json(loc);
});

// Live CCTV frame:
// - If CAMERA_STREAM_URLS[cam.id] is configured, embed that URL as <img> and refresh it.
// - Otherwise, return a simple simulated HTML placeholder.
app.get('/api/camera/:id/frame', (req, res) => {
  const cam = CAMERAS.find(c => c.id === req.params.id);
  if (!cam) return res.status(404).send('Camera not found');

  const streamUrl = CAMERA_STREAM_URLS[cam.id];
  const rtspUrl = CAMERA_RTSP_URLS[cam.id];

  // RTSP live stream → Flask MJPEG + YOLO (real inference)
  if (rtspUrl) {
    const mjpegProxy = `${PYTHON_AI_BASE}/rtsp/mjpeg/${cam.id}?url=${encodeURIComponent(rtspUrl)}`;
    const html = `<!DOCTYPE html><html><head><meta charset="utf-8">
<style>body{margin:0;background:#000}img{width:100vw;height:100vh;object-fit:cover}</style></head>
<body><img src="${mjpegProxy}" alt="RTSP ${cam.name}"></body></html>`;
    res.setHeader('Content-Type', 'text/html');
    return res.send(html);
  }

  // Create HTML snippets for YOLO-style overlays on top of camera feed.
  function buildDetectionBoxesScript() {
    return `
function randomDetections(){
  var labels = ['car', 'truck', 'bus', 'bike', 'person'];
  var n = 2 + Math.floor(Math.random() * 4);
  var arr = [];
  for (var i = 0; i < n; i++) {
    var w = 14 + Math.random() * 20;
    var h = 12 + Math.random() * 20;
    var x = Math.random() * (96 - w);
    var y = Math.random() * (96 - h);
    var conf = (0.55 + Math.random() * 0.4).toFixed(2);
    arr.push({ x: x, y: y, w: w, h: h, label: labels[Math.floor(Math.random() * labels.length)], conf: conf });
  }
  return arr;
}
function renderDetections(items){
  var overlay = document.getElementById('yolo-overlay');
  if(!overlay) return;
  overlay.innerHTML = '';
  items.forEach(function(d){
    var box = document.createElement('div');
    box.className = 'yolo-box';
    box.style.left = d.x + '%';
    box.style.top = d.y + '%';
    box.style.width = d.w + '%';
    box.style.height = d.h + '%';
    var lbl = document.createElement('div');
    lbl.className = 'yolo-label';
    lbl.textContent = d.label + ' ' + d.conf;
    box.appendChild(lbl);
    overlay.appendChild(box);
  });
}
setInterval(function(){ renderDetections(randomDetections()); }, 1200);
window.addEventListener('load', function(){ renderDetections(randomDetections()); });
`;
  }

  // Real camera mode: refresh snapshot URL + draw simulated detection overlay
  if (streamUrl) {
    const html = `<!DOCTYPE html><html><head><meta charset="utf-8">
<style>
body{margin:0;background:#000;display:flex;align-items:center;justify-content:center;min-height:100vh}
.feed-wrap{position:relative;width:100vw;height:100vh}
#cctv-img{width:100%;height:100%;object-fit:cover;display:block}
#yolo-overlay{position:absolute;inset:0;pointer-events:none}
.yolo-box{position:absolute;border:2px solid #00ff66;box-shadow:0 0 10px rgba(0,255,102,.4)}
.yolo-label{position:absolute;top:-18px;left:0;background:#00ff66;color:#001b0a;padding:1px 5px;font:600 11px/1.3 monospace}
</style>
<script>
  function refreshFrame(){
    var img=document.getElementById('cctv-img');
    if(!img) return;
    var base='${streamUrl.replace(/'/g, "\\'")}';
    img.src = base + (base.indexOf('?')===-1?'?':'&') + 't=' + Date.now();
  }
  setInterval(refreshFrame, 1000);
  window.onload = refreshFrame;
  ${buildDetectionBoxesScript()}
</script>
</head>
<body>
  <div class="feed-wrap">
    <img id="cctv-img" alt="CCTV ${cam.name}">
    <div id="yolo-overlay"></div>
  </div>
</body></html>`;
    res.setHeader('Content-Type', 'text/html');
    return res.send(html);
  }

  // Fallback: existing simulated feed
  const now = new Date().toISOString();
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8">
<style>
body{margin:0;background:#111;color:#0f0;font-family:monospace;display:flex;align-items:center;justify-content:center;min-height:100vh}
.feed-wrap{position:relative;width:100vw;height:100vh;background:#020602}
.hud{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;flex-direction:column;pointer-events:none}
.title{font-size:20px;font-weight:600;color:#00ff66;text-shadow:0 0 12px rgba(0,255,102,.5)}
.stamp{font-size:12px;color:#8affb3}
.hint{margin-top:8px;padding:6px 8px;border:1px solid #14532d;background:rgba(0,0,0,.4)}
#yolo-overlay{position:absolute;inset:0;pointer-events:none}
.yolo-box{position:absolute;border:2px solid #00ff66;box-shadow:0 0 12px rgba(0,255,102,.35)}
.yolo-label{position:absolute;top:-18px;left:0;background:#00ff66;color:#001b0a;padding:1px 5px;font:600 11px/1.3 monospace}
</style>
<script>
  ${buildDetectionBoxesScript()}
</script>
</head>
<body>
  <div class="feed-wrap">
    <div id="yolo-overlay"></div>
    <div class="hud">
      <div class="title">CCTV ${cam.name}</div>
      <div class="stamp">LIVE • ${now}</div>
      <div class="hint">YOLO-style automatic detection overlay (simulated)</div>
    </div>
  </div>
</body></html>`;
  res.setHeader('Content-Type', 'text/html');
  res.send(html);
});

// Health
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', time: new Date().toISOString() });
});

app.get('/api/monitoring/health', async (req, res) => {
  try {
    const health = await monitoring.probeServices();
    res.json(health);
  } catch (err) {
    monitoring.pushLog('error', 'monitoring', err.message || String(err));
    res.status(500).json({ status: 'error', message: err.message });
  }
});

app.get('/api/monitoring/logs', (req, res) => {
  const limit = Number(req.query.limit) || 100;
  const level = req.query.level;
  res.json(monitoring.getLogs({ limit, level }));
});

app.get('/api/monitoring/errors', (req, res) => {
  const limit = Number(req.query.limit) || 50;
  res.json(monitoring.getErrors(limit));
});

app.get('/api/monitoring/agents', (req, res) => {
  res.json(monitoring.getAgentMonitoring());
});

app.get('/api/monitoring/bridge', (req, res) => {
  res.json(monitoring.getBridgeMetrics());
});

app.get('/api/monitoring/summary', async (req, res) => {
  if (!monitoring.getMonitoringSummary().health) {
    await monitoring.probeServices();
  }
  res.json(monitoring.getMonitoringSummary());
});

// Rotating sample frames by feed type (independent indices).
const FEED_SOURCE_DIRS = {
  cctv: process.env.CCTV_DIR || path.join(__dirname, '..', 'CCTV', 'valid', 'images'),
  lane: process.env.LANE_DIR || path.join(__dirname, '..', 'Vehicle Detection 2.0.v1175-testv1.yolov8', 'valid', 'images'),
  satellite: process.env.SATELLITE_DIR || path.join(__dirname, '..', 'Statellite1', 'train', 'images'),
};
const feedState = {
  cctv: { files: null, index: 0 },
  lane: { files: null, index: 0 },
  satellite: { files: null, index: 0 },
};

function getFeedType(rawType) {
  const t = String(rawType || 'cctv').toLowerCase();
  return ['cctv', 'lane', 'satellite'].includes(t) ? t : 'cctv';
}

function getSampleImagePath(feedType) {
  try {
    const t = getFeedType(feedType);
    const dir = FEED_SOURCE_DIRS[t];
    if (!fs.existsSync(dir)) return null;
    if (!feedState[t].files) {
      feedState[t].files = fs
        .readdirSync(dir)
        .filter((name) => /\.(jpg|jpeg|png)$/i.test(name))
        .sort();
    }
    const files = feedState[t].files;
    if (!files || !files.length) return null;
    const imagePath = path.join(dir, files[feedState[t].index % files.length]);
    feedState[t].index = (feedState[t].index + 1) % files.length;
    return imagePath;
  } catch (_) {
    return null;
  }
}

// Python AI detect bridge route (returns annotated image)
app.post('/detect-json', async (req, res) => {
  // JSON-only proxy (multipart/form-data expected)
  try {
    const pyBase = process.env.PYTHON_AI_DETECT_URL || 'http://127.0.0.1:5000/detect';
    let pyJsonUrl = pyBase.replace(/\/detect(\?.*)?$/i, '/detect-json');
    const qParams = new URLSearchParams(req.query).toString();
    if (qParams) {
      pyJsonUrl += `?${qParams}`;
    }
    const response = await axios.post(pyJsonUrl, req, {
      headers: {
        'content-type': req.headers['content-type'],
      },
      timeout: 30000,
      maxBodyLength: Infinity,
      maxContentLength: Infinity,
    });
    const data = response.data;
    cacheYoloDetection(req.query.camera_id || 'cam1', data);
    return res.json(data);
  } catch (error) {
    const status = error?.response?.status || 502;
    return res.status(status).json({ error: 'AI detection failed' });
  }
});

function cacheYoloDetection(cameraId, data) {
  if (!data || typeof data !== 'object') return;
  latestYoloByCamera.set(String(cameraId), {
    vehicle_count: data.vehicle_count,
    traffic_level: data.traffic_level,
    detections: data.detections,
    updatedAt: new Date().toISOString(),
  });
}

async function handleDetectImage(req, res) {
  const feedType = getFeedType(req.query.type);
  const model = req.query.model || null;
  const rtspUrl = (req.query.rtsp_url && String(req.query.rtsp_url)) || null;
  const imagePath = (req.body && req.body.imagePath) || (!rtspUrl ? getSampleImagePath(feedType) : null);
  if (!imagePath && !rtspUrl) return res.status(400).json({ error: 'No input image available' });

  try {
    const result = await detectImageFromAI(imagePath, feedType, rtspUrl, model);
    res.setHeader('Content-Type', result.contentType || 'image/jpeg');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
    return res.send(result.buffer);
  } catch (error) {
    const status = error.statusCode || 500;
    return res.status(status).json({ error: error.message || 'AI detection failed' });
  }
}

app.get('/detect-image', handleDetectImage);
app.post('/detect-image', handleDetectImage);

// Backward-compatible route (old pages call /detect)
app.post('/detect', async (req, res) => {
  const contentType = String(req.headers['content-type'] || '');
  if (contentType.includes('multipart/form-data')) {
    try {
      const pyBase = process.env.PYTHON_AI_DETECT_URL || 'http://127.0.0.1:5000/detect';
      const pyJsonUrl = pyBase.replace(/\/detect(\?.*)?$/i, '/detect-json');
      const response = await axios.post(pyJsonUrl, req, {
        headers: {
          'content-type': req.headers['content-type'],
        },
        timeout: 30000,
        maxBodyLength: Infinity,
        maxContentLength: Infinity,
      });
      const data = response.data;
      cacheYoloDetection(req.query.camera_id || 'cam1', data);
      return res.json(data);
    } catch (error) {
      const status = error?.response?.status || 502;
      return res.status(status).json({ error: 'AI detection failed' });
    }
  }

  const feedType = getFeedType(req.query.type);
  const rtspUrl = (req.query.rtsp_url && String(req.query.rtsp_url)) || null;
  const imagePath = (req.body && req.body.imagePath) || (!rtspUrl ? getSampleImagePath(feedType) : null);
  if (!imagePath && !rtspUrl) return res.status(400).json({ error: 'No input image available' });

  try {
    const result = await detectImageFromAI(imagePath, feedType, rtspUrl);
    res.setHeader('Content-Type', result.contentType || 'image/jpeg');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
    return res.send(result.buffer);
  } catch (error) {
    const status = error.statusCode || 500;
    return res.status(status).json({ error: error.message || 'AI detection failed' });
  }
});

// ----- AI Combined Framework -----
// Lane management: per-junction lane status (AI-simulated; replace with real CV model)
const laneStatus = {};
CAMERAS.forEach((c, i) => {
  laneStatus[c.id] = {
    junctionId: c.id,
    name: c.name,
    lanes: [
      { id: 'L1', direction: 'N', state: 'open', occupancy: 0.3, suggested: true },
      { id: 'L2', direction: 'S', state: 'open', occupancy: 0.7, suggested: false },
      { id: 'L3', direction: 'E', state: 'open', occupancy: 0.5, suggested: false }
    ],
    updatedAt: new Date().toISOString()
  };
});

// Priority vehicles (AI-detected; replace with real detection model)
const priorityVehicles = [
  { id: 'PV1', type: 'ambulance', lat: 28.6189, lng: 77.2120, heading: 'N', priority: 1, cameraId: 'cam1' },
  { id: 'PV2', type: 'police', lat: 28.6129, lng: 77.2050, heading: 'E', priority: 2, cameraId: 'cam5' }
];

// Congestion: road segments with level and AI-suggested action (replace with real model)
const congestionSegments = [
  { id: 'R1', name: 'Ring Road N', lat1: 28.626, lng1: 77.20, lat2: 28.626, lng2: 77.22, level: 0.78, suggestion: 'Use L2 or divert via Park Rd' },
  { id: 'R2', name: 'Main Ave', lat1: 28.61, lng1: 77.209, lat2: 28.62, lng2: 77.209, level: 0.45, suggestion: 'Flow normal' },
  { id: 'R3', name: 'Highway E', lat1: 28.618, lng1: 77.218, lat2: 28.618, lng2: 77.228, level: 0.92, suggestion: 'Heavy — use alternate route' }
];

function getLatestVehicleCount() {
  let total = 0;
  let has = false;
  latestYoloByCamera.forEach((d) => {
    if (d && typeof d.vehicle_count === 'number') {
      total += d.vehicle_count;
      has = true;
    }
  });
  return has ? total : null;
}

function buildFeedHealth() {
  const health = {};
  const now = Date.now();
  CAMERAS.forEach((cam) => {
    const y = latestYoloByCamera.get(cam.id);
    if (y && y.updatedAt) {
      const age = now - new Date(y.updatedAt).getTime();
      health[cam.id] = age < 120000 ? 'online' : 'stale';
    } else {
      health[cam.id] = latestYoloByCamera.size ? 'unknown' : 'offline';
    }
  });
  return health;
}

function getAgentInput() {
  const frame = {
    lanes: Object.values(laneStatus),
    priorityVehicles,
    congestion: congestionSegments,
    cameras: CAMERAS,
    feedHealth: buildFeedHealth(),
    systemHealth: {
      nodeApi: true,
      flaskReachable: aiBridgeAvailable(),
    },
    recentAnimalAlerts: recentAnimalAlerts.slice(0, 5),
    summary: {
      openLanes: Object.values(laneStatus).reduce((s, j) => s + j.lanes.filter(l => l.state === 'open').length, 0),
      priorityCount: priorityVehicles.length,
      avgCongestion: (congestionSegments.reduce((s, r) => s + r.level, 0) / congestionSegments.length).toFixed(2),
      reliability: 'high'
    },
    predictions: Array.from(predictionCache.values()),
    vehicleCount: getLatestVehicleCount(),
    yoloByCamera: Object.fromEntries(latestYoloByCamera),
    maxOccupancy: Math.max(
      0,
      ...Object.values(laneStatus).flatMap((j) => (j.lanes || []).map((l) => l.occupancy || 0))
    ),
  };
  const yolo = latestYoloByCamera.get('cam1') || latestYoloByCamera.values().next().value;
  if (yolo) {
    frame.traffic_level = yolo.traffic_level;
    frame.detections = yolo.detections;
    if (frame.vehicleCount == null) frame.vehicleCount = yolo.vehicle_count;
  }
  frame.llmReasoning = llmCache;
  frame.langchainSteps = langchainCache;
  return frame;
}

function getAgenticDecisions() {
  return runAgenticDecisions(getAgentInput());
}

function getMultiAgentFrame() {
  const input = getAgentInput();
  const coordinated = coordinateAgents(input);
  return coordinated;
}

function buildLlmContext(agent, multi) {
  const input = getAgentInput();
  return {
    trafficLevel: agent.trafficLevel,
    vehicleCount: agent.vehicleCount,
    avgCongestion: input.summary.avgCongestion,
    emergency: agent.emergency,
    priorityCount: input.summary.priorityCount,
    congestion: input.congestion,
    agentDecisions: agent.decisions,
    predictions: input.predictions,
    panel: multi.panel,
    recommendations: multi.recommendations || [],
    traceability: multi.traceability || [],
    explanations: multi.explanations || [],
    narrative: multi.narrative || {},
    agentHealth: multi.agentHealth || [],
    langchain: langchainCache,
    routing: (input.congestion || []).filter((s) => s.suggestion).map((s) => ({
      id: s.id,
      name: s.name,
      suggestion: s.suggestion,
      level: s.level,
    })),
    yoloByCamera: input.yoloByCamera,
    cameras: input.cameras,
  };
}

async function refreshAdvancedAi() {
  const agent = getAgenticDecisions();
  const multi = getMultiAgentFrame();
  const llmCtx = buildLlmContext(agent, multi);

  try {
    const llm = await explainTraffic(llmCtx);
    llmCache = { ...llm, updatedAt: Date.now() };
  } catch (_) { /* keep cache */ }

  if (advancedAiAvailable()) {
    try {
      const pyLlm = await runLlmPython(llmCtx);
      if (pyLlm.ok && pyLlm.reasoning) llmCache = { ...pyLlm, updatedAt: Date.now() };
    } catch (_) {}
    try {
      const lc = await runLangChainWorkflow(llmCtx);
      if (lc.ok) {
        langchainCache = {
          steps: lc.steps || [],
          conclusion: lc.conclusion || '',
          engine: lc.engine,
          workflow: lc.workflow || 'traffic_data→multi_agent→llm→coordinator',
          updatedAt: Date.now(),
        };
      }
    } catch (_) {}
    try {
      const rl = await runRlSignal({ ...llmCtx, junctionId: 'cam1' });
      if (rl.ok) rlCache = { ...rl, updatedAt: Date.now() };
    } catch (_) {}
  } else {
    langchainCache = {
      steps: [
        { step: 1, tool: 'analyze_congestion', output: `Level ${agent.trafficLevel}` },
        { step: 2, tool: 'decide', output: agent.decision },
      ],
      conclusion: agent.recommendation,
      engine: 'nodejs_fallback',
      updatedAt: Date.now(),
    };
    const avg = Number(llmCtx.avgCongestion) || 0;
    rlCache = {
      green_seconds: Math.min(50, Math.max(15, 20 + Math.round(avg * 25))),
      junction_id: 'cam1',
      algorithm: 'heuristic',
      experimental: true,
      updatedAt: Date.now(),
    };
  }
}

function getCombinedFrame() {
  const now = new Date().toISOString();
  const agent = getAgenticDecisions();
  const multi = getMultiAgentFrame();
  monitoring.recordAgentSnapshot(multi);
  const predictiveWarnings = (congestionSegments || [])
    .filter((s) => (s.level || 0) >= 0.6)
    .map((s) => ({
      segmentId: s.id,
      name: s.name,
      level: Math.round((s.level || 0) * 100),
      warning: s.suggestion || 'Congestion rising — preventive routing advised',
    }));

  return {
    timestamp: now,
    lanes: Object.values(laneStatus),
    priorityVehicles: priorityVehicles.map(v => ({ ...v, updatedAt: now })),
    congestion: congestionSegments,
    summary: {
      openLanes: Object.values(laneStatus).reduce((s, j) => s + j.lanes.filter(l => l.state === 'open').length, 0),
      priorityCount: priorityVehicles.length,
      avgCongestion: (congestionSegments.reduce((s, r) => s + r.level, 0) / congestionSegments.length).toFixed(2),
      reliability: 'high'
    },
    agent: {
      trafficLevel: agent.trafficLevel,
      decision: agent.decision,
      recommendation: agent.recommendation,
      emergency: agent.emergency,
      vehicleCount: agent.vehicleCount,
    },
    decisions: agent.decisions,
    panel: multi.panel && multi.panel.length ? multi.panel : agent.panel,
    multiAgent: {
      agents: multi.agents,
      coordination: multi.coordination,
      panel: multi.panel,
      recommendations: multi.recommendations || [],
      agentHealth: multi.agentHealth || [],
      coordinationStatus: multi.coordinationStatus || 'active',
      traceability: multi.traceability || [],
      explanations: multi.explanations || [],
      narrative: multi.narrative || { summary: '', lines: [], grounded: false },
      llmReasoning: multi.llmReasoning || {},
      activeAgentCount: multi.activeAgentCount || 0,
      conflictsResolved: multi.conflictsResolved || 0,
      timestamp: multi.timestamp,
    },
    llm: {
      reasoning: multi.llmReasoning?.reasoning || llmCache.reasoning,
      provider: multi.llmReasoning?.provider || llmCache.provider,
      bullets: llmCache.bullets || [],
      narrative: multi.narrative || { summary: '', lines: [], grounded: false },
      explanations: multi.explanations || [],
      grounded: multi.llmReasoning?.grounded ?? false,
    },
    langchain: {
      steps: langchainCache.steps,
      conclusion: langchainCache.conclusion,
      engine: langchainCache.engine,
      workflow: langchainCache.workflow || 'traffic_data→multi_agent→llm→coordinator',
    },
    rlSignal: rlCache,
    predictiveWarnings,
  };
}

// REST: AI combined state (lane + priority + congestion + agentic decisions)
app.get('/api/ai/combined', (req, res) => {
  res.json(getCombinedFrame());
});

// Agentic AI decision engine (standalone)
app.get('/api/ai/decisions', (req, res) => {
  res.json(getAgenticDecisions());
});

app.post('/api/ai/decisions', requireRole(['admin', 'operator']), (req, res) => {
  const merged = runAgenticDecisions({ ...getAgentInput(), ...(req.body || {}) });

  // Log audit
  dbRun('INSERT INTO audit_log (timestamp, username, action, resource, result) VALUES (?, ?, ?, ?, ?)', [
    new Date().toISOString(), req.user.username, 'manual_decision_override', 'agent_coordination', 'success'
  ]).catch(() => {});

  res.json(merged);
});

app.get('/api/ai/reasoning', async (req, res) => {
  await refreshAdvancedAi();
  res.json({ ok: true, ...llmCache, langchain: langchainCache });
});

app.get('/api/ai/multi-agent', (req, res) => {
  res.json(getMultiAgentFrame());
});

app.get('/api/ai/rl-signal', async (req, res) => {
  await refreshAdvancedAi();
  res.json({ ok: true, ...rlCache });
});

app.post('/api/ai/voice', async (req, res) => {
  const text = (req.body && req.body.text) || '';
  const frame = getCombinedFrame();
  const answer = answerVoiceCommand(text, {
    congestion: frame.congestion,
    priorityVehicles: frame.priorityVehicles,
    agent: frame.agent,
    llmReasoning: frame.llm?.reasoning,
    llm: frame.llm,
    multiAgent: frame.multiAgent,
    rlSignal: frame.rlSignal,
    langchain: frame.langchain,
  });
  res.json({ ok: true, query: text, ...answer, speak: true });
});

app.get('/api/cameras/rtsp', (req, res) => {
  res.json({
    configured: Object.keys(CAMERA_RTSP_URLS),
    hint: 'Set CAMERA_RTSP_URLS in server.js or env RTSP_CAM1',
  });
});

app.get('/api/ai/lanes', (req, res) => res.json({ lanes: Object.values(laneStatus) }));
app.get('/api/ai/priority', (req, res) => res.json({ vehicles: priorityVehicles }));
app.get('/api/ai/congestion', (req, res) => res.json({ segments: congestionSegments }));

// Multimodal routing (OSRM: driving, walking, cycling) — single leg
app.get('/api/route/:profile', (req, res) => {
  const profile = req.params.profile;
  const from = req.query.from;
  const to = req.query.to;
  if (!from || !to) return res.status(400).json({ error: 'from and to required (lng,lat)' });
  const validProfiles = ['driving', 'walking', 'cycling'];
  const profileMap = { car: 'driving', drive: 'driving', walk: 'walking', walking: 'walking', bike: 'cycling', cycling: 'cycling', bus: 'driving', transit: 'driving' };
  const osrmProfile = validProfiles.includes(profile) ? profile : (profileMap[profile] || 'driving');
  const [lng1, lat1] = from.split(',').map(Number);
  const [lng2, lat2] = to.split(',').map(Number);
  const url = `${OSRM_BASE}/${osrmProfile}/${lng1},${lat1};${lng2},${lat2}?overview=full&geometries=geojson`;
  fetch(url)
    .then(r => r.json())
    .then(data => {
      if (data.code !== 'Ok' || !data.routes?.[0]) return res.status(404).json({ error: 'Route not found' });
      const r = data.routes[0];
      res.json({
        distance_km: (r.distance / 1000).toFixed(2),
        duration_min: Math.round(r.duration / 60),
        geometry: r.geometry,
        profile: osrmProfile
      });
    })
    .catch(() => res.status(502).json({ error: 'Routing service unavailable' }));
});

// ----- No 10-stop limit: multi-stop route (unlimited waypoints, we use up to 50) -----
const MAX_WAYPOINTS = 50;
const validProfiles = ['driving', 'walking', 'cycling'];

function normalizeProfile(profile) {
  const map = { car: 'driving', drive: 'driving', walk: 'walking', walking: 'walking', bike: 'cycling', cycling: 'cycling', transit: 'driving' };
  return map[profile] || (validProfiles.includes(profile) ? profile : 'driving');
}

app.post('/api/route/multi', (req, res) => {
  const { profile = 'driving', waypoints } = req.body;
  if (!Array.isArray(waypoints) || waypoints.length < 2) {
    return res.status(400).json({ error: 'waypoints array with at least 2 points required' });
  }
  const points = waypoints.slice(0, MAX_WAYPOINTS).map(w => {
    const lat = typeof w.lat === 'number' ? w.lat : parseFloat(w.lat);
    const lng = typeof w.lng === 'number' ? w.lng : parseFloat(w.lng);
    return { lat, lng };
  });
  if (points.some(p => isNaN(p.lat) || isNaN(p.lng))) {
    return res.status(400).json({ error: 'Invalid lat/lng in waypoints' });
  }
  const osrmProfile = normalizeProfile(profile);
  const coords = points.map(p => `${p.lng},${p.lat}`).join(';');
  const url = `${OSRM_BASE}/${osrmProfile}/${coords}?overview=full&geometries=geojson`;
  fetch(url)
    .then(r => r.json())
    .then(data => {
      if (data.code !== 'Ok' || !data.routes?.[0]) return res.status(404).json({ error: 'Route not found' });
      const r = data.routes[0];
      res.json({
        distance_km: (r.distance / 1000).toFixed(2),
        duration_min: Math.round(r.duration / 60),
        geometry: r.geometry,
        waypoints: data.waypoints?.length || points.length,
        profile: osrmProfile
      });
    })
    .catch(() => res.status(502).json({ error: 'Routing service unavailable' }));
});

// ----- Route optimization: reorder stops for shortest total distance (greedy nearest-neighbour from start) -----
app.post('/api/route/optimize', (req, res) => {
  const { waypoints } = req.body;
  if (!Array.isArray(waypoints) || waypoints.length < 2) {
    return res.status(400).json({ error: 'waypoints array with at least 2 points required' });
  }
  const points = waypoints.map(w => ({
    lat: typeof w.lat === 'number' ? w.lat : parseFloat(w.lat),
    lng: typeof w.lng === 'number' ? w.lng : parseFloat(w.lng)
  }));
  if (points.some(p => isNaN(p.lat) || isNaN(p.lng))) {
    return res.status(400).json({ error: 'Invalid lat/lng' });
  }
  function dist(a, b) {
    return Math.sqrt(Math.pow(a.lat - b.lat, 2) + Math.pow(a.lng - b.lng, 2));
  }
  const ordered = [];
  let remaining = points.map((p, i) => ({ ...p, index: i }));
  ordered.push(remaining.shift());
  while (remaining.length) {
    const last = ordered[ordered.length - 1];
    let best = 0;
    let bestD = Infinity;
    remaining.forEach((p, i) => {
      const d = dist(last, p);
      if (d < bestD) { bestD = d; best = i; }
    });
    ordered.push(remaining.splice(best, 1)[0]);
  }
  res.json({ waypoints: ordered, message: 'Stops reordered for most efficient route' });
});

// Data freshness (for "accuracy" and "no outdated data" — we own the pipeline)
app.get('/api/data-freshness', (req, res) => {
  const lanes = Object.values(laneStatus)[0];
  res.json({
    traffic: new Date().toISOString(),
    lanes: lanes?.updatedAt || new Date().toISOString(),
    congestion: new Date().toISOString(),
    priority: new Date().toISOString()
  });
});

// Road closures (AI/operator-updated; avoid outdated-data issues)
const roadClosures = [
  { id: 'rc1', name: 'Main St (Block 2)', lat: 28.615, lng: 77.208, reason: 'Construction', until: new Date(Date.now() + 86400000).toISOString() }
];
app.get('/api/road-closures', (req, res) => res.json({ closures: roadClosures }));

// Update lane/congestion/priority periodically (simulate AI pipeline; replace with real model)
setInterval(() => {
  CAMERAS.forEach((c, i) => {
    const j = laneStatus[c.id];
    if (j && j.lanes) {
      j.lanes.forEach(l => {
        l.occupancy = Math.min(1, Math.max(0, l.occupancy + (Math.random() - 0.5) * 0.15));
        l.suggested = l.occupancy < 0.5;
        l.updatedAt = new Date().toISOString();
      });
    }
  });
  congestionSegments.forEach(r => {
    r.level = Math.min(1, Math.max(0.1, r.level + (Math.random() - 0.5) * 0.08));
  });
  if (priorityVehicles.length) {
    priorityVehicles.forEach(v => {
      v.lat += (Math.random() - 0.5) * 0.0015;
      v.lng += (Math.random() - 0.5) * 0.0015;
    });
  }
}, 3000);

// Socket.io: real-time animal crossing + combined AI frame
io.on('connection', (socket) => {
  socket.emit('cameras', CAMERAS);
  socket.emit('combined_frame', getCombinedFrame());

  socket.on('location', (data) => {
    const { lat, lng, accuracy } = data;
    if (typeof lat === 'number' && typeof lng === 'number') {
      recentLocations.set(socket.id, { lat, lng, accuracy, timestamp: Date.now() });
    }
  });
});

setInterval(() => io.emit('combined_frame', getCombinedFrame()), 2000);

// Predictive agent: refresh LSTM forecasts for junctions (non-blocking)
async function refreshPredictions() {
  if (!aiBridgeAvailable()) return;
  for (const cam of CAMERAS.slice(0, 3)) {
    try {
      const p = await runPredict(cam.id);
      if (p && p.ok !== false) {
        predictionCache.set(cam.id, {
          segment_id: cam.id,
          predicted_density: p.predicted_density ?? p.density,
          congestion_level: p.congestion_level === 'high' ? 2 : p.congestion_level === 'medium' ? 1 : 0,
          forecast_level: (p.predicted_density > 40 || p.congestion_level === 'high') ? 'HIGH' : 'LOW',
          horizon_sec: 300,
        });
      }
    } catch (_) { /* LSTM optional */ }
  }
}
setInterval(refreshPredictions, 15000);
refreshPredictions();

setInterval(() => { refreshAdvancedAi().catch(() => {}); }, 12000);
refreshAdvancedAi().catch(() => {});

// RTSP → YOLO inference loop (feeds agents + LLM)
async function pollRtspDetections() {
  const entries = Object.entries(CAMERA_RTSP_URLS);
  if (!entries.length) return;
  for (const [camId, rtsp] of entries) {
    try {
      const pyJson = `${PYTHON_AI_BASE}/detect-json?type=cctv&rtsp_url=${encodeURIComponent(rtsp)}`;
      const r = await axios.post(pyJson, {}, { timeout: 20000, headers: { 'Content-Type': 'application/json' } });
      cacheYoloDetection(camId, r.data);
    } catch (_) { /* Flask offline or stream down */ }
  }
}
setInterval(pollRtspDetections, 8000);
pollRtspDetections();

// Simulate animal crossing detection (every 25–45 sec) and broadcast alert
function simulateAnimalDetection() {
  const cam = CAMERAS[Math.floor(Math.random() * CAMERAS.length)];
  const animals = ['Dog', 'Cow', 'Stray dog', 'Wild animal', 'Cat'];
  const animal = animals[Math.floor(Math.random() * animals.length)];
  const alert = {
    id: 'alert-' + Date.now(),
    type: 'animal_crossing',
    cameraId: cam.id,
    cameraName: cam.name,
    lat: cam.lat,
    lng: cam.lng,
    animal,
    message: `${animal} crossing road at ${cam.name}. Drive with caution.`,
    timestamp: new Date().toISOString(),
    severity: 'high'
  };
  recentAnimalAlerts.unshift(alert);
  while (recentAnimalAlerts.length > MAX_ANIMAL_ALERTS) recentAnimalAlerts.pop();
  io.emit('animal_alert', alert);
  console.log('[Animal alert]', alert.message);

  // Persist alert to SQLite alerts table
  dbRun(
    'INSERT INTO alerts (id, type, cameraId, cameraName, lat, lng, message, severity, timestamp) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [
      alert.id,
      alert.type,
      alert.cameraId,
      alert.cameraName,
      alert.lat,
      alert.lng,
      alert.message,
      alert.severity,
      alert.timestamp,
    ]
  ).catch((err) => console.error('Failed to log alert to SQLite:', err.message));
}

setInterval(simulateAnimalDetection, 25000 + Math.random() * 20000);

monitoring.pushLog('info', 'system', 'Traffic backend starting');
setInterval(() => { monitoring.probeServices().catch(() => {}); }, 30000);
monitoring.probeServices().catch(() => {});

server.listen(PORT, () => {
  console.log(`Traffic backend running at http://localhost:${PORT}`);
  monitoring.pushLog('info', 'system', `Server listening on port ${PORT}`);
});
