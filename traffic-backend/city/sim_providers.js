/**
 * Simulation providers.
 *
 *   deterministic-bpr  (default, always available) — city/simulation.js static BPR link model
 *   sumo               (optional) — Eclipse SUMO microsimulation, used only if a sumo binary is found:
 *                        SUMO_BINARY, $SUMO_HOME/bin/sumo, or `sumo` on PATH (netconvert alongside)
 *
 * SUMO model (per observed road, isolated corridor — no network rerouting):
 *   - one edge of the road's lanes / free-flow speed, 500 m, with a signal at its end when the road has one
 *   - demand: q = (v/c from the observed baseline) × 1800 veh/h/lane (HCM-style base saturation flow)
 *   - scenario modifications: incident (lanes closed), surge (demand ×), signal_strategy (green ratio),
 *     weather (speed factor). close_road / diversion / ambulance need rerouting → not supported in SUMO here.
 *   - baseline and scenario are both simulated (900 s, seed fixed) and compared via edgeData output.
 * Results are labelled SIMULATION with the engine name.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const SUMO_SCENARIOS = ['incident', 'surge', 'signal_strategy', 'weather'];
const SAT_FLOW = 1800;
const EDGE_M = 500;
const SIM_S = 900;

function exists(p) { try { return !!p && fs.statSync(p).isFile(); } catch (_) { return false; } }

function findBinary(name) {
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  const cands = [];
  if (name === 'sumo' && process.env.SUMO_BINARY) cands.push(process.env.SUMO_BINARY);
  if (name === 'netconvert' && process.env.SUMO_BINARY) cands.push(path.join(path.dirname(process.env.SUMO_BINARY), exe));
  if (process.env.SUMO_HOME) cands.push(path.join(process.env.SUMO_HOME, 'bin', exe));
  (process.env.PATH || '').split(path.delimiter).forEach((d) => cands.push(path.join(d, exe)));
  return cands.find(exists) || null;
}

function run(bin, args, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`${path.basename(bin)} failed: ${(stderr || err.message).toString().split('\n').slice(0, 3).join(' ')}`));
      resolve(stdout);
    });
  });
}

const xmlEsc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
const r2 = (x) => Math.round(x * 100) / 100;

class DeterministicProvider {
  constructor(engine) { this.engine = engine; this.name = 'deterministic-bpr'; }
  availability() { return { name: this.name, available: true, method: 'static BPR link model (city/simulation.js)' }; }
  async run(scenario, opts) { return { ...(await this.engine.run(scenario, opts)), engine: this.name }; }
}

class SumoProvider {
  constructor(engine) {
    this.engine = engine;
    this.name = 'sumo';
    this.sumo = findBinary('sumo');
    this.netconvert = findBinary('netconvert');
    this.version = null;
  }

  availability() {
    if (!this.sumo || !this.netconvert) {
      return { name: this.name, available: false, message: 'SUMO not installed', reason: 'set SUMO_HOME or SUMO_BINARY (sumo + netconvert required)' };
    }
    return { name: this.name, available: true, binary: this.sumo, version: this.version, scenarios: SUMO_SCENARIOS };
  }

  async probe() {
    if (!this.sumo) return;
    try { this.version = (await run(this.sumo, ['--version'], 10000)).split('\n')[0].trim(); } catch (_) { this.version = null; }
  }

  _links(baselineOverride) {
    const base = this.engine.baseline(baselineOverride);
    if (!base.links.length) throw Object.assign(new Error('No live data available — no observed roads to simulate.'), { statusCode: 409 });
    return base;
  }

  /** Build plain-XML network + flows for a set of links, run SUMO, return per-edge metrics. */
  async _simulate(links, dir, tag) {
    const nodes = []; const edges = []; const tls = [];
    links.forEach((l, i) => {
      const y = i * 200;
      nodes.push(`<node id="a${i}" x="0" y="${y}"/>`);
      nodes.push(`<node id="b${i}" x="${EDGE_M}" y="${y}"${l.signal ? ' type="traffic_light"' : ''}/>`);
      nodes.push(`<node id="c${i}" x="${EDGE_M + 100}" y="${y}"/>`);
      const speed = (l.freeSpeedKmh * (l.speedFactor || 1)) / 3.6;
      edges.push(`<edge id="e${i}" from="a${i}" to="b${i}" numLanes="${l.lanes}" speed="${r2(speed)}"/>`);
      edges.push(`<edge id="x${i}" from="b${i}" to="c${i}" numLanes="${l.lanes}" speed="${r2(speed)}"/>`);
      if (l.signal) tls.push({ i, green: l.greenRatio });
    });
    const nod = path.join(dir, `${tag}.nod.xml`);
    const edg = path.join(dir, `${tag}.edg.xml`);
    const net = path.join(dir, `${tag}.net.xml`);
    fs.writeFileSync(nod, `<nodes>\n${nodes.join('\n')}\n</nodes>\n`);
    fs.writeFileSync(edg, `<edges>\n${edges.join('\n')}\n</edges>\n`);
    await run(this.netconvert, ['--node-files', nod, '--edge-files', edg, '--output-file', net, '--no-turnarounds', 'true', '--tls.default-type', 'static']);

    // closed lanes (incident) and fixed-time signal plans (green ratio over a 90 s cycle)
    const add = [];
    links.forEach((l, i) => {
      for (let k = 0; k < (l.closedLanes || 0); k++) add.push(`<rerouter id="rr${i}_${k}" edges="e${i}"><interval begin="0" end="${SIM_S}"><closingLaneReroute id="e${i}_${l.lanes - 1 - k}" disallow="all"/></interval></rerouter>`);
    });
    tls.forEach(({ i, green }) => {
      const g = Math.max(5, Math.round(90 * green) - 3);
      add.push(`<tlLogic id="b${i}" type="static" programID="sim" offset="0"><phase duration="${g}" state="${'G'.repeat(links[i].lanes)}"/><phase duration="3" state="${'y'.repeat(links[i].lanes)}"/><phase duration="${Math.max(5, 90 - g - 3)}" state="${'r'.repeat(links[i].lanes)}"/></tlLogic>`);
    });
    const addFile = path.join(dir, `${tag}.add.xml`);
    const edgeOut = path.join(dir, `${tag}.edgedata.xml`);
    add.push(`<edgeData id="ed" file="${xmlEsc(path.basename(edgeOut))}" begin="0" end="${SIM_S}" excludeEmpty="true"/>`);
    fs.writeFileSync(addFile, `<additional>\n${add.join('\n')}\n</additional>\n`);

    const flows = links.map((l, i) => `<flow id="f${i}" begin="0" end="${SIM_S}" vehsPerHour="${Math.max(1, Math.round(l.flowVph))}" from="e${i}" to="x${i}" departLane="best" departSpeed="max"/>`);
    const rou = path.join(dir, `${tag}.rou.xml`);
    fs.writeFileSync(rou, `<routes>\n<vType id="DEFAULT_VEHTYPE" sigma="0.5"/>\n${flows.join('\n')}\n</routes>\n`);
    const t0 = Date.now();
    const tripOut = path.join(dir, `${tag}.tripinfo.xml`);
    // no teleports (jams must show up as delay); unfinished trips are written so queued vehicles count
    await run(this.sumo, ['-n', net, '-r', rou, '-a', addFile, '--begin', '0', '--end', String(SIM_S + 600), '--seed', '42', '--no-step-log', 'true', '--no-warnings', 'true',
      '--time-to-teleport', '-1', '--tripinfo-output', tripOut, '--tripinfo-output.write-unfinished', 'true'], 120000);
    const xml = fs.readFileSync(path.join(dir, path.basename(edgeOut)), 'utf8');
    const out = {};
    for (const m of xml.matchAll(/<edge id="(e\d+)"([^>]*)\/?>/g)) {
      const attr = (k) => { const a = m[2].match(new RegExp(`\\b${k}="([^"]+)"`)); return a ? Number(a[1]) : null; };
      out[m[1]] = { travelTimeSec: attr('traveltime'), waitingTimeSec: attr('waitingTime'), meanSpeedMs: attr('speed'), entered: attr('entered'), left: attr('left'), density: attr('density') };
    }
    // per-road trip statistics: time in system = insertion delay (queue spill-back) + trip duration
    const trips = {};
    const txml = fs.readFileSync(tripOut, 'utf8');
    for (const m of txml.matchAll(/<tripinfo ([^>]*?)\/?>/g)) {
      const a = (k) => { const x = m[1].match(new RegExp('\\b' + k + '="([^"]+)"')); return x ? x[1] : null; };
      const road = (a('id') || '').match(/^f(\d+)\./);
      if (!road) continue;
      const t = trips['e' + road[1]] || (trips['e' + road[1]] = { vehicles: 0, completed: 0, timeInSystemSec: 0, insertionDelaySec: 0 });
      const delay = Number(a('departDelay')) || 0;
      const dur = Math.max(0, Number(a('duration')) || 0);
      t.vehicles += 1;
      if (Number(a('arrival')) >= 0) t.completed += 1;
      t.timeInSystemSec += delay + dur;
      t.insertionDelaySec += delay;
    }
    return { edges: out, trips, wallMs: Date.now() - t0 };
  }

  _toSumoLinks(base, mods) {
    return base.links.filter((l) => l.open && l.capacity > 0).map((l) => {
      const vc = l.demand / l.capacity;
      const lanes = Math.max(1, Math.min(6, Math.round(l.lanes || 2)));
      const m = mods[l.cameraId] || {};
      const all = mods['*'] || {};
      return {
        cameraId: l.cameraId,
        road: l.road,
        lanes,
        freeSpeedKmh: l.freeSpeedKmh || 40,
        flowVph: Math.min(1.5, vc) * SAT_FLOW * lanes * (m.demandFactor || 1) * (all.demandFactor || 1),
        signal: m.greenRatio != null,
        greenRatio: m.greenRatio,
        closedLanes: Math.min(lanes - 1, m.closedLanes || 0),
        speedFactor: all.speedFactor || 1,
      };
    });
  }

  async run(scenario, { baselineOverride } = {}) {
    if (!this.availability().available) throw Object.assign(new Error('SUMO not installed'), { statusCode: 409 });
    if (!scenario || !SUMO_SCENARIOS.includes(scenario.type)) {
      throw Object.assign(new Error(`SUMO provider supports ${SUMO_SCENARIOS.join(', ')}; use engine=deterministic for ${scenario && scenario.type}`), { statusCode: 400 });
    }
    const p = scenario.params || {};
    const base = this._links(baselineOverride);
    const mods = {};
    const notes = [];
    const need = (id) => { if (!base.links.find((l) => l.cameraId === id)) throw Object.assign(new Error(`road for ${id} is not observed / unknown`), { statusCode: 400 }); };
    switch (scenario.type) {
      case 'incident': need(p.cameraId); mods[p.cameraId] = { closedLanes: Math.max(1, Math.min(3, Number(p.lanesBlocked) || 1)) }; notes.push(`${mods[p.cameraId].closedLanes} lane(s) closed (SUMO closingLaneReroute) on ${p.cameraId}.`); break;
      case 'surge': { const pct = Number(p.percent); if (!Number.isFinite(pct)) throw Object.assign(new Error('params.percent required'), { statusCode: 400 }); mods[p.cameraId || '*'] = { demandFactor: 1 + pct / 100 }; notes.push(`Demand × ${1 + pct / 100}.`); break; }
      case 'signal_strategy': { need(p.cameraId); const g = Number(p.greenRatio); if (!(g > 0 && g < 1)) throw Object.assign(new Error('params.greenRatio must be between 0 and 1'), { statusCode: 400 }); mods[p.cameraId] = { greenRatio: g }; notes.push(`Fixed-time signal, 90 s cycle, green ratio ${g} on ${p.cameraId} (baseline uses 0.45). Recommendation only — no controller integration.`); break; }
      case 'weather': {
        let f = Number(p.speedFactor);
        if (!Number.isFinite(f)) { const w = this.engine.weather ? this.engine.weather() : null; f = w && w.available && w.impact ? w.impact.speedFactor : NaN; }
        if (!Number.isFinite(f)) throw Object.assign(new Error('Weather data unavailable — supply params.speedFactor'), { statusCode: 409 });
        mods['*'] = { speedFactor: Math.max(0.5, Math.min(1, f)) };
        notes.push(`Free-flow speed × ${mods['*'].speedFactor} on all roads.`);
        break;
      }
      default: break;
    }
    // baseline signal at the same approach for a like-for-like comparison
    const baseMods = {};
    if (scenario.type === 'signal_strategy') baseMods[p.cameraId] = { greenRatio: 0.45 };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tms-sumo-'));
    try {
      const b = await this._simulate(this._toSumoLinks(base, baseMods), dir, 'base');
      const s = await this._simulate(this._toSumoLinks(base, { ...baseMods, ...mods }), dir, 'scen');
      const linksB = this._toSumoLinks(base, baseMods);
      const roads = linksB.map((l, i) => {
        const eb = b.edges[`e${i}`] || {}; const es = s.edges[`e${i}`] || {};
        const tb = b.trips[`e${i}`] || {}; const ts = s.trips[`e${i}`] || {};
        const m = (t, e) => ({
          travelTimeSec: e.travelTimeSec, waitingTimeSec: e.waitingTimeSec,
          vehicles: t.vehicles || 0, completed: t.completed || 0, unfinished: (t.vehicles || 0) - (t.completed || 0),
          meanTimeInSystemSec: t.vehicles ? r2(t.timeInSystemSec / t.vehicles) : null,
          meanInsertionDelaySec: t.vehicles ? r2(t.insertionDelaySec / t.vehicles) : null,
          vehicleHours: r2((t.timeInSystemSec || 0) / 3600),
        });
        return {
          cameraId: l.cameraId, road: l.road, lanes: l.lanes, demandVph: Math.round(l.flowVph),
          baseline: m(tb, eb),
          scenario: m(ts, es),
          deltaTravelTimeSec: eb.travelTimeSec != null && es.travelTimeSec != null ? r2(es.travelTimeSec - eb.travelTimeSec) : null,
        };
      });
      const tot = (k, w) => roads.reduce((a, r) => a + (r[w][k] || 0), 0);
      return {
        scenario,
        kind: 'network',
        engine: this.name,
        engineVersion: this.version,
        provenance: base.provenance,
        label: 'SIMULATION',
        roads,
        summary: {
          baselineVehicleHours: r2(tot('vehicleHours', 'baseline')),
          scenarioVehicleHours: r2(tot('vehicleHours', 'scenario')),
          baselineThroughput: tot('completed', 'baseline'),
          scenarioThroughput: tot('completed', 'scenario'),
          baselineUnfinished: tot('unfinished', 'baseline'),
          scenarioUnfinished: tot('unfinished', 'scenario'),
          metric: 'vehicle-hours = Σ (insertion delay + trip time) over all generated vehicles incl. unfinished; throughput = completed trips',
        },
        notes,
        method: `SUMO microsimulation, ${SIM_S} s demand window, seed 42; one isolated 500 m corridor per observed road; demand = observed v/c × ${SAT_FLOW} veh/h/lane. No rerouting between roads; no teleports.`,
        wallMs: b.wallMs + s.wallMs,
        generatedAt: new Date().toISOString(),
      };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

class SimulationProviders {
  constructor(engine) {
    this.deterministic = new DeterministicProvider(engine);
    this.sumo = new SumoProvider(engine);
    this.sumo.probe().catch(() => {});
  }

  engines() { return [this.deterministic.availability(), this.sumo.availability()]; }

  async run(engineName, scenario, opts) {
    if (engineName === 'sumo') return this.sumo.run(scenario, opts);
    return this.deterministic.run(scenario, opts);
  }
}

module.exports = { SimulationProviders, SumoProvider, DeterministicProvider, findBinary, SUMO_SCENARIOS };
