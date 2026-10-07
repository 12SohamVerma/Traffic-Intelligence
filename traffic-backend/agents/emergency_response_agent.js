/**
 * Emergency Response Agent — reacts only to emergency vehicles reported by GPS/operators
 * and to corridor plans; never to assumed vehicles.
 */
const { agentResult, proposal } = require('./agent_types');

const AGENT_ID = 'emergency_response';
const AGENT_NAME = 'Emergency Response Agent';
const EMERGENCY = new Set(['ambulance', 'police', 'fire_truck', 'fire', 'emergency']);

function run(ctx) {
  const proposals = [];
  const emergencies = (ctx.priorityVehicles || []).filter((v) => EMERGENCY.has(String(v.type || '').toLowerCase()));
  const corridors = ctx.corridors || [];

  emergencies.forEach((v) => {
    const corridor = corridors.find((c) => c.vehicleId === v.id);
    const evidence = [
      { label: 'GPS report', value: `${v.type} ${v.id} at ${Number(v.lat).toFixed(5)}, ${Number(v.lng).toFixed(5)}`, ref: v.id },
      { label: 'Last seen', value: v.updatedAt || 'unknown', ref: v.id },
    ];
    if (corridor) {
      evidence.push({ label: 'Corridor', value: `${corridor.corridorId} ${corridor.state}`, ref: corridor.corridorId });
      if (corridor.simulation) evidence.push({ label: 'Simulated time saved', value: `${corridor.simulation.timeSavedSec} s`, ref: corridor.corridorId });
    }
    proposals.push(
      proposal({
        action: 'emergency_corridor',
        recommendation: corridor
          ? `Corridor ${corridor.corridorId} for ${v.type} ${v.id}: ${corridor.state} — review in Emergency Mobility`
          : `Plan a green corridor for ${v.type} ${v.id} (Emergency Mobility, operator approval required)`,
        reasoning: `${v.type} reported by ${v.provenance || 'gps'}`,
        confidence: v.provenance === 'gps' ? 0.9 : 0.7,
        priority: 'critical',
        target: v.id,
        metadata: { emergency: true, vehicleType: v.type },
        evidence,
        expectedImpact: corridor && corridor.simulation
          ? { metric: 'ambulance ETA', direction: 'decrease', valueSec: corridor.simulation.timeSavedSec, method: 'corridor simulation' }
          : { metric: 'ambulance ETA', direction: 'decrease', quantifiedBy: 'corridor simulation when planned' },
        affectedEntities: [v.id, ...(corridor ? corridor.intersections.map((i) => i.intersectionId) : [])],
        sourceChain: [{ stage: 'gps', vehicleId: v.id, provenance: v.provenance || 'gps' }],
      })
    );
  });

  const observations = emergencies.length
    ? emergencies.map((v) => `${v.type} unit ${v.id} reporting (${v.provenance || 'gps'})`)
    : ['No emergency vehicles reported'];

  return agentResult(AGENT_ID, AGENT_NAME, {
    proposals,
    observations,
    status: emergencies.length ? 'warning' : 'ok',
  });
}

module.exports = { AGENT_ID, AGENT_NAME, run };
