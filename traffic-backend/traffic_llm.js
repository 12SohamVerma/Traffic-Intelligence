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
  return lines.join('\n');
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

module.exports = {
  explainTraffic,
  answerVoiceCommand,
  templateReasoning,
  buildPrompt,
};
