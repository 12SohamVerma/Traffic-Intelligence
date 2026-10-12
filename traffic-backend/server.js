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
const { CityBrain } = require('./city/city_brain');
const { CameraRegistry } = require('./city/camera_registry');
const { registerCityRoutes } = require('./city/routes');
const metrics = require('./metrics');

const IS_PRODUCTION = process.env.NODE_ENV === 'production';
if (require('./service_token').installServiceToken()) console.log('[security] AI service token enabled for Node → Flask calls');
else if (IS_PRODUCTION) console.warn('[security] AI_SERVICE_TOKEN not set — the Flask AI service relies on network isolation only');
const PYTHON_AI_BASE =(process.env.PYTHON_AI_DETECT_URL || 'http://127.0.0.1:5000/detect').replace(/\/detect(\?.*)?$/i, '');

// Latest YOLO / Flask detection cache (feeds agentic layer; does not replace YOLO)
const latestYoloByCamera = new Map();
const predictionCache = new Map();
const recentAnimalAlerts = [];
const MAX_ANIMAL_ALERTS = 10;

const { dbRun, dbQuery } = require('./database');

// Load recent animal alerts from SQLite on startup. Rows written by the pre-Phase-11 random
// simulator have ids 'alert-<ms>'; only detection-backed alerts (event ids) are restored.
dbQuery("SELECT * FROM alerts WHERE type = ? AND id NOT LIKE 'alert-%' ORDER BY timestamp DESC LIMIT ?", ['animal_crossing', MAX_ANIMAL_ALERTS])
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

// CORS_ORIGIN: comma-separated allowlist, or "*" to reflect any origin.
// Unset: reflect any origin in development; same-origin only in production.
function resolveCorsOrigin() {
  const raw = String(process.env.CORS_ORIGIN || '').trim();
  if (raw === '*') return true;
  if (raw) return raw.split(',').map((s) => s.trim()).filter(Boolean);
  return !IS_PRODUCTION;
}
const CORS_ORIGIN = resolveCorsOrigin();

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: CORS_ORIGIN, credentials: true }
});

// ----- Auth: JWT & SQLite (Phase 8.3) -----
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { dbGet } = require('./database');

const SESSION_COOKIE = 'traffic_session';
const JWT_SECRET = process.env.JWT_SECRET;
const JWT_PLACEHOLDERS = ['change-this-to-a-strong-random-secret-in-production'];
if (IS_PRODUCTION && (!JWT_SECRET || JWT_PLACEHOLDERS.includes(JWT_SECRET) || JWT_SECRET.length < 32)) {
  console.error('FATAL: JWT_SECRET must be set to a random value of at least 32 characters when NODE_ENV=production.');
  process.exit(1);
}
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

function positiveIntEnv(name, fallback) {
  const n = parseInt(process.env[name], 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// Per-client-IP limits per window. The AI default must cover dashboard polling
// (Digital Twin / Command Center poll /api/ai/combined every 4s).
const RATE_LIMIT_WINDOW_MS = positiveIntEnv('RATE_LIMIT_WINDOW_MS', 15 * 60 * 1000);
const RATE_LIMIT_AI = positiveIntEnv('RATE_LIMIT_AI', 1500);
const RATE_LIMIT_LOGIN = positiveIntEnv('RATE_LIMIT_LOGIN', 20);

// Behind nginx every request arrives from the proxy; trust it so limits key on the real client IP.
if (process.env.TRUST_PROXY) {
  const tp = process.env.TRUST_PROXY;
  app.set('trust proxy', /^\d+$/.test(tp) ? Number(tp) : tp);
}

const apiLimiter = rateLimit({
  windowMs: RATE_LIMIT_WINDOW_MS,
  max: RATE_LIMIT_AI,
  message: { error: 'Too many requests', message: 'Rate limit exceeded, please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
});

const loginLimiter = rateLimit({
  windowMs: RATE_LIMIT_WINDOW_MS,
  max: RATE_LIMIT_LOGIN,
  message: { error: 'Too many login attempts', message: 'Rate limit exceeded, please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
});

app.use(helmet({ contentSecurityPolicy: false }));
app.use(metrics.middleware);
app.use(cors({ origin: CORS_ORIGIN, credentials: true }));
// large uploads (satellite imagery) use their own size-limited parser in city/routes.js
const defaultJson = express.json();
const LARGE_JSON_PATHS = new Set(['/api/city/satellite/analyze']);
app.use((req, res, next) => (LARGE_JSON_PATHS.has(req.path) ? next() : defaultJson(req, res, next)));
app.use(cookieParser());

app.use(require('./api_aliases').aliasMiddleware);
app.use('/api/ai/', apiLimiter);
app.use('/api/city/', apiLimiter);
app.use('/api/login', loginLimiter);

// The static root below is the project root, which also holds backend source, the SQLite DB and model weights.
const BLOCKED_STATIC = /^\/(traffic-backend|traffic-ai|data|node_modules|\.venv|\.git)(\/|$)|\.(db|db-journal|db-wal|db-shm|sqlite|pt|py|ipynb|env)$/i;
app.use((req, res, next) => {
  let p = req.path;
  try { p = decodeURIComponent(p); } catch (_) {}
  if (BLOCKED_STATIC.test(p)) return res.status(404).end();
  next();
});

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

app.get('/favicon.ico', (req, res) => res.status(204).end());

app.get('/sw.js', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'traffic-public', 'sw.js'));
});

// Default route: redirect to login
app.get('/', (req, res) => {
  if (getSession(req)) {
    return res.redirect('/city-command.html');
  }
  res.redirect('/login.html');
});

// Change own password (authenticated; audited). Sessions issued before the change stay valid until expiry.
app.post('/api/account/password', requireAuth, async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  const user = await dbGet('SELECT * FROM users WHERE username = ?', [req.user.username]).catch(() => null);
  if (!user || !bcrypt.compareSync(String(currentPassword || ''), user.password_hash)) {
    return res.status(401).json({ ok: false, message: 'Current password is incorrect.' });
  }
  const pwd = String(newPassword || '');
  const weak = pwd.length < 12 || !/[A-Za-z]/.test(pwd) || !/[0-9]/.test(pwd) || ['admin123', 'operator123', 'viewer123'].includes(pwd) || pwd === String(currentPassword);
  if (weak) return res.status(400).json({ ok: false, message: 'New password must be at least 12 characters, contain letters and digits, and differ from the current/default passwords.' });
  await dbRun('UPDATE users SET password_hash = ? WHERE username = ?', [bcrypt.hashSync(pwd, 10), user.username]);
  dbRun('INSERT INTO audit_log (timestamp, username, action, resource, result) VALUES (?, ?, ?, ?, ?)', [new Date().toISOString(), user.username, 'password_change', 'account', 'success']).catch(() => {});
  return res.json({ ok: true });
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
      // HTTPS-only cookie behind a TLS-terminating host (e.g. Render); off for plain-HTTP local/compose runs
      secure: process.env.COOKIE_SECURE === 'true',
      path: '/'
    });

    res.json({ ok: true, username: user.username, role: user.role, redirect: '/city-command.html' });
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
CAMERAS.forEach((c) => {
  const env = process.env[`RTSP_${c.id.toUpperCase()}`];
  if (env) CAMERA_RTSP_URLS[c.id] = env;
});

// ----- Camera registry (Stage 13): onboarding, health, LIVE only when a stream is actually read -----
const REPLAY_DIR = process.env.CITY_REPLAY_DIR || process.env.CCTV_DIR || path.join(__dirname, '..', 'CCTV', 'valid', 'images');
const cameraRegistry = new CameraRegistry({
  db: { dbRun, dbQuery },
  defaults: CAMERAS,
  replayDir: REPLAY_DIR,
  mediaDir: process.env.MEDIA_DIR || path.join(__dirname, '..', 'media'),
  env: process.env,
});

// ----- City Brain (Phase 11): real observation → fusion → prediction → explanation pipeline -----
const brain = new CityBrain({
  registry: cameraRegistry,
  pythonBase: PYTHON_AI_BASE,
  replayDir: REPLAY_DIR,
  db: { dbRun, dbQuery },
  io,
  audit: (user, action, resource) => {
    dbRun('INSERT INTO audit_log (timestamp, username, action, resource, result) VALUES (?, ?, ?, ?, ?)', [
      new Date().toISOString(), user || 'system', action, resource, 'success',
    ]).catch(() => {});
  },
});

// Real animal detections (COCO lane model) → legacy animal_alert channel + SQLite alerts table
brain.events.onChange((e) => {
  if (e.kind !== 'correlated' || e.family !== 'hazard' || e.status === 'resolved') return;
  if (!(e.memberTypes || []).includes('animal_on_road')) return;
  if (recentAnimalAlerts.some((a) => a.id === e.eventId)) return;
  const cam = CAMERAS.map((c) => ({ c, d: Math.hypot(c.lat - e.latitude, c.lng - e.longitude) })).sort((a, b) => a.d - b.d)[0].c;
  const animal = (e.objects || []).map((o) => o.class).filter(Boolean).join(', ') || 'Animal';
  const alert = {
    id: e.eventId,
    type: 'animal_crossing',
    cameraId: cam.id,
    cameraName: cam.name,
    lat: e.latitude,
    lng: e.longitude,
    animal,
    message: `${animal} crossing road at ${cam.name}. Drive with caution.`,
    timestamp: e.timestamp,
    severity: e.severity,
    confidence: e.confidence,
    provenance: e.provenance,
  };
  recentAnimalAlerts.unshift(alert);
  while (recentAnimalAlerts.length > MAX_ANIMAL_ALERTS) recentAnimalAlerts.pop();
  io.emit('animal_alert', alert);
  dbRun(
    'INSERT OR IGNORE INTO alerts (id, type, cameraId, cameraName, lat, lng, message, severity, timestamp) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [alert.id, alert.type, alert.cameraId, alert.cameraName, alert.lat, alert.lng, alert.message, alert.severity, alert.timestamp]
  ).catch(() => {});
});

let llmCache = { reasoning: '', provider: 'template', updatedAt: 0 };
let langchainCache = { steps: [], conclusion: '', updatedAt: 0 };
let rlCache = { green_seconds: null, junction_id: null, updatedAt: 0, reason: 'No live data available' };

// Store latest GPS from clients (for accuracy / multi-device)
const recentLocations = new Map();

// REST: list cameras
app.get('/api/cameras', (req, res) => {
  const s = getSession(req);
  res.json({ cameras: cameraRegistry.list({ role: s && s.role }).filter((c) => c.enabled) });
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
// - Otherwise, report that no stream is configured (never a simulated overlay).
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

  const esc = (x) => String(x).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

  // HTTP snapshot camera: show the real frames only (no synthetic overlay).
  if (streamUrl) {
    const html = `<!DOCTYPE html><html><head><meta charset="utf-8">
<style>body{margin:0;background:#000}#cctv-img{width:100vw;height:100vh;object-fit:cover;display:block}</style>
<script>
  function refreshFrame(){
    var img=document.getElementById('cctv-img');
    if(!img) return;
    var base='${streamUrl.replace(/'/g, "\\'")}';
    img.src = base + (base.indexOf('?')===-1?'?':'&') + 't=' + Date.now();
  }
  setInterval(refreshFrame, 1000);
  window.onload = refreshFrame;
</script></head>
<body><img id="cctv-img" alt="CCTV ${esc(cam.name)}"></body></html>`;
    res.setHeader('Content-Type', 'text/html');
    return res.send(html);
  }

  // No stream configured: say so, and show the latest real observation with its provenance.
  const seg = brain.pipeline.get(cam.id);
  const obs = seg
    ? `Latest YOLO observation: ${seg.vehicleCount} vehicles, ${seg.congestionLevel} (${seg.provenance.toUpperCase()}, ${seg.ageSec}s ago)`
    : 'No live data available';
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8">
<style>
body{margin:0;background:#05080d;color:#9fb3c8;font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;text-align:center}
.t{font-size:18px;font-weight:600;color:#e2e8f0}.s{margin-top:6px;font-size:12px}.o{margin-top:10px;padding:6px 10px;border:1px solid #1e293b;border-radius:6px;font-size:12px}
</style></head>
<body><div><div class="t">${esc(cam.name)}</div><div class="s">No live camera stream configured</div><div class="o">${esc(obs)}</div></div></body></html>`;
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

app.get('/api/monitoring/metrics', async (req, res) => {
  try {
    res.json(await metrics.snapshot({ dbQuery, io, brain, monitoring }));
  } catch (err) {
    res.status(500).json({ error: 'metrics unavailable' });
  }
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
app.post('/detect-json', requireAuth, async (req, res) => {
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
    cacheYoloDetection(req.query.camera_id || 'cam1', data, req.query.camera_id ? 'upload' : null);
    if (String(req.query.type || '').toLowerCase() === 'satellite' && data && Array.isArray(data.detections)) {
      const m = path.basename(String(req.query.model || 'Statellite_best.pt'));
      brain.perception.record({ source: 'satellite_ai', model: m.toLowerCase().endsWith('.pt') ? m : 'Statellite_best.pt', location: null, provenance: 'upload', detections: data.detections });
    }
    return res.json(data);
  } catch (error) {
    const status = error?.response?.status || 502;
    return res.status(status).json({ error: 'AI detection failed' });
  }
});

function cacheYoloDetection(cameraId, data, provenance) {
  if (!data || typeof data !== 'object') return;
  latestYoloByCamera.set(String(cameraId), {
    vehicle_count: data.vehicle_count,
    traffic_level: data.traffic_level,
    detections: data.detections,
    updatedAt: new Date().toISOString(),
  });
  // Only frames explicitly attributed to a camera (operator upload with camera_id, RTSP) feed the city model.
  if (provenance && CAMERAS.some((c) => c.id === String(cameraId))) {
    brain.ingestDetections(String(cameraId), data, provenance);
  }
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

app.get('/detect-image', requireAuth, handleDetectImage);
app.post('/detect-image', requireAuth, handleDetectImage);

// Backward-compatible route (old pages call /detect)
app.post('/detect', requireAuth, async (req, res) => {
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
      cacheYoloDetection(req.query.camera_id || 'cam1', data, req.query.camera_id ? 'upload' : null);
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
// Lanes, congestion and priority vehicles come only from the City Brain (YOLO observations,
// GPS reports, operator reports). Nothing here is simulated; missing data stays empty/null.

const LEVEL_TO_TRAFFIC = { free: 'LOW', light: 'LOW', moderate: 'MEDIUM', heavy: 'HIGH', severe: 'HIGH' };

function getAgentInput() {
  const city = brain.legacyFrame();
  const busiest = city.congestion.slice().sort((a, b) => b.level - a.level)[0] || null;
  const eventEntities = {};
  city.events.forEach((e) => {
    eventEntities[e.eventId] = [...new Set(brain.events.members(e.eventId).map((m) => m.entityId).filter(Boolean))];
  });
  const frame = {
    lanes: city.lanes,
    priorityVehicles: city.priorityVehicles,
    congestion: city.congestion,
    cameras: cameraRegistry.list({}),
    feedHealth: brain.feedHealth(),
    weather: brain.weather.get(),
    systemHealth: {
      nodeApi: true,
      flaskReachable: aiBridgeAvailable(),
    },
    recentAnimalAlerts: recentAnimalAlerts.slice(0, 5),
    summary: city.summary,
    predictions: Array.from(predictionCache.values()),
    predictiveWarnings: city.predictiveWarnings,
    // busiest observed road (not a network-wide sum)
    vehicleCount: busiest ? busiest.vehicleCount : null,
    busiestSegmentId: busiest ? busiest.id : null,
    traffic_level: busiest ? LEVEL_TO_TRAFFIC[busiest.congestionLevel] : null,
    yoloByCamera: brain.yoloByCamera(),
    maxOccupancy: city.maxOccupancy,
    cityEvents: city.events,
    eventEntities,
    corridors: city.corridors,
    dataState: city.dataState,
    controllerIntegrated: brain.signals.info().integrated === true,
    simulateNetwork: (scenario) => brain.simulation.runNetwork(scenario),
    divertTargetFor: (camId) => {
      const from = CAMERAS.find((c) => c.id === camId);
      const cand = city.congestion
        .filter((s) => s.cameraId !== camId)
        .map((s) => ({ s, d: Math.hypot(s.lat1 - from.lat, s.lng1 - from.lng) }))
        .filter((x) => x.d < 0.015)
        .sort((a, b) => a.s.level - b.s.level || a.d - b.d)[0];
      return cand ? cand.s.cameraId : null;
    },
    segmentScore: (camId) => {
      const seg = brain.pipeline.get(camId);
      return seg && !seg.stale ? seg.score : null;
    },
  };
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
  brain.recordCoordination(coordinated);
  (coordinated.recommendations || []).forEach((r) => {
    (r.relatedEvents || []).forEach((eid) => brain.events.note(eid, 'Decision',
      `${r.recommendation} (${r.executionMode || 'advisory'})`, 'coordinator'));
  });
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
    const busiestId = getAgentInput().busiestSegmentId;
    if (busiestId) {
      try {
        const rl = await runRlSignal({ ...llmCtx, junctionId: busiestId.replace('seg-', '') });
        if (rl.ok) rlCache = { ...rl, updatedAt: Date.now() };
      } catch (_) {}
    } else {
      rlCache = { green_seconds: null, junction_id: null, experimental: true, reason: 'No live data available', updatedAt: Date.now() };
    }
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
    const busiest = getAgentInput().busiestSegmentId;
    const avg = llmCtx.avgCongestion == null ? null : Number(llmCtx.avgCongestion);
    rlCache = avg == null || !busiest
      ? { green_seconds: null, junction_id: null, algorithm: 'heuristic', experimental: true, reason: 'No live data available', updatedAt: Date.now() }
      : {
        green_seconds: Math.min(50, Math.max(15, 20 + Math.round(avg * 25))),
        junction_id: busiest.replace('seg-', ''),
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
  const city = brain.legacyFrame();

  return {
    timestamp: now,
    lanes: city.lanes,
    priorityVehicles: city.priorityVehicles,
    congestion: city.congestion,
    summary: city.summary,
    dataState: city.dataState,
    city: {
      events: city.events,
      corridors: city.corridors,
      dataState: city.dataState,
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
    predictiveWarnings: city.predictiveWarnings,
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

app.get('/api/ai/lanes', (req, res) => { const c = brain.legacyFrame(); res.json({ lanes: c.lanes, dataState: c.dataState }); });
app.get('/api/ai/priority', (req, res) => { const c = brain.legacyFrame(); res.json({ vehicles: c.priorityVehicles, dataState: c.dataState }); });
app.get('/api/ai/congestion', (req, res) => { const c = brain.legacyFrame(); res.json({ segments: c.congestion, dataState: c.dataState }); });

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

// Data freshness: timestamps of the latest real observation per feed (null = never observed)
app.get('/api/data-freshness', (req, res) => {
  res.json(brain.freshness());
});

// Road closures: operator-reported only (POST /api/city/events with type road_closure)
app.get('/api/road-closures', (req, res) => res.json({ closures: brain.closures() }));

// City Brain APIs (/api/city/*)
registerCityRoutes(app, brain, { requireAuth, requireRole, getSession, getMultiAgentFrame });

// Socket.io: real-time animal crossing + combined AI frame
io.on('connection', (socket) => {
  socket.emit('cameras', cameraRegistry.list({}).filter((c) => c.enabled));
  socket.emit('combined_frame', getCombinedFrame());

  socket.on('location', (data) => {
    const { lat, lng, accuracy } = data;
    if (typeof lat === 'number' && typeof lng === 'number') {
      recentLocations.set(socket.id, { lat, lng, accuracy, timestamp: Date.now() });
    }
  });
});

setInterval(() => io.emit('combined_frame', getCombinedFrame()), 2000);

// Python LSTM forecasts are used only when trained weights exist; an untrained network's
// output is noise and is never shown as a forecast.
async function refreshPredictions() {
  if (!aiBridgeAvailable()) return;
  for (const cam of CAMERAS) {
    try {
      const p = await runPredict(cam.id);
      if (p && p.ok !== false && p.model_trained === true) {
        predictionCache.set(cam.id, {
          segment_id: cam.id,
          predicted_density: p.predicted_density ?? p.density,
          congestion_level: p.congestion_level === 'high' ? 2 : p.congestion_level === 'medium' ? 1 : 0,
          forecast_level: (p.predicted_density > 40 || p.congestion_level === 'high') ? 'HIGH' : 'LOW',
          horizon_sec: 300,
          model: 'lstm (trained)',
        });
      } else {
        predictionCache.delete(cam.id);
      }
    } catch (_) { /* LSTM optional */ }
  }
}
setInterval(refreshPredictions, 60000);
refreshPredictions();

setInterval(() => { refreshAdvancedAi().catch(() => {}); }, 12000);
refreshAdvancedAi().catch(() => {});

// RTSP cameras are polled by the City Brain observer; this legacy loop runs only when it is off.
async function pollRtspDetections() {
  const entries = Object.entries(CAMERA_RTSP_URLS);
  if (!entries.length) return;
  for (const [camId, rtsp] of entries) {
    try {
      const pyJson = `${PYTHON_AI_BASE}/detect-json?type=cctv&rtsp_url=${encodeURIComponent(rtsp)}`;
      const r = await axios.post(pyJson, {}, { timeout: 20000, headers: { 'Content-Type': 'application/json' } });
      cacheYoloDetection(camId, r.data, 'live');
    } catch (_) { /* Flask offline or stream down */ }
  }
}
if (process.env.CITY_OBSERVER === 'off') {
  setInterval(pollRtspDetections, 8000);
  pollRtspDetections();
}

brain.init().catch((err) => console.error('[city] init failed:', err.message));

monitoring.pushLog('info', 'system', 'Traffic backend starting');
setInterval(() => { monitoring.probeServices().catch(() => {}); }, 30000);
monitoring.probeServices().catch(() => {});

server.listen(PORT, () => {
  console.log(`Traffic backend running at http://localhost:${PORT}`);
  monitoring.pushLog('info', 'system', `Server listening on port ${PORT}`);
});
