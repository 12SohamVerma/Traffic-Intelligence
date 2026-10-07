/**
 * Multi-Agent Coordinator (Phase 6A)
 * All operational recommendations pass through here.
 * Individual agents propose only — coordinator publishes final decisions.
 */

const { runAgenticDecisions } = require('./traffic_agent');
const memory = require('./agents/agent_memory');
const { clampConfidence, priorityWeight } = require('./agents/agent_types');
const { correlate, detectConflicts, safetyCheck, simulate, rank, OutcomeTracker } = require('./agents/coordinator_pipeline');

const outcomes = new OutcomeTracker();
const lastLogged = new Map();
const LOG_THROTTLE_MS = 60 * 1000;

const trafficControl = require('./agents/traffic_control_agent');
const emergencyResponse = require('./agents/emergency_response_agent');
const routing = require('./agents/routing_agent');
const congestionPrediction = require('./agents/congestion_prediction_agent');
const cctvMonitoring = require('./agents/cctv_monitoring_agent');
const infrastructureHealth = require('./agents/infrastructure_health_agent');
const incidentDetection = require('./agents/incident_detection_agent');
const policyCompliance = require('./agents/policy_compliance_agent');
const llmAgent = require('./agents/llm_agent');
const weatherAgent = require('./agents/weather_agent');

const OPERATIONAL_AGENTS = [
  trafficControl,
  emergencyResponse,
  routing,
  congestionPrediction,
  cctvMonitoring,
  infrastructureHealth,
  incidentDetection,
  weatherAgent,
];

const AGENT_IDS = [
  trafficControl.AGENT_ID,
  emergencyResponse.AGENT_ID,
  routing.AGENT_ID,
  congestionPrediction.AGENT_ID,
  cctvMonitoring.AGENT_ID,
  infrastructureHealth.AGENT_ID,
  incidentDetection.AGENT_ID,
  weatherAgent.AGENT_ID,
  policyCompliance.AGENT_ID,
  llmAgent.AGENT_ID,
];

const agentHealthRegistry = Object.create(null);

function initHealth(agentId, agentName) {
  agentHealthRegistry[agentId] = {
    agentId,
    agentName,
    status: 'pending',
    lastExecutionTime: null,
    warnings: [],
    errors: [],
    proposalCount: 0,
  };
}

function updateHealth(result) {
  const h = agentHealthRegistry[result.agentId];
  if (!h) return;
  h.status = result.errors?.length ? 'error' : result.warnings?.length ? 'warning' : result.status || 'ok';
  h.lastExecutionTime = result.executedAt || new Date().toISOString();
  h.warnings = result.warnings || [];
  h.errors = result.errors || [];
  h.proposalCount = (result.proposals || []).length;
  h.active = true;
}

function runOperationalAgents(ctx) {
  const results = [];
  OPERATIONAL_AGENTS.forEach((mod) => {
    initHealth(mod.AGENT_ID, mod.AGENT_NAME);
    try {
      const result = mod.run(ctx);
      updateHealth(result);
      results.push(result);
      (result.observations || []).forEach((obs) => memory.recordObservation(mod.AGENT_ID, obs));
      (result.proposals || []).forEach((p) =>
        memory.recordRecommendation(mod.AGENT_ID, p.recommendation, { action: p.action })
      );
    } catch (err) {
      const fail = {
        agentId: mod.AGENT_ID,
        agentName: mod.AGENT_NAME,
        proposals: [],
        observations: [],
        status: 'error',
        errors: [err.message || String(err)],
        executedAt: new Date().toISOString(),
      };
      updateHealth(fail);
      results.push(fail);
    }
  });
  return results;
}

function flattenProposals(agentResults) {
  const operational = [];
  const llmOnly = [];
  agentResults.forEach((r) => {
    (r.proposals || []).forEach((p) => {
      const item = { ...p, _agentId: r.agentId, _agentName: r.agentName };
      if (r.agentId === llmAgent.AGENT_ID || p.action === 'llm_explanation' || p.action === 'llm_explain_decision') {
        llmOnly.push(item);
      } else {
        operational.push(item);
      }
    });
  });
  return { operational, llmOnly };
}

function reviewLlmExplanations(llmOnly, recommendations) {
  return (llmOnly || []).map((p) => {
    const related = (recommendations || []).find(
      (r) => r.action === p.metadata?.explainsAction || r.recommendation === p.recommendation
    );
    return {
      explanation: p.recommendation,
      reasoning: p.reasoning,
      confidence: p.confidence,
      agentId: p._agentId,
      agentName: p._agentName,
      action: p.action,
      relatedRecommendation: related ? related.recommendation : null,
      coordinatorConfidence: related ? related.confidencePercent : null,
      timestamp: new Date().toISOString(),
      grounded: true,
    };
  });
}

function applyPolicy(flat, ctx) {
  initHealth(policyCompliance.AGENT_ID, policyCompliance.AGENT_NAME);
  try {
    const policyResult = policyCompliance.run(ctx, flat);
    updateHealth(policyResult);
    const vetoSet = new Set((policyResult.vetoes || []).map((v) => v.index));
    const filtered = flat.filter((_, idx) => !vetoSet.has(idx));
    (policyResult.observations || []).forEach((obs) =>
      memory.recordObservation(policyCompliance.AGENT_ID, obs)
    );
    return { filtered, policyResult };
  } catch (err) {
    updateHealth({
      agentId: policyCompliance.AGENT_ID,
      agentName: policyCompliance.AGENT_NAME,
      status: 'error',
      errors: [err.message],
      executedAt: new Date().toISOString(),
      proposals: [],
    });
    return { filtered: flat, policyResult: null };
  }
}

function groupKey(p) {
  return `${p.action}::${p.target || '_global'}`;
}

function mergeProposalGroup(group) {
  const contributors = [...new Set(group.map((p) => p._agentId))];
  const contributorNames = [...new Set(group.map((p) => p._agentName))];
  const priorities = group.map((p) => p.priority);
  const maxPriority = priorities.sort(
    (a, b) => priorityWeight(b) - priorityWeight(a)
  )[0] || 'medium';

  let confidence = 0;
  let weightSum = 0;
  group.forEach((p) => {
    const w = priorityWeight(p.priority);
    confidence += clampConfidence(p.confidence) * w;
    weightSum += w;
  });
  confidence = weightSum ? confidence / weightSum : 0.5;
  if (contributors.length > 1) confidence = Math.min(0.99, confidence + (contributors.length - 1) * 0.04);

  const reasoning = [...new Set(group.map((p) => p.reasoning).filter(Boolean))].join(' + ');
  const lead = group.sort((a, b) => priorityWeight(b.priority) - priorityWeight(a.priority))[0];

  return {
    recommendation: lead.recommendation,
    action: lead.action,
    contributors,
    contributorNames,
    reasoning: reasoning || lead.reasoning || 'Multi-agent consensus',
    confidence: Math.round(confidence * 100) / 100,
    confidencePercent: Math.round(confidence * 100),
    priority: maxPriority,
    target: lead.target,
    timestamp: new Date().toISOString(),
    sourceChain: group.map((p) => ({
      agentId: p._agentId,
      agentName: p._agentName,
      action: p.action,
      confidence: p.confidence,
      confidenceBasis: p.confidenceBasis || 'agent',
    })),
    confidenceBasis: group.every((p) => p.confidenceBasis === 'measured') ? 'measured' : group.some((p) => p.confidenceBasis === 'heuristic-default') ? 'heuristic-default' : 'agent',
    evidence: dedupeBy(group.flatMap((p) => p.evidence || []), (e) => `${e.label}|${e.value}`).slice(0, 8),
    affectedEntities: [...new Set(group.flatMap((p) => p.affectedEntities || []))],
    expectedImpact: (group.find((p) => p.expectedImpact) || {}).expectedImpact || null,
    dataSourceChain: dedupeBy(group.flatMap((p) => p.sourceChain || []), (s) => JSON.stringify(s)).slice(0, 10),
  };
}

function dedupeBy(arr, keyFn) {
  const seen = new Set();
  return arr.filter((x) => {
    const k = keyFn(x);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function resolveAndAggregate(filtered) {
  const groups = Object.create(null);
  filtered.forEach((p) => {
    const key = groupKey(p);
    if (!groups[key]) groups[key] = [];
    groups[key].push(p);
  });

  const recommendations = Object.keys(groups)
    .map((k) => mergeProposalGroup(groups[k]))
    .sort((a, b) => priorityWeight(b.priority) - priorityWeight(a.priority));

  return recommendations;
}

function resolveEmergencyConflicts(recommendations) {
  const hasEmergency = recommendations.some((r) => r.priority === 'critical');
  if (!hasEmergency) return { recommendations, conflictsResolved: 0 };

  const before = recommendations.length;
  const resolved = recommendations.filter((r) => {
    if (r.priority === 'critical') return true;
    if (String(r.action).includes('reduce') && String(r.action).includes('signal')) return false;
    return true;
  });
  return { recommendations: resolved, conflictsResolved: before - resolved.length };
}

function formatLegacyCoordination(recommendations, agentResults) {
  const bus = recommendations.map((r) => ({
    agent: r.contributors[0] || 'coordinator',
    agents: r.contributors,
    action: r.action,
    message: r.recommendation,
    recommendation: r.recommendation,
    priority: r.priority,
    confidence: r.confidence,
    reasoning: r.reasoning,
    emergency: r.priority === 'critical',
  }));

  agentResults.forEach((r) => {
    (r.proposals || []).slice(0, 2).forEach((p) => {
      bus.push({
        agent: r.agentId,
        action: p.action,
        message: p.recommendation,
        priority: p.priority,
        proposalOnly: true,
      });
    });
  });

  return bus.slice(0, 25);
}

function formatCoordinationPanel(recommendations, legacyPrimary) {
  const lines = recommendations.slice(0, 6).map((r) => {
    const pct = r.confidencePercent != null ? ` (${r.confidencePercent}%)` : '';
    return `${r.recommendation}${pct}`;
  });
  if (!lines.length && legacyPrimary?.panel?.length) return legacyPrimary.panel.slice(0, 8);
  if (!lines.length) return ['Traffic flow normal — coordinated agents monitoring'];
  return [...new Set(lines.filter(Boolean))].slice(0, 8);
}

function countAgents(agentResults) {
  const counts = {
    traffic: 0,
    emergency: 0,
    prediction: 0,
    routing: 0,
    cctv: 0,
    traffic_control: 0,
    emergency_response: 0,
    congestion_prediction: 0,
    cctv_monitoring: 0,
    infrastructure_health: 0,
    incident_detection: 0,
    weather: 0,
    policy_compliance: 0,
    llm_agent: 0,
  };

  agentResults.forEach((r) => {
    const n = (r.proposals || []).length;
    counts[r.agentId] = n;
    if (r.agentId === 'traffic_control') counts.traffic = n;
    if (r.agentId === 'emergency_response') counts.emergency = n;
    if (r.agentId === 'congestion_prediction') counts.prediction = n;
    if (r.agentId === 'cctv_monitoring') counts.cctv = n;
    if (r.agentId === 'llm_agent') counts.llm = n;
  });

  return counts;
}

function getCoordinationStatus(agentResults, conflictsResolved) {
  const errors = agentResults.filter((r) => r.status === 'error').length;
  const warnings = agentResults.filter((r) => r.status === 'warning').length;
  if (errors) return 'degraded';
  if (conflictsResolved > 0) return 'conflict_resolved';
  if (warnings) return 'active_with_warnings';
  return 'active';
}

/**
 * Main coordination entry — sole publisher of final recommendations.
 */
function coordinateAgents(ctx) {
  const legacyPrimary = runAgenticDecisions(ctx);
  const agentResults = runOperationalAgents(ctx);

  const { operational: opsFlat } = flattenProposals(agentResults);
  const llmCtx = {
    ...ctx,
    operationalProposals: opsFlat,
    _agentHealthPreview: Object.values(agentHealthRegistry),
    llmReasoning: ctx.llmReasoning || {},
    langchainSteps: ctx.langchainSteps || {},
  };

  initHealth(llmAgent.AGENT_ID, llmAgent.AGENT_NAME);
  let llmResult;
  try {
    llmResult = llmAgent.run(llmCtx);
    updateHealth(llmResult);
    (llmResult.observations || []).forEach((obs) => memory.recordObservation(llmAgent.AGENT_ID, obs));
    (llmResult.proposals || []).forEach((p) =>
      memory.recordRecommendation(llmAgent.AGENT_ID, p.recommendation, { action: p.action })
    );
  } catch (err) {
    llmResult = {
      agentId: llmAgent.AGENT_ID,
      agentName: llmAgent.AGENT_NAME,
      proposals: [],
      observations: [],
      status: 'error',
      errors: [err.message || String(err)],
      executedAt: new Date().toISOString(),
      narrative: { summary: 'No live data available', lines: [], grounded: false },
      reasoning: '',
      provider: 'template',
    };
    updateHealth(llmResult);
  }
  agentResults.push(llmResult);

  const { operational, llmOnly } = flattenProposals(agentResults);
  const { filtered, policyResult } = applyPolicy(operational, ctx);

  let recommendations = resolveAndAggregate(filtered);
  const { recommendations: resolved, conflictsResolved: emergencyConflicts } = resolveEmergencyConflicts(recommendations);
  recommendations = correlate(resolved, ctx);
  const { recommendations: noConflict, conflicts } = detectConflicts(recommendations);
  recommendations = rank(simulate(safetyCheck(noConflict, ctx), ctx));
  const conflictsResolved = emergencyConflicts + conflicts.length;

  if (typeof ctx.segmentScore === 'function') {
    outcomes.track(recommendations, ctx.segmentScore);
    outcomes.evaluate(ctx.segmentScore);
  }

  const explanations = reviewLlmExplanations(llmOnly, recommendations);
  const narrative = llmResult.narrative || { summary: 'No live data available', lines: [], grounded: false };

  const { dbRun } = require('./database');
  const nowMs = Date.now();
  recommendations.forEach((r) => {
    const logKey = `${r.action}::${r.target || '_global'}`;
    if (nowMs - (lastLogged.get(logKey) || 0) < LOG_THROTTLE_MS) return;
    lastLogged.set(logKey, nowMs);
    r.contributors.forEach((id) =>
      memory.recordOutcome(id, `Coordinated: ${r.recommendation}`, { confidence: r.confidence })
    );
    dbRun(
      'INSERT INTO coordinator_decisions (timestamp, recommendation, action, contributors, confidence, reasoning, priority, target) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [
        r.timestamp || new Date().toISOString(),
        r.recommendation,
        r.action,
        JSON.stringify(r.contributors),
        r.confidence,
        r.reasoning,
        r.priority,
        r.target || '_global',
      ]
    ).catch((err) => console.error('Failed to log coordinator decision:', err.message));
  });

  const coordination = formatLegacyCoordination(recommendations, agentResults);
  const panel = formatCoordinationPanel(recommendations, legacyPrimary);
  const agentHealth = Object.values(agentHealthRegistry);
  const coordinationStatus = getCoordinationStatus(
    policyResult ? [...agentResults, policyResult] : agentResults,
    conflictsResolved
  );

  return {
    ok: true,
    agents: countAgents(agentResults),
    coordination,
    panel,
    primary: legacyPrimary,
    timestamp: new Date().toISOString(),
    recommendations,
    explanations,
    narrative,
    llmReasoning: {
      reasoning: llmResult.reasoning || '',
      provider: llmResult.provider || 'template',
      grounded: narrative.grounded,
    },
    agentHealth,
    coordinationStatus,
    conflictsResolved,
    conflicts,
    outcomes: outcomes.done.slice(0, 20),
    pipeline: ['aggregate', 'correlate', 'detect-conflicts', 'safety-check', 'simulate', 'rank', 'decide', 'log', 'observe-outcome'],
    traceability: recommendations.map((r) => ({
      recommendation: r.recommendation,
      contributors: r.contributorNames,
      contributorIds: r.contributors,
      reasoning: r.reasoning,
      confidence: r.confidence,
      confidencePercent: r.confidencePercent,
      timestamp: r.timestamp,
      sourceChain: r.sourceChain,
      evidence: r.evidence,
      expectedImpact: r.expectedImpact,
      affectedEntities: r.affectedEntities,
      relatedEvents: r.relatedEvents,
      executionMode: r.executionMode,
      requiresApproval: r.requiresApproval,
      simulation: r.simulation || null,
      rankScore: r.rankScore,
      priority: r.priority,
    })),
    agentMemory: memory.getAllMemory(),
    activeAgentCount: agentHealth.filter((h) => h.active).length,
  };
}

/** @deprecated Use agent modules — kept for tests / direct import */
function routingAgent(ctx) {
  return routing.run(ctx).proposals.map((p) => ({
    agent: 'routing',
    action: p.action,
    message: p.recommendation,
    priority: p.priority,
  }));
}

/** @deprecated Use agent modules */
function cctvMonitoringAgent(ctx) {
  return cctvMonitoring.run(ctx).proposals.map((p) => ({
    agent: 'cctv',
    action: p.action,
    cameraId: p.target,
    message: p.recommendation,
    priority: p.priority,
  }));
}

module.exports = {
  coordinateAgents,
  AGENT_IDS,
  routingAgent,
  cctvMonitoringAgent,
};
