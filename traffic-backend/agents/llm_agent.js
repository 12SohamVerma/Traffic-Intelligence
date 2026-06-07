const { agentResult, proposal } = require('./agent_types');
const { generateNarrative } = require('../traffic_narrative');
const { templateReasoning } = require('../traffic_llm');

const AGENT_ID = 'llm_agent';
const AGENT_NAME = 'LLM Reasoning Agent';

function buildExplanationProposals(ctx, narrative, reasoning) {
  const proposals = [];
  const ops = ctx.operationalProposals || [];

  if (narrative.grounded && narrative.lines.length) {
    proposals.push(
      proposal({
        action: 'llm_explanation',
        recommendation: narrative.lines[0],
        reasoning: 'Grounded traffic narrative from live API data',
        confidence: 0.75,
        priority: 'low',
        metadata: { type: 'narrative', grounded: true },
      })
    );
  }

  if (reasoning) {
    proposals.push(
      proposal({
        action: 'llm_explanation',
        recommendation: reasoning.slice(0, 280),
        reasoning: 'LLM/template reasoning grounded in combined frame',
        confidence: 0.7,
        priority: 'low',
        metadata: { type: 'reasoning', provider: ctx.llmReasoning?.provider || 'template' },
      })
    );
  }

  ops.slice(0, 3).forEach((p) => {
    proposals.push(
      proposal({
        action: 'llm_explain_decision',
        recommendation: `Explain: ${p.recommendation || p.action}`,
        reasoning: `${p._agentName || p._agentId}: ${p.reasoning || 'operational proposal'}`,
        confidence: 0.65,
        priority: 'low',
        target: p.target,
        metadata: { explainsAgent: p._agentId, explainsAction: p.action },
      })
    );
  });

  return proposals;
}

function run(ctx) {
  const narrative = generateNarrative({
    congestion: ctx.congestion,
    priorityVehicles: ctx.priorityVehicles,
    vehicleCount: ctx.vehicleCount,
    summary: ctx.summary,
    systemHealth: ctx.systemHealth,
    agentHealth: ctx._agentHealthPreview,
  });

  const cached = ctx.llmReasoning || {};
  const reasoning =
    cached.reasoning ||
    templateReasoning({
      trafficLevel: ctx.traffic_level || ctx.trafficLevel,
      vehicleCount: ctx.vehicleCount,
      avgCongestion: ctx.avgCongestion ?? ctx.summary?.avgCongestion,
      emergency: (ctx.priorityVehicles || []).length > 0,
      congestion: ctx.congestion,
      lanes: ctx.lanes,
    });

  const proposals = buildExplanationProposals(ctx, narrative, reasoning);
  const observations = [
    `Narrative grounded: ${narrative.grounded}`,
    `LLM provider: ${cached.provider || 'template'}`,
    `Operational proposals to explain: ${(ctx.operationalProposals || []).length}`,
  ];

  if (ctx.langchainSteps?.steps?.length) {
    observations.push(`LangChain steps: ${ctx.langchainSteps.steps.length}`);
  }

  return {
    ...agentResult(AGENT_ID, AGENT_NAME, {
      proposals,
      observations,
      status: narrative.grounded ? 'ok' : 'warning',
      warnings: narrative.grounded ? [] : ['Insufficient live data for narrative'],
    }),
    narrative,
    reasoning,
    provider: cached.provider || 'template',
  };
}

module.exports = { AGENT_ID, AGENT_NAME, run };
