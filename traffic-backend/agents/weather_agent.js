/**
 * Weather Agent (Stage 13).
 * Input: ctx.weather — normalized snapshot from city/weather.js (provider, observedAt, impact).
 * Never invents conditions: unavailable provider → observation only, no proposals.
 */
const { agentResult, proposal } = require('./agent_types');

const AGENT_ID = 'weather';
const AGENT_NAME = 'Weather Agent';

function run(ctx) {
  const w = ctx.weather;
  const observations = [];
  const proposals = [];
  if (!w || !w.available) {
    observations.push(`Weather data unavailable${w && w.reason ? ` (${w.reason})` : ''}`);
    return agentResult(AGENT_ID, AGENT_NAME, { observations, status: 'no_data' });
  }
  observations.push(`${w.condition}, ${w.temperatureC} °C, precipitation ${w.precipitationMmH} mm/h, visibility ${w.visibilityM} m, wind ${w.windKmh} km/h (${w.provider}, ${w.observedAt})`);
  const impact = w.impact;
  if (impact && impact.adverse) {
    const congested = (ctx.congestion || []).filter((s) => s.level >= 2 && !s.stale).map((s) => s.cameraId);
    proposals.push(proposal({
      action: 'weather_advisory',
      recommendation: `Weather advisory: ${impact.reasons.join(', ')} — reduce speed advisories, extend clearance intervals (recommendation)`,
      reasoning: `Estimated capacity × ${impact.capacityFactor}, free-flow speed × ${impact.speedFactor} (${impact.method})`,
      // no measured accuracy for the impact estimate → heuristic-default confidence
      priority: impact.capacityFactor <= 0.88 ? 'high' : 'medium',
      evidence: [
        { label: 'Weather', value: observations[0] },
        { label: 'Capacity estimate', value: `× ${impact.capacityFactor}` },
      ],
      expectedImpact: congested.length ? `${congested.length} congested road(s) lose further capacity` : 'Lower capacity network-wide',
      affectedEntities: congested.map((id) => `seg-${id}`),
      sourceChain: [{ source: 'weather', provider: w.provider, observedAt: w.observedAt, provenance: 'model-based current conditions' }],
    }));
  }
  return agentResult(AGENT_ID, AGENT_NAME, { observations, proposals });
}

module.exports = { AGENT_ID, AGENT_NAME, run };
