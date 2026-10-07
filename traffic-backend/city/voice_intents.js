/**
 * Intent-oriented voice operations. Read-only / advisory intents run immediately;
 * anything that would change the physical world (signals, corridors, closures) is never
 * executed by voice — the operator is pointed to the approval flow instead.
 */
const { explainEvidence } = require('../traffic_llm');
const geocode = require('./geocode');

const lastPlans = new Map(); // requester -> last route plan (for 'why did the AI choose this route')
function rememberPlan(who, plan) { lastPlans.set(who || 'anon', plan); if (lastPlans.size > 200) lastPlans.delete(lastPlans.keys().next().value); }

const INTENTS = [
  { id: 'history_here', re: /\bwhat (happened|did (we|you|the system) do)\b|\b(history|decisions?)\b.*\b(here|this (place|road|junction))\b/i },
  { id: 'policy', re: /\b(procedure|policy|sop|protocol|playbook|guideline|what does the platform do|how (do|does|should) .*(corridor|incident|closure|hazard|forecast|simulation))\b/i },
  { id: 'show_camera', re: /\b(show|open|view)\b.*\b(camera|cam)\s*([0-9]+)/i },
  { id: 'show_corridor', re: /\b(show|open|view)\b.*\b(ambulance|green)?\s*corridors?\b/i },
  { id: 'why_route', re: /\bwhy\b.*\b(route|path)\b/i },
  { id: 'simulate_close', re: /\bsimulat\w*\b.*\bclos\w*\b|\bwhat if\b.*\bclos\w*\b/i },
  { id: 'unsafe_control', re: /\b(turn|switch|set|make|change|force)\b.*\b(signal|light|green|red)\b|\b(activate|approve|start)\b.*\bcorridor\b|\b(close|block|open)\b.*\b(road|lane|street)\b/i },
  { id: 'hospital_route', re: /\bhospital\b/i },
  { id: 'why_here', re: /\bwhy\b.*\b(traffic|jam|congest\w*|slow|bad|red)\b/i },
  { id: 'around_congestion', re: /\b(around|avoid)\b.*\b(congestion|traffic|jam)\b/i },
  { id: 'find_route', re: /\b(another|alternate|alternative|different|new)\b.*\broute\b|\bfind\b.*\broute\b|\breroute\b/i },
  { id: 'nearby_incidents', re: /\b(incident|accident|hazard|closure)s?\b/i },
  { id: 'around_me', re: /\bwhat'?s?\s*(is\s*)?(happening|going on)\b|\baround me\b/i },
  { id: 'where_am_i', re: /\bwhere am i\b|\bmy location\b/i },
];

function detectIntent(text) {
  const t = String(text || '').trim();
  const hit = INTENTS.find((i) => i.re.test(t));
  return hit ? hit.id : null;
}

function needPosition(intent) {
  return { intent, response: 'I need your location first — enable GPS so I can answer that.', executed: false, needs: 'position' };
}

async function handleVoice(brain, { text, lat, lng, destination, requester }) {
  const intent = detectIntent(text);
  if (!intent) return null; // let the legacy voice handler answer
  const pos = Number.isFinite(Number(lat)) && Number.isFinite(Number(lng)) ? { lat: Number(lat), lng: Number(lng) } : null;

  if (intent === 'policy') {
    const r = brain.knowledge.ask(text);
    return {
      intent, executed: false,
      response: r.answer + (r.sources.length ? ` Sources: ${r.sources.slice(0, 2).map((s) => `[${s.ref}] ${s.file} — ${s.heading}`).join('; ')}.` : ''),
      data: { knowledge: r },
    };
  }

  if (intent === 'unsafe_control') {
    return {
      intent,
      executed: false,
      response: 'I can’t change signals, corridors or closures by voice. Open the Emergency Mobility or WHY panel to review a plan and approve it as an operator. This deployment has no signal-controller integration, so actions are recommendations only.',
    };
  }

  if (intent === 'history_here') {
    if (!pos) return needPosition(intent);
    const { DecisionMemory, timeWindow } = require('./decision_memory');
    const w = timeWindow(text);
    const radiusM = 600;
    const rows = await brain.memory.query({ lat: pos.lat, lng: pos.lng, radiusM, from: w.from, to: w.to, limit: 300 });
    const sum = DecisionMemory.summarize(rows);
    return {
      intent, executed: false,
      response: rows.length ? `Within ${radiusM} m, ${w.label}: ${sum.text}` : `Nothing recorded within ${radiusM} m ${w.label}.`,
      data: { memory: { window: w, radiusM, counts: sum.counts, records: rows.slice(0, 30) } },
    };
  }

  if (intent === 'where_am_i') {
    if (!pos) return needPosition(intent);
    const seg = brain.segmentAt(pos.lat, pos.lng);
    const road = seg ? brain.world.road(seg.cameraId) : null;
    const near = brain.world.nearby(pos.lat, pos.lng, 1000, ['camera'])[0];
    const place = await geocode.reverse(pos.lat, pos.lng);
    const where = place && place.label ? place.label + (place.state && !place.label.includes(place.state) ? ', ' + place.state : '') : null;
    return {
      intent, executed: false,
      response: (where ? `You are on ${where}` : 'Place name unavailable') +
        (road && seg.d <= 300 && road.name && (!where || !where.includes(road.name)) ? `, near ${road.displayName}` : '') +
        (near ? `. Nearest monitored camera: ${near.name}, ${near.distanceM} m away.` : '. No monitored camera within 1 km.') +
        ` (${pos.lat.toFixed(5)}, ${pos.lng.toFixed(5)})`,
      action: { type: 'fly_to', lat: pos.lat, lng: pos.lng, requiresConfirmation: false },
      data: { position: pos, place, road: road && seg.d <= 300 ? road : null, nearestCamera: near || null },
    };
  }

  if (intent === 'show_camera') {
    const n = (text.match(/(?:camera|cam)\s*([0-9]+)/i) || [])[1];
    const cam = brain.cameras.find((c, i) => c.id === 'cam' + n || String(i + 1) === n);
    if (!cam) return { intent, executed: false, response: `Camera ${n} is not in this deployment; ${brain.cameras.length} cameras are configured.` };
    const seg = brain.pipeline.get(cam.id);
    return {
      intent, executed: false,
      response: `${cam.name}: ` + (seg ? `${seg.vehicleCount} vehicles, ${seg.congestionLevel} (${seg.provenance}, ${seg.ageSec}s ago).` : 'No live data available.'),
      action: { type: 'fly_to', entity: 'camera', id: cam.id, lat: cam.lat, lng: cam.lng, requiresConfirmation: false },
      data: { camera: brain.world.camera(cam.id) },
    };
  }

  if (intent === 'show_corridor') {
    const open = brain.corridors.list().filter((c) => ['PENDING_APPROVAL', 'APPROVED', 'ACTIVE'].includes(c.state));
    if (!open.length) return { intent, executed: false, response: 'No ambulance corridor is open.' };
    const c = open[0];
    const s = c.summary || {};
    return {
      intent, executed: false,
      response: `Corridor for ${c.vehicleId} to ${c.destination ? c.destination.name : 'pending destination'} is ${c.state}: ` +
        `${s.distanceKm != null ? s.distanceKm + ' km, ' : ''}${s.etaSec != null ? 'ETA ' + Math.round(s.etaSec / 60 * 10) / 10 + ' min, ' : ''}${s.intersections || 0} monitored intersection(s). Recommendation mode — no signal has been changed.`,
      action: { type: 'show_corridor', id: c.corridorId, requiresConfirmation: false },
      data: { corridor: { corridorId: c.corridorId, state: c.state, summary: s, route: c.route } },
    };
  }

  if (intent === 'why_route') {
    const plan = lastPlans.get(requester || 'anon');
    if (!plan) return { intent, executed: false, response: 'No route has been planned in this session yet. Ask me to find a route first.' };
    return { intent, executed: false, response: plan.reasoning.join(' '), data: { plan } };
  }

  if (intent === 'around_me' || intent === 'nearby_incidents') {
    if (!pos) return needPosition(intent);
    const radius = 1500;
    const events = brain.world.nearby(pos.lat, pos.lng, radius, ['event']);
    const incidents = events.filter((e) => intent === 'around_me' || ['incident', 'hazard'].includes(e.family));
    const roads = brain.world.nearby(pos.lat, pos.lng, radius, ['road']).filter((r) => r.state && !r.state.stale);
    const parts = [];
    if (!incidents.length && !roads.length) parts.push('No live data available around you.');
    if (incidents.length) parts.push(`${incidents.length} active ${intent === 'nearby_incidents' ? 'incident/hazard ' : ''}event(s) within ${radius / 1000} km: ` + incidents.slice(0, 3).map((e) => `${e.type} ${e.distanceM} m away (confidence ${e.confidence})`).join('; ') + '.');
    else if (intent === 'nearby_incidents') parts.push(`No active incidents within ${radius / 1000} km.`);
    if (intent === 'around_me' && roads.length) parts.push('Monitored roads: ' + roads.slice(0, 3).map((r) => `${r.displayName} ${r.state.congestionLevel} (${r.state.provenance})`).join('; ') + '.');
    return { intent, executed: false, response: parts.join(' '), data: { events: incidents.slice(0, 10), roads: roads.slice(0, 5) } };
  }

  if (intent === 'why_here') {
    if (!pos) return needPosition(intent);
    const seg = brain.segmentAt(pos.lat, pos.lng);
    if (!seg || seg.d > 600) return { intent, executed: false, response: 'No monitored road near you — No live data available.' };
    const why = await brain.rootCause.explainSegment(seg.cameraId);
    const text2 = await explainEvidence(why);
    return { intent, executed: false, response: text2.text, data: { why, provider: text2.provider } };
  }

  if (intent === 'find_route' || intent === 'around_congestion' || intent === 'hospital_route') {
    if (!pos) return needPosition(intent);
    let dest = destination && Number.isFinite(Number(destination.lat)) ? { lat: Number(destination.lat), lng: Number(destination.lng) } : null;
    let strategy = intent === 'around_congestion' ? 'low-congestion' : intent === 'find_route' ? 'alternate' : 'emergency';
    let hospital = null;
    if (intent === 'hospital_route') {
      const hs = brain.world.nearby(pos.lat, pos.lng, 15000, ['hospital']);
      if (!hs.length) return { intent, executed: false, response: 'No hospital data available right now.' };
      const options = [];
      for (const h of hs.slice(0, 3)) {
        try { options.push({ h, plan: await brain.routing.plan(pos, h, 'fastest') }); } catch (_) { /* skip */ }
      }
      if (!options.length) return { intent, executed: false, response: 'Could not route to a nearby hospital.' };
      options.sort((a, b) => a.plan.selected.predictedDurationMin - b.plan.selected.predictedDurationMin);
      hospital = options[0].h;
      dest = { lat: hospital.lat, lng: hospital.lng };
      strategy = 'fastest';
      const plan = options[0].plan;
      rememberPlan(requester, plan);
      return {
        intent, executed: false,
        response: `Fastest hospital: ${hospital.name}, ${plan.selected.predictedDurationMin} min (${plan.selected.distanceKm} km). ${plan.reasoning[0] || ''}`.trim(),
        action: { type: 'show_route', strategy, destination: dest, requiresConfirmation: false },
        data: { hospital, plan, alternatives: options.map((o) => ({ name: o.h.name, minutes: o.plan.selected.predictedDurationMin })) },
      };
    }
    if (!dest) return { intent, executed: false, response: 'Where to? Set a destination on the map first, then ask again.', needs: 'destination' };
    const plan = await brain.routing.plan(pos, dest, strategy);
    rememberPlan(requester, plan);
    return {
      intent, executed: false,
      response: `Route ${plan.selected.label}: ${plan.selected.predictedDurationMin} min, ${plan.selected.distanceKm} km. ${plan.reasoning.join(' ')}`.trim(),
      action: { type: 'show_route', strategy, destination: dest, requiresConfirmation: false },
      data: { plan },
    };
  }

  if (intent === 'simulate_close') {
    if (!pos) return needPosition(intent);
    const seg = brain.segmentAt(pos.lat, pos.lng);
    if (!seg || seg.d > 600) return { intent, executed: false, response: 'No monitored road near you to simulate.' };
    try {
      const sim = await brain.simulation.run({ type: 'close_road', params: { cameraId: seg.cameraId } });
      const b = sim.baseline.summary;
      const r = sim.result.summary;
      return {
        intent, executed: false,
        response: `Simulation only: closing ${brain.world.road(seg.cameraId).displayName} changes travel-time index ${b.travelTimeIndex} → ${r.travelTimeIndex} and roads over capacity ${b.roadsOverCapacity} → ${r.roadsOverCapacity}. Nothing was closed.`,
        data: { simulation: sim },
      };
    } catch (err) {
      return { intent, executed: false, response: err.message };
    }
  }
  return null;
}

module.exports = { handleVoice, detectIntent };
