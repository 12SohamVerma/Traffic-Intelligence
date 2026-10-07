/**
 * Lightweight in-memory cached agent memory with SQLite persistence (Phase 8.2)
 * Recent observations, recommendations, and outcomes per agent.
 */
const { dbRun, dbQuery } = require('../database');

const MAX_ENTRIES = 25;
const DEDUPE_MS = 60 * 1000;
const RETENTION_DAYS = Number(process.env.AGENT_MEMORY_RETENTION_DAYS) || 7;
const store = Object.create(null);
const lastWritten = new Map();

// The coordinator runs every few seconds; identical entries within DEDUPE_MS are not re-recorded.
function isFresh(agentId, type, content) {
  const key = `${agentId}|${type}|${content}`;
  const now = Date.now();
  if (now - (lastWritten.get(key) || 0) < DEDUPE_MS) return false;
  lastWritten.set(key, now);
  if (lastWritten.size > 5000) lastWritten.clear();
  return true;
}

setInterval(() => {
  const cutoff = new Date(Date.now() - RETENTION_DAYS * 86400000).toISOString();
  dbRun('DELETE FROM agent_memory WHERE timestamp < ?', [cutoff]).catch(() => {});
}, 6 * 3600 * 1000).unref();

function ensure(agentId) {
  if (!store[agentId]) {
    store[agentId] = { observations: [], recommendations: [], outcomes: [] };
  }
  return store[agentId];
}

function pushLimited(list, entry, max) {
  list.unshift({ ...entry, recordedAt: entry.recordedAt || new Date().toISOString() });
  while (list.length > (max || MAX_ENTRIES)) list.pop();
}

// Load agent memory from SQLite on startup
// Only the newest rows matter (MAX_ENTRIES per list); do not load the whole table.
dbQuery('SELECT * FROM agent_memory ORDER BY id DESC LIMIT 2000')
  .then((rows) => {
    rows.reverse();
    rows.forEach((r) => {
      const agentId = r.agent_id;
      const mem = ensure(agentId);
      const list = mem[r.type];
      if (list) {
        const entry = {
          meta: r.metadata ? JSON.parse(r.metadata) : null,
          recordedAt: r.timestamp,
        };
        if (r.type === 'observations') entry.text = r.content;
        else if (r.type === 'recommendations') entry.recommendation = r.content;
        else if (r.type === 'outcomes') entry.outcome = r.content;
        
        pushLimited(list, entry, MAX_ENTRIES);
      }
    });
    console.log('Loaded', rows.length, 'agent memory entries from SQLite.');
  })
  .catch((err) => {
    console.error('Failed to load agent memory from SQLite:', err.message);
  });

function recordObservation(agentId, text, meta) {
  if (!text || !isFresh(agentId, 'observations', String(text))) return;
  const isoTime = new Date().toISOString();
  pushLimited(ensure(agentId).observations, { text: String(text), meta: meta || null, recordedAt: isoTime });
  
  // Non-blocking background database write
  dbRun(
    'INSERT INTO agent_memory (timestamp, agent_id, type, content, metadata) VALUES (?, ?, ?, ?, ?)',
    [isoTime, agentId, 'observations', String(text), meta ? JSON.stringify(meta) : null]
  ).catch((err) => console.error('SQLite agent_memory observations write error:', err.message));
}

function recordRecommendation(agentId, recommendation, meta) {
  if (!recommendation || !isFresh(agentId, 'recommendations', String(recommendation))) return;
  const isoTime = new Date().toISOString();
  pushLimited(ensure(agentId).recommendations, {
    recommendation: String(recommendation),
    meta: meta || null,
    recordedAt: isoTime,
  });
  
  // Non-blocking background database write
  dbRun(
    'INSERT INTO agent_memory (timestamp, agent_id, type, content, metadata) VALUES (?, ?, ?, ?, ?)',
    [isoTime, agentId, 'recommendations', String(recommendation), meta ? JSON.stringify(meta) : null]
  ).catch((err) => console.error('SQLite agent_memory recommendations write error:', err.message));
}

function recordOutcome(agentId, outcome, meta) {
  if (!outcome || !isFresh(agentId, 'outcomes', String(outcome))) return;
  const isoTime = new Date().toISOString();
  pushLimited(ensure(agentId).outcomes, { outcome: String(outcome), meta: meta || null, recordedAt: isoTime });
  
  // Non-blocking background database write
  dbRun(
    'INSERT INTO agent_memory (timestamp, agent_id, type, content, metadata) VALUES (?, ?, ?, ?, ?)',
    [isoTime, agentId, 'outcomes', String(outcome), meta ? JSON.stringify(meta) : null]
  ).catch((err) => console.error('SQLite agent_memory outcomes write error:', err.message));
}

function getAgentMemory(agentId) {
  const m = ensure(agentId);
  return {
    observations: m.observations.slice(0, 10),
    recommendations: m.recommendations.slice(0, 10),
    outcomes: m.outcomes.slice(0, 10),
  };
}

function getAllMemory() {
  return Object.keys(store).reduce((acc, id) => {
    acc[id] = getAgentMemory(id);
    return acc;
  }, {});
}

function clearAgentMemory(agentId) {
  delete store[agentId];
  dbRun('DELETE FROM agent_memory WHERE agent_id = ?', [agentId]).catch((err) =>
    console.error('Failed to clear agent memory from SQLite:', err.message)
  );
}

module.exports = {
  recordObservation,
  recordRecommendation,
  recordOutcome,
  getAgentMemory,
  getAllMemory,
  clearAgentMemory,
  MAX_ENTRIES,
};
