const axios = require('axios');
const path = require('path');
const fs = require('fs');

const AI_DIR = path.join(__dirname, 'ai_models');
const BRIDGE_SCRIPT = path.join(AI_DIR, 'run_advanced_bridge.py');

async function callBridgeEndpoint(endpointPath, payload) {
  const detectUrl = process.env.PYTHON_AI_DETECT_URL || 'http://127.0.0.1:5000/detect';
  let targetUrl = detectUrl;
  try {
    const u = new URL(detectUrl);
    u.pathname = endpointPath;
    u.search = '';
    targetUrl = u.toString();
  } catch (_) {
    targetUrl = `http://127.0.0.1:5000${endpointPath}`;
  }

  const startTime = Date.now();
  try {
    const response = await axios.post(targetUrl, payload, {
      headers: { 'Content-Type': 'application/json' },
      timeout: 30000,
    });
    const latency = Date.now() - startTime;
    try {
      require('./monitoring').recordBridgeCall(latency, true);
    } catch (_) {}
    return response.data;
  } catch (err) {
    const latency = Date.now() - startTime;
    try {
      require('./monitoring').recordBridgeCall(latency, false);
    } catch (_) {}
    throw err;
  }
}

async function runAdvanced(input) {
  const action = input.action || '';
  if (action === 'langchain_workflow') {
    return callBridgeEndpoint('/api/bridge/langchain', input);
  } else if (action === 'rl_signal') {
    return callBridgeEndpoint('/api/bridge/rl', input);
  } else if (action === 'llm_reason') {
    return callBridgeEndpoint('/api/bridge/llm', input);
  }
  throw new Error(`Unknown action: ${action}`);
}

async function runLangChainWorkflow(ctx) {
  try {
    return await runAdvanced({ action: 'langchain_workflow', context: ctx });
  } catch (e) {
    return { ok: false, error: e.message, steps: [], fallback: true };
  }
}

async function runRlSignal(ctx) {
  try {
    return await runAdvanced({ action: 'rl_signal', context: ctx });
  } catch (e) {
    return { ok: false, error: e.message, fallback: true };
  }
}

async function runLlmPython(ctx) {
  try {
    return await runAdvanced({ action: 'llm_reason', context: ctx });
  } catch (e) {
    return { ok: false, error: e.message, fallback: true };
  }
}

function isAvailable() {
  return fs.existsSync(BRIDGE_SCRIPT);
}

module.exports = {
  runAdvanced,
  runLangChainWorkflow,
  runRlSignal,
  runLlmPython,
  isAvailable,
};
