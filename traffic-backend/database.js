/**
 * SQLite database layer (Phase 8.2)
 * Manages database file creation, schemas, and asynchronous non-blocking queries.
 */
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const fs = require('fs');

const dbPath = process.env.SQLITE_PATH || path.join(__dirname, 'traffic.db');
// Ensure parent directory exists
const dbDir = path.dirname(dbPath);
if (!fs.existsSync(dbDir)) {
  fs.mkdirSync(dbDir, { recursive: true });
}

// Queries issued before the schema exists would fail with "no such table" on a fresh DB.
let markReady;
const ready = new Promise((resolve) => { markReady = resolve; });

const db = new sqlite3.Database(dbPath, (err) => {
  if (err) {
    console.error('Failed to connect to SQLite:', err.message);
    markReady();
  } else {
    console.log('Connected to SQLite database at:', dbPath);
    initTables();
  }
});

// Serialize to run initialization sequentially
function initTables() {
  db.serialize(() => {

    // 1. system_config
    db.run(`CREATE TABLE IF NOT EXISTS system_config (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at TEXT
    )`);

    // 2. audit_log
    db.run(`CREATE TABLE IF NOT EXISTS audit_log (
      timestamp TEXT,
      username TEXT,
      action TEXT,
      resource TEXT,
      result TEXT
    )`);

    // 3. agent_memory
    db.run(`CREATE TABLE IF NOT EXISTS agent_memory (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp TEXT,
      agent_id TEXT,
      type TEXT,
      content TEXT,
      metadata TEXT
    )`);

    // 4. coordinator_decisions
    db.run(`CREATE TABLE IF NOT EXISTS coordinator_decisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp TEXT,
      recommendation TEXT,
      action TEXT,
      contributors TEXT,
      confidence REAL,
      reasoning TEXT,
      priority TEXT,
      target TEXT
    )`);

    // 5. alerts
    db.run(`CREATE TABLE IF NOT EXISTS alerts (
      id TEXT PRIMARY KEY,
      type TEXT,
      cameraId TEXT,
      cameraName TEXT,
      lat REAL,
      lng REAL,
      message TEXT,
      severity TEXT,
      timestamp TEXT
    )`);

    // 6. incidents
    db.run(`CREATE TABLE IF NOT EXISTS incidents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp TEXT,
      type TEXT,
      location TEXT,
      status TEXT,
      priority TEXT
    )`);

    // 7. logs
    db.run(`CREATE TABLE IF NOT EXISTS logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp TEXT,
      level TEXT,
      service TEXT,
      message TEXT
    )`);

    // 8. health_snapshots
    db.run(`CREATE TABLE IF NOT EXISTS health_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp TEXT,
      agent_health_json TEXT
    )`);

    // 9. user_sessions
    db.run(`CREATE TABLE IF NOT EXISTS user_sessions (
      session_id TEXT PRIMARY KEY,
      username TEXT,
      role TEXT,
      login_time TEXT,
      last_seen TEXT,
      ip_address TEXT
    )`);

    // 11-13. City brain (Phase 11)
    db.run(`CREATE TABLE IF NOT EXISTS city_events (
      event_id TEXT PRIMARY KEY,
      kind TEXT,
      type TEXT,
      status TEXT,
      timestamp TEXT,
      json TEXT
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS city_observations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      camera_id TEXT,
      timestamp TEXT,
      vehicle_count INTEGER,
      pcu REAL,
      density REAL,
      score REAL,
      provenance TEXT
    )`);
    db.run('CREATE INDEX IF NOT EXISTS idx_city_obs_cam_ts ON city_observations (camera_id, timestamp)');
    // Stage 13 feature columns (ignore 'duplicate column' on existing databases)
    db.run('ALTER TABLE city_observations ADD COLUMN occupancy REAL', () => {});
    db.run('ALTER TABLE city_observations ADD COLUMN speed_kmh REAL', () => {});
    db.run(`CREATE TABLE IF NOT EXISTS model_evaluations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp TEXT,
      horizon_min INTEGER,
      served TEXT,
      json TEXT
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS detections (
      detection_id TEXT PRIMARY KEY,
      source TEXT,
      model TEXT,
      timestamp TEXT,
      camera_id TEXT,
      lat REAL,
      lng REAL,
      object_type TEXT,
      object_count INTEGER,
      confidence REAL,
      provenance TEXT,
      json TEXT
    )`);
    db.run('CREATE INDEX IF NOT EXISTS idx_detections_ts ON detections (timestamp)');
    db.run(`CREATE TABLE IF NOT EXISTS simulation_results (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp TEXT,
      scenario_type TEXT,
      requested_by TEXT,
      provenance TEXT,
      json TEXT
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS decision_memory (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT,
      kind TEXT,
      ref_id TEXT,
      chain_id TEXT,
      entity_id TEXT,
      lat REAL,
      lng REAL,
      actor TEXT,
      summary TEXT,
      json TEXT
    )`);
    db.run('CREATE INDEX IF NOT EXISTS idx_decision_memory_ts ON decision_memory (ts)');
    db.run('CREATE INDEX IF NOT EXISTS idx_decision_memory_chain ON decision_memory (chain_id)');
    db.run(`CREATE TABLE IF NOT EXISTS signal_plans (
      plan_id TEXT PRIMARY KEY,
      intersection_id TEXT,
      status TEXT,
      created_at TEXT,
      updated_at TEXT,
      json TEXT
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS satellite_analyses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp TEXT,
      requested_by TEXT,
      geolocated INTEGER,
      json TEXT
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS camera_calibrations (
      camera_id TEXT PRIMARY KEY,
      version INTEGER,
      json TEXT,
      updated_at TEXT,
      updated_by TEXT
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS cameras (
      camera_id TEXT PRIMARY KEY,
      json TEXT,
      updated_at TEXT,
      updated_by TEXT
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS emergency_corridors (
      corridor_id TEXT PRIMARY KEY,
      state TEXT,
      updated_at TEXT,
      json TEXT
    )`);

    // 10. users
    db.run(`CREATE TABLE IF NOT EXISTS users (
      username TEXT PRIMARY KEY,
      password_hash TEXT,
      role TEXT
    )`, () => {
      db.get('SELECT COUNT(*) as count FROM users', [], (err, row) => {
        if (!err && row && row.count === 0 && process.env.NODE_ENV === 'production') {
          // Production never seeds well-known passwords. Optional bootstrap admin from ADMIN_INITIAL_PASSWORD.
          const initial = process.env.ADMIN_INITIAL_PASSWORD || '';
          if (initial.length >= 12) {
            const bcrypt = require('bcryptjs');
            db.run('INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)', [process.env.ADMIN_INITIAL_USERNAME || 'admin', bcrypt.hashSync(initial, 10), 'admin'], () => markReady());
            console.log('Created bootstrap admin from ADMIN_INITIAL_PASSWORD (production; no default accounts seeded).');
          } else {
            console.warn('No users exist and ADMIN_INITIAL_PASSWORD (>= 12 chars) is not set: nobody can log in. Default accounts are not seeded in production.');
            markReady();
          }
        } else if (!err && row && row.count === 0) {
          const bcrypt = require('bcryptjs');
          const adminHash = bcrypt.hashSync('admin123', 10);
          const operatorHash = bcrypt.hashSync('operator123', 10);
          const viewerHash = bcrypt.hashSync('viewer123', 10);

          db.serialize(() => {
            db.run('INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)', ['admin', adminHash, 'admin']);
            db.run('INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)', ['operator', operatorHash, 'operator']);
            db.run('INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)', ['viewer', viewerHash, 'viewer'], () => markReady());
          });
          console.log('Seeded SQLite users table with default accounts (admin, operator, viewer).');
        } else {
          markReady();
        }
      });
    });
  });
}

/**
 * Async non-blocking database query wrapper (runs queries in background pool)
 */
function dbQuery(sql, params = []) {
  return ready.then(() => new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => {
      if (err) reject(err);
      else resolve(rows);
    });
  }));
}

function dbGet(sql, params = []) {
  return ready.then(() => new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => {
      if (err) reject(err);
      else resolve(row);
    });
  }));
}

function dbRun(sql, params = []) {
  return ready.then(() => new Promise((resolve, reject) => {
    db.run(sql, params, function (err) {
      if (err) reject(err);
      else resolve({ lastID: this.lastID, changes: this.changes });
    });
  }));
}

module.exports = {
  db,
  dbPath,
  ready,
  dbQuery,
  dbGet,
  dbRun,
};
