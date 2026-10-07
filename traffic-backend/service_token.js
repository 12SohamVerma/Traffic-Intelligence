/**
 * Service-to-service token for the Flask AI service.
 * When AI_SERVICE_TOKEN is set, every axios request whose origin matches the AI service
 * (PYTHON_AI_DETECT_URL) carries X-Service-Token; Flask rejects requests without it.
 * The token never leaves the server (browsers talk to Node, Node talks to Flask).
 */
const axios = require('axios');

function aiOrigin() {
  try { return new URL(process.env.PYTHON_AI_DETECT_URL || 'http://127.0.0.1:5000/detect').origin; } catch (_) { return null; }
}

function installServiceToken() {
  const token = process.env.AI_SERVICE_TOKEN;
  if (!token) return false;
  const origin = aiOrigin();
  axios.interceptors.request.use((cfg) => {
    try {
      if (origin && new URL(cfg.url, origin).origin === origin) {
        cfg.headers = cfg.headers || {};
        if (typeof cfg.headers.set === 'function') cfg.headers.set('X-Service-Token', token);
        else cfg.headers['X-Service-Token'] = token;
      }
    } catch (_) { /* relative or malformed URL: not the AI service */ }
    return cfg;
  });
  return true;
}

module.exports = { installServiceToken, aiOrigin };
