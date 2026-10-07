/**
 * Decision memory — append-only record of what the platform saw, proposed, decided, did and observed afterwards.
 *
 * kinds (one "chain" per event / corridor / signal plan / recommendation target):
 *   event      a correlated event was created or changed state           (evidence + sources + confidence)
 *   proposal   the coordinator recommended an action                     (confidence, contributors, execution mode)
 *   decision   an operator approved / rejected / changed lifecycle       (actor)
 *   action     something was carried out (activate, apply, simulate)    (SIMULATED vs EXECUTED as reported)
 *   outcome    what was observed afterwards (score delta, ETA, completion) — correlation, not causation
 *
 * Rows are never edited. Records carry lat/lng when the subject has a location so "what happened here" works.
 */
const { haversine } = require('./geo');

const KINDS = ['event', 'proposal', 'decision', 'action', 'outcome'];
const RETENTION_DAYS = Number(process.env.DECISION_MEMORY_RETENTION_DAYS) || 90;
const DEDUPE_MS = 60 * 1000;

class DecisionMemory {
  constructor({ db } = {}) {
    this.db = db;
    this.recent = []; // in-memory tail (also used when no DB is configured)
    this.lastKey = new Map();
    this.max = 2000;
    if (db) {
      setInterval(() => {
        const cutoff = new Date(Date.now() - RETENTION_DAYS * 86400000).toISOString();
        db.dbRun('DELETE FROM decision_memory WHERE ts < ?', [cutoff]).catch(() => {});
      }, 6 * 3600 * 1000).unref();
    }
  }

  record({ kind, refId, chainId, entityId, lat, lng, actor, summary, data, ts }) {
    if (!KINDS.includes(kind) || !summary) return null;
    const key = `${kind}|${refId || ''}|${summary}`;
    const now = Date.now();
    if (now - (this.lastKey.get(key) || 0) < DEDUPE_MS) return null;
    this.lastKey.set(key, now);
    if (this.lastKey.size > 10000) this.lastKey.clear();
    const row = {
      ts: ts || new Date(now).toISOString(),
      kind,
      refId: refId || null,
      chainId: chainId || refId || null,
      entityId: entityId || null,
      lat: Number.isFinite(Number(lat)) ? Number(lat) : null,
      lng: Number.isFinite(Number(lng)) ? Number(lng) : null,
      actor: actor || 'system',
      summary: String(summary).slice(0, 400),
      data: data || null,
    };
    this.recent.unshift(row);
    if (this.recent.length > this.max) this.recent.length = this.max;
    if (this.db) {
      this.db.dbRun('INSERT INTO decision_memory (ts, kind, ref_id, chain_id, entity_id, lat, lng, actor, summary, json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [row.ts, row.kind, row.refId, row.chainId, row.entityId, row.lat, row.lng, row.actor, row.summary, row.data ? JSON.stringify(row.data) : null]).catch(() => {});
    }
    return row;
  }

  static _fromDb(r) {
    let data = null;
    try { data = r.json ? JSON.parse(r.json) : null; } catch (_) { data = null; }
    return { id: r.id, ts: r.ts, kind: r.kind, refId: r.ref_id, chainId: r.chain_id, entityId: r.entity_id, lat: r.lat, lng: r.lng, actor: r.actor, summary: r.summary, data };
  }

  /** Filter by place (lat/lng/radiusM), time window, kind, entity or chain. */
  async query({ lat, lng, radiusM = 500, from, to, kind, entityId, chainId, limit = 200 } = {}) {
    const hasPos = Number.isFinite(Number(lat)) && Number.isFinite(Number(lng));
    const lim = Math.max(1, Math.min(1000, Number(limit) || 200));
    let rows;
    if (this.db) {
      const where = [];
      const args = [];
      if (from) { where.push('ts >= ?'); args.push(from); }
      if (to) { where.push('ts <= ?'); args.push(to); }
      if (kind) { where.push('kind = ?'); args.push(kind); }
      if (entityId) { where.push('entity_id = ?'); args.push(entityId); }
      if (chainId) { where.push('chain_id = ?'); args.push(chainId); }
      if (hasPos) {
        const dLat = radiusM / 111320;
        const dLng = radiusM / (111320 * Math.cos((Number(lat) * Math.PI) / 180));
        where.push('lat BETWEEN ? AND ? AND lng BETWEEN ? AND ?');
        args.push(Number(lat) - dLat, Number(lat) + dLat, Number(lng) - dLng, Number(lng) + dLng);
      }
      rows = (await this.db.dbQuery(`SELECT * FROM decision_memory ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ts DESC LIMIT ?`, [...args, lim * 2]))
        .map(DecisionMemory._fromDb);
    } else {
      rows = this.recent.filter((r) => (!from || r.ts >= from) && (!to || r.ts <= to) && (!kind || r.kind === kind)
        && (!entityId || r.entityId === entityId) && (!chainId || r.chainId === chainId));
    }
    if (hasPos) rows = rows.filter((r) => r.lat != null && haversine({ lat: Number(lat), lng: Number(lng) }, r) <= radiusM);
    return rows.slice(0, lim);
  }

  async chain(chainId) {
    const rows = await this.query({ chainId, limit: 500 });
    return rows.sort((a, b) => (a.ts < b.ts ? -1 : 1));
  }

  /** Plain summary of a set of records (no LLM; counts + the most informative lines). */
  static summarize(rows) {
    const by = Object.fromEntries(KINDS.map((k) => [k, rows.filter((r) => r.kind === k)]));
    if (!rows.length) return { counts: Object.fromEntries(KINDS.map((k) => [k, 0])), text: 'No recorded events, decisions or actions for this place and time.' };
    const parts = [];
    if (by.event.length) parts.push(`${new Set(by.event.map((r) => r.chainId)).size} event(s): ${[...new Set(by.event.map((r) => r.summary))].slice(0, 3).join('; ')}`);
    if (by.proposal.length) parts.push(`${by.proposal.length} recommendation(s)`);
    if (by.decision.length) parts.push(`${by.decision.length} operator decision(s): ${by.decision.slice(0, 3).map((r) => r.summary).join('; ')}`);
    if (by.action.length) parts.push(`${by.action.length} action(s): ${by.action.slice(0, 3).map((r) => r.summary).join('; ')}`);
    if (by.outcome.length) parts.push(`${by.outcome.length} outcome(s): ${by.outcome.slice(0, 3).map((r) => r.summary).join('; ')}`);
    return { counts: Object.fromEntries(KINDS.map((k) => [k, by[k].length])), text: parts.join('. ') + '.' };
  }
}

/** "yesterday" / "today" / "last hour" / "last N hours|days" → { from, to, label } in server local time. */
function timeWindow(text, now = new Date()) {
  const t = String(text || '').toLowerCase();
  const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
  if (/\byesterday\b/.test(t)) {
    const end = startOfDay(now);
    return { from: new Date(end.getTime() - 86400000).toISOString(), to: end.toISOString(), label: 'yesterday' };
  }
  const m = t.match(/\blast\s+(\d+)?\s*(hour|hr|day)s?\b/);
  if (m) {
    const n = Number(m[1] || 1);
    const ms = (m[2] === 'day' ? 86400000 : 3600000) * n;
    return { from: new Date(now.getTime() - ms).toISOString(), to: now.toISOString(), label: `last ${n} ${m[2] === 'day' ? 'day' : 'hour'}${n > 1 ? 's' : ''}` };
  }
  if (/\btoday\b/.test(t)) return { from: startOfDay(now).toISOString(), to: now.toISOString(), label: 'today' };
  return { from: new Date(now.getTime() - 86400000).toISOString(), to: now.toISOString(), label: 'last 24 hours' };
}

module.exports = { DecisionMemory, timeWindow, KINDS };
