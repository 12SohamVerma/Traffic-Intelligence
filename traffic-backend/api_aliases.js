/**
 * Domain API namespaces mapped onto the existing handlers (no duplicated logic).
 * Original routes (/api/city/*, /api/ai/*, /api/route/*) keep working unchanged.
 */
const ALIASES = [
  // [method or '*', alias prefix, target prefix, extra query]
  ['*', '/api/traffic/state', '/api/city/congestion'],
  ['*', '/api/traffic/roads', '/api/city/congestion'],
  ['*', '/api/digital-twin/state', '/api/city/state'],
  ['*', '/api/digital-twin/nearby', '/api/city/nearby'],
  ['*', '/api/digital-twin/entities', '/api/city/entities'],
  ['GET', '/api/incidents', '/api/city/events', 'family=incident'],
  ['*', '/api/incidents', '/api/city/events'],
  ['*', '/api/events', '/api/city/events'],
  ['*', '/api/routing/strategies', '/api/city/route/strategies'],
  ['*', '/api/routing/route', '/api/city/route'],
  ['*', '/api/green-corridor', '/api/city/corridors'],
  ['*', '/api/emergency/corridors', '/api/city/corridors'],
  ['*', '/api/emergency/hospitals', '/api/city/hospitals'],
  ['*', '/api/emergency/vehicles', '/api/city/vehicles'],
  ['*', '/api/prediction', '/api/city/predict'],
  ['POST', '/api/simulation/run', '/api/city/simulate'],
  ['*', '/api/simulation', '/api/city/simulate'],
  ['*', '/api/voice', '/api/city/voice'],
  ['*', '/api/why', '/api/city/why'],
  ['*', '/api/search', '/api/city/search'],
  ['*', '/api/perception/detections', '/api/city/detections'],
  ['*', '/api/knowledge', '/api/city/knowledge'],
  ['GET', '/api/agents', '/api/ai/multi-agent'],
  ['GET', '/api/coordinator/decisions', '/api/ai/multi-agent'],
  ['*', '/api/lane/state', '/api/ai/lanes'],
];

function aliasMiddleware(req, res, next) {
  const [path, query = ''] = req.url.split('?');
  for (const [method, alias, target, extra] of ALIASES) {
    if (method !== '*' && method !== req.method) continue;
    if (path === alias || path.startsWith(alias + '/')) {
      const rest = path.slice(alias.length);
      const q = [query, extra].filter(Boolean).join('&');
      req.url = target + rest + (q ? `?${q}` : '');
      res.setHeader('X-Api-Alias-Of', target + rest);
      break;
    }
  }
  next();
}

module.exports = { aliasMiddleware, ALIASES };
