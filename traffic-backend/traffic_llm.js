/**
 * LLM-based traffic reasoning (OpenAI / Ollama / Gemini / template fallback).
 * Analyzes YOLO + congestion + agent decisions → natural-language recommendations.
 */

const axios = require('axios');

const PROVIDER = (process.env.LLM_PROVIDER || 'template').toLowerCase();
const OPENAI_KEY = process.env.OPENAI_API_KEY || '';
const GEMINI_KEY = process.env.GEMINI_API_KEY || '';
const OLLAMA_URL = process.env.OLLAMA_URL || 'http://127.0.0.1:11434';
const OLLAMA_MODEL = process.env.OLLAMA_MODEL || 'llama3.2';
const OPENAI_MODEL = process.env.OPENAI_MODEL || 'gpt-4o-mini';

function buildPrompt(ctx) {
  const lines = [
    'You are an intelligent traffic management operator. Analyze the data and give one concise paragraph with recommended actions.',
    `Traffic level: ${ctx.trafficLevel || 'UNKNOWN'}`,
    `Vehicle count (YOLO): ${ctx.vehicleCount ?? 'unknown'}`,
    `Average congestion: ${ctx.avgCongestion != null ? Math.round(Number(ctx.avgCongestion) * 100) + '%' : 'unknown'}`,
    `Emergency active: ${ctx.emergency ? 'yes' : 'no'}`,
    `Priority vehicles: ${ctx.priorityCount ?? 0}`,
  ];
  if (ctx.congestion?.length) {
    lines.push('Congestion segments:');
    ctx.congestion.slice(0, 5).forEach((s) => {
      lines.push(`- ${s.name || s.id}: ${Math.round((s.level || 0) * 100)}% — ${s.suggestion || ''}`);
    });
  }
  if (ctx.agentDecisions?.length) {
    lines.push('Agent decisions:');
    ctx.agentDecisions.slice(0, 5).forEach((d) => {
      lines.push(`- ${d.decision}: ${d.recommendation}`);
    });
  }
  if (ctx.predictions?.length) {
    lines.push('Forecasts: rising congestion risk on some corridors.');
  }
  if (ctx.recommendations?.length) {
    lines.push('Coordinator recommendations (do not invent beyond this):');
    ctx.recommendations.slice(0, 4).forEach((r) => {
      const pct = r.confidencePercent != null ? r.confidencePercent : Math.round((r.confidence || 0) * 100);
      lines.push(`- ${r.recommendation} (${pct}% — ${(r.contributorNames || r.contributors || []).join(', ')})`);
    });
  }
  if (ctx.narrative?.lines?.length) {
    lines.push('Grounded narrative:');
    ctx.narrative.lines.slice(0, 4).forEach((l) => lines.push(`- ${l}`));
  }
  if (ctx.routing?.length) {
    lines.push('Routing suggestions:');
    ctx.routing.slice(0, 3).forEach((r) => lines.push(`- ${r.name || r.id}: ${r.suggestion}`));
  }
  lines.push('Use ONLY the data above. Do not fabricate vehicle counts, routes, or events.');
  return lines.join('\n');
}

function findRecommendation(recs, pattern) {
  return (recs || []).find((r) => pattern.test(String(r.action || r.recommendation || '')));
}

function contributorLine(contributors, agentKey, message) {
  const hit = (contributors || []).some((c) => String(c).toLowerCase().includes(agentKey));
  return hit ? message : null;
}

function explainWhyQuestion(q, state) {
  const multi = state.multiAgent || {};
  const recs = multi.recommendations || [];
  const contributorsOf = (r) => (r && (r.contributorNames || r.contributors)) || [];

  if (/why.*signal|signal.*increas|green.*time|timing|why.*green/.test(q)) {
    const signal = findRecommendation(recs, /signal|green|timing|duration/i) || recs[0];
    const parts = [];
    const contrib = contributorsOf(signal);
    const tc = contributorLine(contrib, 'traffic', 'Traffic Control Agent detected heavy traffic flow.');
    const cp = contributorLine(contrib, 'congestion', 'Congestion Prediction Agent forecasted increasing density.');
    const cp2 = contributorLine(contrib, 'prediction', 'Congestion Prediction Agent forecasted increasing density.');
    if (tc) parts.push(tc);
    if (cp || cp2) parts.push(cp || cp2);
    if (state.rlSignal?.green_seconds) {
      parts.push(`RL signal model suggests ${state.rlSignal.green_seconds}s green duration.`);
    }
    if (signal?.reasoning) parts.push(signal.reasoning);
    const pct = signal?.confidencePercent ?? (signal ? Math.round((signal.confidence || 0) * 100) : null);
    if (pct != null) parts.push(`Coordinator confidence: ${pct}%.`);
    return {
      intent: 'explain_signal',
      response: parts.filter(Boolean).join(' ') || state.agent?.recommendation || 'Signal timing follows adaptive policy from live density data.',
    };
  }

  if (/why.*route|why is this route|why.*recommended|why.*divert/.test(q)) {
    const route = findRecommendation(recs, /route|divert|alternate|corridor/i);
    const parts = [];
    const contrib = contributorsOf(route);
    const rg = contributorLine(contrib, 'routing', 'Routing Agent recommended alternate corridor based on congestion data.');
    if (rg) parts.push(rg);
    const seg = (state.congestion || []).find((s) => s.suggestion);
    if (seg) parts.push(`${seg.name || seg.id}: ${seg.suggestion}`);
    if (route?.reasoning) parts.push(route.reasoning);
    const pct = route?.confidencePercent ?? (route ? Math.round((route.confidence || 0) * 100) : null);
    if (pct != null) parts.push(`Coordinator confidence: ${pct}%.`);
    return {
      intent: 'explain_route',
      response: parts.filter(Boolean).join(' ') || 'Route follows OSRM and live congestion overlays from the routing API.',
    };
  }

  if (/why.*congestion|why is congestion predicted|why predict|why.*density/.test(q)) {
    const pred = findRecommendation(recs, /congestion|predict|forecast|density/i);
    const parts = [];
    const contrib = contributorsOf(pred);
    const cp = contributorLine(contrib, 'congestion', 'Congestion Prediction Agent forecasted increasing density.');
    const cp2 = contributorLine(contrib, 'prediction', 'Congestion Prediction Agent forecasted increasing density.');
    if (cp || cp2) parts.push(cp || cp2);
    const top = [...(state.congestion || [])].sort((a, b) => (b.level || 0) - (a.level || 0))[0];
    if (top) parts.push(`Highest monitored load: ${top.name || top.id} at ${Math.round((top.level || 0) * 100)}%.`);
    if (pred?.reasoning) parts.push(pred.reasoning);
    const pct = pred?.confidencePercent ?? (pred ? Math.round((pred.confidence || 0) * 100) : null);
    if (pct != null) parts.push(`Coordinator confidence: ${pct}%.`);
    return {
      intent: 'explain_congestion',
      response: parts.filter(Boolean).join(' ') || 'Congestion forecast derived from YOLO counts and segment load metrics.',
    };
  }

  return null;
}

function templateReasoning(ctx) {
  const high = (ctx.congestion || []).filter((s) => (s.level || 0) >= 0.7);
  const junction = high[0]?.name || (ctx.lanes?.[0]?.name) || 'the monitored junction';
  const pct = ctx.avgCongestion != null ? Math.round(Number(ctx.avgCongestion) * 100) : null;

  if (ctx.emergency) {
    return (
      `Emergency vehicle detected near ${junction}. Recommended action: activate emergency signal clearance, ` +
      `hold conflicting phases, and prioritize the emergency corridor. Monitor CCTV feeds until the vehicle clears the zone.`
    );
  }
  if (ctx.trafficLevel === 'HIGH' || (pct != null && pct >= 70)) {
    return (
      `Severe congestion detected near ${junction} due to high vehicle density (${ctx.vehicleCount ?? 'elevated'} vehicles, ` +
      `${pct != null ? pct + '%' : 'high'} corridor load). Recommended action: extend green signal duration by 15–25 seconds ` +
      `and redirect heavy vehicles through alternate corridors. Activate preventive alerts before congestion propagates.`
    );
  }
  if (ctx.trafficLevel === 'MEDIUM') {
    return (
      `Moderate traffic flow at ${junction}. Recommended action: maintain adaptive signal timing, monitor lane occupancy, ` +
      `and prepare alternate routing if density increases in the next forecast window.`
    );
  }
  return (
    `Traffic flow is within normal parameters across monitored segments. Continue autonomous monitoring; ` +
    `no immediate signal or routing intervention required.`
  );
}

async function callOpenAI(prompt) {
  const res = await axios.post(
    'https://api.openai.com/v1/chat/completions',
    {
      model: OPENAI_MODEL,
      messages: [
        { role: 'system', content: 'You are a traffic operations expert. Be concise and actionable.' },
        { role: 'user', content: prompt },
      ],
      max_tokens: 280,
      temperature: 0.4,
    },
    {
      headers: { Authorization: `Bearer ${OPENAI_KEY}`, 'Content-Type': 'application/json' },
      timeout: 25000,
    }
  );
  return res.data?.choices?.[0]?.message?.content?.trim() || '';
}

async function callOllama(prompt) {
  const res = await axios.post(
    `${OLLAMA_URL}/api/generate`,
    { model: OLLAMA_MODEL, prompt, stream: false },
    { timeout: 60000 }
  );
  return (res.data?.response || '').trim();
}

async function callGemini(prompt) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent?key=${GEMINI_KEY}`;
  const res = await axios.post(
    url,
    { contents: [{ parts: [{ text: prompt }] }] },
    { timeout: 25000 }
  );
  const parts = res.data?.candidates?.[0]?.content?.parts;
  return parts?.map((p) => p.text).join('')?.trim() || '';
}

/**
 * @param {object} ctx - traffic state + agent output
 * @returns {Promise<{ok:boolean, reasoning:string, provider:string, bullets?:string[]}>}
 */
async function explainTraffic(ctx = {}) {
  const prompt = buildPrompt(ctx);
  let reasoning = '';
  let provider = 'template';

  try {
    if (PROVIDER === 'openai' && OPENAI_KEY) {
      reasoning = await callOpenAI(prompt);
      provider = 'openai';
    } else if (PROVIDER === 'ollama') {
      reasoning = await callOllama(prompt);
      provider = 'ollama';
    } else if (PROVIDER === 'gemini' && GEMINI_KEY) {
      reasoning = await callGemini(prompt);
      provider = 'gemini';
    }
  } catch (err) {
    reasoning = '';
    provider = 'template';
  }

  if (!reasoning) {
    reasoning = templateReasoning(ctx);
    provider = 'template';
  }

  const bullets = reasoning
    .split(/(?<=[.!?])\s+/)
    .filter((s) => s.length > 20)
    .slice(0, 4);

  return {
    ok: true,
    reasoning,
    provider,
    bullets,
    timestamp: new Date().toISOString(),
  };
}

/**
 * Voice operator: map user command to structured answer using live state.
 */
function answerVoiceCommand(text, state = {}) {
  const q = String(text || '').toLowerCase();
  const why = explainWhyQuestion(q, state);
  if (why) return why;

  const congestion = state.congestion || [];
  const sorted = [...congestion].sort((a, b) => (b.level || 0) - (a.level || 0));
  const top = sorted[0];

  if (/congestion|traffic|jam|heavy/.test(q)) {
    if (top) {
      return {
        intent: 'congestion_query',
        response: `Highest congestion is at ${top.name} at ${Math.round((top.level || 0) * 100)}%. ${top.suggestion || 'Consider alternate routes.'}`,
      };
    }
    return { intent: 'congestion_query', response: 'No severe congestion reported on monitored segments.' };
  }
  if (/emergency|ambulance|police/.test(q)) {
    const n = (state.priorityVehicles || []).length;
    if (n) {
      return {
        intent: 'emergency_query',
        response: `${n} priority vehicle(s) active. Emergency signal clearance recommended.`,
      };
    }
    return { intent: 'emergency_query', response: 'No active emergency vehicles detected.' };
  }
  if (/alternate|route|divert/.test(q)) {
    const sug = top?.suggestion || state.agent?.recommendation || 'Use secondary corridors per AI routing agent.';
    return { intent: 'routing_query', response: `Alternate routing: ${sug}` };
  }
  if (/signal|green|timing/.test(q)) {
    const rl = state.rlSignal;
    if (rl?.green_seconds) {
      return {
        intent: 'signal_query',
        response: `RL signal plan suggests ${rl.green_seconds}s green at ${rl.junction_id || 'junction'} (confidence ${Math.round((rl.confidence || 0.5) * 100)}%).`,
      };
    }
    return {
      intent: 'signal_query',
      response: state.agent?.decision || 'Maintain adaptive signal timing based on current density.',
    };
  }
  return {
    intent: 'general',
    response: state.llmReasoning || state.agent?.recommendation || 'Traffic network is under autonomous monitoring.',
  };
}

const CAUSE_TEXT = {
  reported_incident: 'a reported incident on or near the road',
  hazard_on_road: 'a hazard detected on the roadway',
  lane_blockage: 'a likely lane blockage (one lane saturated while another is not)',
  demand_surge: 'a surge in demand above this road’s observed baseline',
  capacity_constraint: 'demand close to the capacity of the available lanes',
  upstream_spillback: 'queues spilling back from a congested neighbouring road',
  pedestrian_activity: 'heavy pedestrian activity',
  emergency_operation: 'an active emergency corridor',
  adverse_weather: 'adverse weather reducing road capacity',
  vehicle_slowdown: 'vehicles moving well below free-flow speed (tracked)',
  unexplained_high_density: 'high vehicle density with no identified cause yet',
};

function templateWhy(why) {
  if (!why || why.dataAvailable === false) return 'No live data available';
  const name = (why.target && why.target.name) || 'this location';
  if (!why.significant) {
    const c = why.congestion;
    return `${name} is flowing freely${c ? ` (congestion score ${c.score}, ${c.vehicleCount} vehicles detected)` : ''}. No intervention needed.`;
  }
  const parts = [];
  const pc = why.primaryCause;
  if (pc) {
    const first = pc.evidence && pc.evidence[0];
    parts.push(`${name} is congested mainly because of ${CAUSE_TEXT[pc.cause] || pc.cause}${first ? ` — ${first.label}: ${first.value}` : ''}.`);
  }
  (why.contributingCauses || []).slice(0, 2).forEach((c) => {
    parts.push(`Contributing: ${CAUSE_TEXT[c.cause] || c.cause}.`);
  });
  const f = why.predictedImpact && why.predictedImpact.forecast;
  const h30 = f && f.horizons && f.horizons.find((h) => h.horizonMin === 30 && h.available);
  if (h30) parts.push(`Forecast for +30 min: ${h30.level} (score ${h30.value}).`);
  else if (f && f.horizons && f.horizons.length) parts.push('No forecast yet: not enough observed history.');
  if (why.recommendedActions && why.recommendedActions[0]) parts.push(`Recommended: ${why.recommendedActions[0].text}.`);
  if (why.caveats && why.caveats.length) parts.push(`Note: ${why.caveats.join(' ')}`);
  return parts.join(' ');
}

function numbersIn(text) {
  return (String(text).match(/\d+(?:\.\d+)?/g) || []).map((n) => String(Number(n)));
}

/**
 * Turn a structured WHY packet into prose. The LLM only rephrases the evidence it is given;
 * any answer that contains a number absent from the evidence is rejected (template fallback).
 */
async function explainEvidence(why) {
  const template = templateWhy(why);
  if (PROVIDER === 'template' || !why || why.dataAvailable === false) {
    return { text: template, provider: 'template', grounded: true };
  }
  const packet = JSON.stringify({
    target: why.target, significant: why.significant, congestion: why.congestion,
    primaryCause: why.primaryCause, contributingCauses: why.contributingCauses,
    evidence: why.evidence, predictedImpact: why.predictedImpact && {
      currentDelaySecPer300m: why.predictedImpact.currentDelaySecPer300m,
      delaySecPer300mAt30m: why.predictedImpact.delaySecPer300mAt30m,
    },
    recommendedActions: (why.recommendedActions || []).map((a) => a.text),
    caveats: why.caveats,
  });
  const prompt =
    'Explain to a traffic operator, in 2-4 sentences, why this road is in its current state. ' +
    'Use ONLY the facts in the JSON below. Do not add causes, numbers, places or events that are not in it. ' +
    'If significant is false, say traffic is normal.\n\n' + packet;
  let text = '';
  let provider = 'template';
  try {
    if (PROVIDER === 'openai' && OPENAI_KEY) { text = await callOpenAI(prompt); provider = 'openai'; }
    else if (PROVIDER === 'ollama') { text = await callOllama(prompt); provider = 'ollama'; }
    else if (PROVIDER === 'gemini' && GEMINI_KEY) { text = await callGemini(prompt); provider = 'gemini'; }
  } catch (_) { text = ''; }
  if (!text) return { text: template, provider: 'template', grounded: true };
  const allowed = new Set(numbersIn(packet));
  const invented = numbersIn(text).filter((n) => !allowed.has(n));
  if (invented.length) {
    return { text: template, provider: 'template', grounded: true, rejected: { provider, reason: `LLM introduced numbers not in evidence: ${invented.slice(0, 5).join(', ')}` } };
  }
  return { text, provider, grounded: true };
}

module.exports = {
  explainEvidence,
  templateWhy,
  explainTraffic,
  answerVoiceCommand,
  explainWhyQuestion,
  templateReasoning,
  buildPrompt,
};
