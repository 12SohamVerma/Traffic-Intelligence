const { agentResult, proposal } = require('./agent_types');

const AGENT_ID = 'incident_detection';
const AGENT_NAME = 'Incident Detection Agent';

function run(ctx) {
  const proposals = [];
  const observations = [];
  const maxOcc = ctx.maxOccupancy ?? 0;
  const avgCong = Number(ctx.avgCongestion) || 0;
  const vehicleCount = ctx.vehicleCount ?? 0;

  if (maxOcc >= 0.85) {
    proposals.push(
      proposal({
        action: 'possible_incident',
        recommendation: 'Dispatch field verification — abnormal junction occupancy',
        reasoning: `Max lane occupancy ${Math.round(maxOcc * 100)}% — possible blockage or incident`,
        confidence: 0.74,
        priority: 'high',
      })
    );
    observations.push(`Abnormal occupancy spike ${Math.round(maxOcc * 100)}%`);
  }

  if (vehicleCount > 40 && avgCong >= 0.75) {
    proposals.push(
      proposal({
        action: 'congestion_anomaly',
        recommendation: 'Investigate sudden congestion cluster',
        reasoning: `${vehicleCount} vehicles with ${Math.round(avgCong * 100)}% network congestion — anomaly pattern`,
        confidence: 0.7,
        priority: 'medium',
      })
    );
  }

  const animalAlerts = ctx.recentAnimalAlerts || [];
  if (animalAlerts.length) {
    const latest = animalAlerts[0];
    proposals.push(
      proposal({
        action: 'animal_crossing_incident',
        recommendation: `Animal crossing alert at ${latest.cameraName || latest.cameraId}`,
        reasoning: latest.message || 'Wildlife on roadway — safety incident risk',
        confidence: 0.85,
        priority: 'high',
        target: latest.cameraId,
      })
    );
    observations.push(`Animal alert: ${latest.animal || 'wildlife'} detected`);
  }

  if (!proposals.length) observations.push('No incident anomalies detected');

  return agentResult(AGENT_ID, AGENT_NAME, { proposals, observations });
}

module.exports = { AGENT_ID, AGENT_NAME, run };
