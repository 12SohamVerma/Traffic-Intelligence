/**
 * Node bridge to Python advanced modules (LangChain, RL signal, LLM reasoning).
 */

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const AI_DIR = path.join(__dirname, 'ai_models');
const BRIDGE_SCRIPT = path.join(AI_DIR, 'run_advanced_bridge.py');
const PYTHON = process.env.PYTHON_PATH || 'python';

function runAdvanced(input) {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(BRIDGE_SCRIPT)) {
      return resolve({ ok: false, error: 'advanced bridge not installed', fallback: true });
    }
    const proc = spawn(PYTHON, [BRIDGE_SCRIPT], {
      cwd: AI_DIR,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (d) => { stdout += d.toString(); });
    proc.stderr.on('data', (d) => { stderr += d.toString(); });
    proc.on('error', reject);
    proc.on('close', (code) => {
      try {
        const out = JSON.parse(stdout || '{}');
        if (code !== 0 && !out.ok) reject(new Error(out.error || stderr || `exit ${code}`));
        else resolve(out);
      } catch (e) {
        reject(new Error(stderr || stdout || e.message));
      }
    });
    proc.stdin.write(JSON.stringify(input));
    proc.stdin.end();
  });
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
