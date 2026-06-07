/**
 * Lightweight in-memory agent memory (Phase 6A)
 * Recent observations, recommendations, and outcomes per agent.
 */

const MAX_ENTRIES = 25;
const store = Object.create(null);

function ensure(agentId) {
  if (!store[agentId]) {
    store[agentId] = { observations: [], recommendations: [], outcomes: [] };
  }
  return store[agentId];
}

function pushLimited(list, entry, max) {
  list.unshift({ ...entry, recordedAt: new Date().toISOString() });
  while (list.length > (max || MAX_ENTRIES)) list.pop();
}

function recordObservation(agentId, text, meta) {
  if (!text) return;
  pushLimited(ensure(agentId).observations, { text: String(text), meta: meta || null });
}

function recordRecommendation(agentId, recommendation, meta) {
  if (!recommendation) return;
  pushLimited(ensure(agentId).recommendations, {
    recommendation: String(recommendation),
    meta: meta || null,
  });
}

function recordOutcome(agentId, outcome, meta) {
  if (!outcome) return;
  pushLimited(ensure(agentId).outcomes, { outcome: String(outcome), meta: meta || null });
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
