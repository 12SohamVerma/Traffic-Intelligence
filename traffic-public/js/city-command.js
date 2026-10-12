/**
 * City Command — main operating screen (Phase 12).
 * Answers, from real backend state only:
 *   1 what is happening · 2 what happens next · 3 what we should do · 4 why · 5 what happens if we do it
 * Event-driven: Socket.IO (combined_frame, city_event, corridor_update, city_observation);
 * polling is only a slow fallback.
 */
(function (global) {
  'use strict';

  var API = global.TMSApi;
  var UI = global.TMSCityUI;
  var esc = UI.esc;
  var EMPTY = UI.EMPTY;
  var LEVELS = ['free', 'light', 'moderate', 'heavy', 'severe', 'unknown'];
  var LEVEL_COLOR = { free: '#00E69A', light: '#22C55E', moderate: '#FFB020', heavy: '#F97316', severe: '#FF4560', unknown: '#6B8299' };

  var S = {
    map: null, layers: {}, state: null, events: [], combined: null, metrics: null, role: null,
    predictions: {}, simResult: null, routeStart: null, routeEnd: null, seenEvents: {}, eventQuery: '',
    timers: {},
  };

  function debounce(key, ms, fn) {
    clearTimeout(S.timers[key]);
    S.timers[key] = setTimeout(fn, ms);
  }

  function levelOf(road) {
    return road.state && !road.state.stale ? road.state.congestionLevel : 'unknown';
  }

  function ago(iso) {
    if (!iso) return '—';
    var s = Math.round((Date.now() - Date.parse(iso)) / 1000);
    return s < 60 ? s + 's ago' : s < 3600 ? Math.round(s / 60) + 'm ago' : Math.round(s / 3600) + 'h ago';
  }

  function canOperate() { return S.role === 'admin' || S.role === 'operator'; }

  // ---------------- map ----------------
  function initMap() {
    S.map = L.map('ccMap', { zoomControl: false, attributionControl: true }).setView([28.6189, 77.209], 14);
    L.control.zoom({ position: 'bottomright' }).addTo(S.map);
    // CARTO basemaps now require an API key (keyless requests return an "API KEY REQUIRED" tile);
    // Esri dark-gray canvas + its label reference layer are keyless.
    L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}', {
      attribution: 'Tiles &copy; Esri &mdash; Esri, HERE, Garmin, &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors', maxNativeZoom: 16, maxZoom: 19,
    }).addTo(S.map);
    L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}', { maxNativeZoom: 16, maxZoom: 19 }).addTo(S.map);
    ['roads', 'cameras', 'events', 'corridors', 'vehicles', 'route', 'sim'].forEach(function (k) { S.layers[k] = L.layerGroup().addTo(S.map); });
    S.map.on('click', onMapClick);
  }

  function drawRoads() {
    var g = S.layers.roads;
    g.clearLayers();
    var simBy = {};
    if (S.simResult && S.simResult.result) S.simResult.result.roads.forEach(function (r) { simBy[r.cameraId] = r; });
    ((S.state && S.state.roads) || []).forEach(function (road) {
      var cam = road.cameraIds[0];
      var lvl = levelOf(road);
      var sim = simBy[cam];
      var color = sim ? (sim.open ? LEVEL_COLOR[sim.vc >= 0.8 ? 'severe' : sim.vc >= 0.6 ? 'heavy' : sim.vc >= 0.4 ? 'moderate' : 'free'] : '#91A4BB') : LEVEL_COLOR[lvl];
      var pts = road.geometry && road.geometry.length >= 2 ? road.geometry.map(function (p) { return [p.lat, p.lng]; }) : null;
      var opts = { color: color, weight: 7, opacity: lvl === 'unknown' && !sim ? 0.4 : 0.9, dashArray: sim ? '2,6' : lvl === 'unknown' ? '6,8' : null };
      var layer = pts ? L.polyline(pts, opts) : L.circleMarker([road.lat, road.lng], Object.assign({ radius: 12, fillOpacity: 0.15 }, opts));
      var label = sim
        ? 'SIMULATION · ' + (sim.open ? 'v/c ' + sim.vc : 'closed')
        : lvl === 'unknown' ? EMPTY : lvl.toUpperCase() + ' · ' + Math.round(road.state.congestionScore * 100) + '% · ' + road.state.vehicleCount + ' vehicles';
      layer.bindTooltip(esc(road.displayName) + '<br>' + esc(label), { sticky: true });
      layer.on('click', function () { global.TMSWhy.open('road', cam); });
      g.addLayer(layer);
    });
    S.layers.cameras.clearLayers();
    ((S.state && S.state.cameras) || []).forEach(function (c) {
      var ok = c.feed.status === 'reporting';
      S.layers.cameras.addLayer(L.circleMarker([c.lat, c.lng], { radius: 4, color: ok ? '#00D9FF' : '#6B8299', weight: 2, fillOpacity: 1 })
        .bindTooltip(esc(c.name) + ' · ' + esc(c.feed.provenance.toUpperCase()) + ' · ' + esc(c.feed.status) + (c.place && c.place.label ? '<br>' + esc(c.place.label) : '')));
    });
  }

  function drawEvents() {
    var g = S.layers.events;
    g.clearLayers();
    S.events.filter(function (e) { return e.status !== 'resolved'; }).forEach(function (e) {
      var p = e.priority ? e.priority.label : 'LOW';
      var color = p === 'CRITICAL' || p === 'HIGH' ? '#FF4560' : p === 'MEDIUM' ? '#FFB020' : '#91A4BB';
      var m = L.circleMarker([e.latitude, e.longitude], { radius: 7 + Math.min(6, (e.sources || []).length * 2), color: color, weight: 2, fillColor: color, fillOpacity: 0.3, className: p === 'CRITICAL' ? 'cc-pulse' : '' });
      m.bindTooltip(esc(e.eventId) + ' · ' + esc(e.type) + ' · ' + p);
      m.on('click', function () { global.TMSWhy.open('event', e.eventId); });
      g.addLayer(m);
    });
  }

  function drawCorridorsAndVehicles() {
    S.layers.corridors.clearLayers();
    ((S.state && S.state.corridors) || []).filter(function (k) { return k.route && ['PENDING_APPROVAL', 'APPROVED', 'ACTIVE'].indexOf(k.state) >= 0; }).forEach(function (k) {
      S.layers.corridors.addLayer(L.polyline(k.route.geometry.coordinates.map(function (x) { return [x[1], x[0]]; }), {
        color: k.state === 'ACTIVE' ? '#00E69A' : '#00D9FF', weight: 5, dashArray: k.state === 'ACTIVE' ? null : '8,6',
      }).bindTooltip('Corridor ' + esc(k.vehicleId) + ' · ' + esc(k.state) + ' · RECOMMENDATION').on('click', function () { global.TMSWhy.open('corridor', k.corridorId); }));
    });
    S.layers.vehicles.clearLayers();
    ((S.state && S.state.vehicles) || []).forEach(function (v) {
      var em = ['ambulance', 'police', 'fire', 'fire_truck', 'emergency'].indexOf(v.type) >= 0;
      S.layers.vehicles.addLayer(L.circleMarker([v.lat, v.lng], { radius: em ? 8 : 5, color: em ? '#FF4560' : '#168BFF', weight: 2, fillOpacity: v.stale ? 0.2 : 0.8 })
        .bindTooltip(esc(v.type) + ' ' + esc(v.id) + ' · GPS ' + v.ageSec + 's ago'));
    });
  }

  // ---------------- left: city health ----------------
  function renderHealth() {
    var roads = (S.state && S.state.roads) || [];
    var counts = {};
    LEVELS.forEach(function (l) { counts[l] = 0; });
    roads.forEach(function (r) { counts[levelOf(r)] += 1; });
    document.getElementById('ccTraffic').innerHTML = LEVELS.map(function (l) {
      return '<div class="cc-level" style="border-top-color:' + LEVEL_COLOR[l] + '"><b>' + counts[l] + '</b><span>' + l + '</span></div>';
    }).join('');

    var observed = roads.filter(function (r) { return levelOf(r) !== 'unknown'; });
    var ds = (S.state && S.state.dataState) || {};
    document.getElementById('ccCongestion').innerHTML = observed.length
      ? Math.round(observed.reduce(function (s, r) { return s + r.state.congestionScore; }, 0) / observed.length * 100) + '% <span class="cb-note">mean of ' + observed.length + ' observed road(s)</span> ' + UI.badge(ds.live ? 'live' : 'replay')
      : '<span class="cb-note">' + EMPTY + '</span>';

    var inc = S.events.filter(function (e) { return e.status !== 'resolved' && (e.family === 'incident' || e.family === 'hazard'); });
    var byP = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0 };
    inc.forEach(function (e) { byP[e.priority ? e.priority.label : 'LOW'] += 1; });
    document.getElementById('ccIncidents').innerHTML = inc.length
      ? Object.keys(byP).map(function (k) { return '<span class="cc-prio cc-prio--' + k + '">' + k + ' ' + byP[k] + '</span>'; }).join(' ')
      : '<span class="cb-note">No active incidents or hazards</span>';

    var cors = ((S.state && S.state.corridors) || []).filter(function (k) { return ['PENDING_APPROVAL', 'APPROVED', 'ACTIVE'].indexOf(k.state) >= 0; });
    var emv = ((S.state && S.state.emergencyVehicles) || []).filter(function (v) { return !v.stale; });
    document.getElementById('ccEmergencies').innerHTML = (cors.length || emv.length)
      ? cors.length + ' open corridor(s) · ' + emv.length + ' emergency vehicle(s) reporting'
      : '<span class="cb-note">None reported</span>';

    var m = S.metrics && S.metrics.components;
    var cams = (S.state && S.state.cameras) || [];
    var reporting = cams.filter(function (c) { return c.feed.status === 'reporting'; }).length;
    var rows = [['Cameras reporting', reporting + '/' + cams.length + ' ' + (ds.live ? 'LIVE' : reporting ? 'REPLAY' : '')]];
    if (m) {
      [['node', 'Node API'], ['python', 'AI service'], ['yolo', 'YOLO'], ['observer', 'Observer'], ['database', 'Database'],
        ['socketio', 'Socket.IO'], ['aiBridge', 'AI bridge'], ['llm', 'LLM'], ['routing', 'Routing (OSRM)']].forEach(function (k) {
        var c = m[k[0]] || {};
        rows.push([k[1], '<span class="cc-state cc-state--' + (c.state || 'UNKNOWN') + '">' + (c.state || 'UNKNOWN') + '</span>']);
      });
    } else {
      rows.push(['Services', '<span class="cc-state cc-state--UNKNOWN">UNKNOWN</span>']);
    }
    document.getElementById('ccInfra').innerHTML = rows.map(function (r) { return '<span>' + r[0] + '</span><span>' + r[1] + '</span>'; }).join('');
  }

  // ---------------- top strip ----------------
  function renderTop() {
    var ds = (S.state && S.state.dataState) || {};
    document.getElementById('ccData').innerHTML = UI.badge(!ds.observedSegments ? 'none' : ds.live ? 'live' : 'replay') +
      ' <span class="cb-note">' + (ds.observedSegments ? ds.observedSegments + '/' + ds.totalSegments + ' roads' : EMPTY) + '</span>';
    var ma = S.combined && S.combined.multiAgent;
    document.getElementById('ccBrain').textContent = ma ? (ma.coordinationStatus || 'active') + ' · ' + (ma.activeAgentCount || 0) + ' agents · ' + (ma.recommendations || []).length + ' rec.' : 'waiting for coordinator…';
    var w = S.state && S.state.weather;
    var wEl = document.getElementById('ccWeather');
    if (wEl) {
      wEl.innerHTML = w && w.available
        ? esc(w.condition) + ' ' + Math.round(w.temperatureC) + '°C' + (w.precipitationMmH ? ' · ' + w.precipitationMmH + ' mm/h' : '') + (w.impact && w.impact.adverse ? ' <span class="cc-state cc-state--DEGRADED">cap ×' + w.impact.capacityFactor + '</span>' : '')
        : '<span class="cb-note">Weather data unavailable</span>';
      wEl.title = w && w.available ? w.label + (w.impact ? ' — ' + w.impact.method : '') : ((w && w.reason) || 'no provider');
    }
    var o = S.metrics ? S.metrics.overall : 'UNKNOWN';
    document.getElementById('ccHealth').innerHTML = '<span class="cc-state cc-state--' + o + '">' + o + '</span>';
  }

  // ---------------- right: AI brain ----------------
  function topIssue() {
    var active = S.events.filter(function (e) { return e.status !== 'resolved'; });
    if (active.length) return { kind: 'event', e: active[0] };
    var worst = ((S.state && S.state.roads) || []).filter(function (r) { return ['heavy', 'severe'].indexOf(levelOf(r)) >= 0; })
      .sort(function (a, b) { return b.state.congestionScore - a.state.congestionScore; })[0];
    return worst ? { kind: 'road', road: worst } : null;
  }

  function roadForIssue(issue) {
    if (!issue) return null;
    if (issue.kind === 'road') return issue.road.cameraIds[0];
    var ar = issue.e.priority && issue.e.priority.affectedRoads;
    return ar && ar.length ? ar[0].replace('road-', '') : null;
  }

  function renderBrain() {
    var issue = topIssue();
    var ds = (S.state && S.state.dataState) || {};
    document.getElementById('ccBrainProv').innerHTML = UI.badge(!ds.observedSegments ? 'none' : ds.live ? 'live' : 'replay');
    var sit = document.getElementById('ccSituation');
    if (!issue) {
      sit.innerHTML = ds.observedSegments ? 'No significant issue on ' + ds.observedSegments + ' observed road(s).' : EMPTY;
    } else if (issue.kind === 'event') {
      var e = issue.e;
      sit.innerHTML = '<span class="cc-prio cc-prio--' + e.priority.label + '">' + e.priority.label + '</span> <b>' + esc(e.description || e.type) + '</b><br>' +
        '<span class="cb-note">' + esc(e.eventId) + ' · ' + esc(e.lifecycle || '') + ' · ' + esc((e.sources || []).join(' + ')) + ' · ' +
        (e.priority.affectedRoads.length ? e.priority.affectedRoads.length + ' road(s) affected' : 'no monitored road affected') + ' · ' + ago(e.timestamp) + '</span>';
    } else {
      sit.innerHTML = '<b>' + esc(issue.road.displayName) + '</b> is ' + esc(levelOf(issue.road).toUpperCase()) + ' (' + Math.round(issue.road.state.congestionScore * 100) + '%, ' + issue.road.state.vehicleCount + ' vehicles)';
    }

    var cam = roadForIssue(issue);
    var predEl = document.getElementById('ccPrediction');
    if (!cam) {
      predEl.textContent = issue ? 'Not tied to a monitored road — no forecast.' : '—';
    } else {
      API.city.predict(cam, [15, 30]).then(function (res) {
        var p = res.ok && res.data;
        if (!p || !p.horizons) { predEl.textContent = EMPTY; return; }
        predEl.innerHTML = p.horizons.map(function (h) {
          return h.available
            ? '<b>+' + h.horizonMin + ' min:</b> ' + h.predictedLevel + ' · P(heavy+) ' + Math.round(h.probability * 100) + '% · confidence ' + Math.round(h.confidence * 100) + '%'
            : '<b>+' + h.horizonMin + ' min:</b> <span class="cb-note">' + esc(h.reason) + '</span>';
        }).join('<br>') + (p.model ? '<br><span class="cb-note">' + esc(p.model) + ' · ' + UI.badge('predicted') + '</span>' : '');
      });
    }

    var recs = (S.combined && S.combined.multiAgent && S.combined.multiAgent.recommendations) || [];
    var r = recs[0];
    var dec = document.getElementById('ccDecision');
    var why = document.getElementById('ccWhy');
    var simEl = document.getElementById('ccSimulate');
    if (!r) {
      dec.textContent = 'Coordinator has no recommendation.';
      why.textContent = '—';
      simEl.textContent = '—';
    } else {
      dec.innerHTML = '<b>' + esc(r.recommendation) + '</b><br><span class="cb-note">' + esc((r.contributorNames || []).join(', ')) + ' · confidence ' + r.confidencePercent + '% · evidence ' + esc(r.evidenceStrength || 'n/a') + '</span> ' +
        (r.executionMode === 'recommendation' ? UI.badge('recommendation') : '');
      var ev = (r.evidence || []).slice(0, 3);
      why.innerHTML = (ev.length ? ev.map(function (x) { return esc(x.label) + ': <b>' + esc(x.value) + '</b>'; }).join('<br>') : '<span class="cb-note">No supporting evidence attached — confidence was halved.</span>') +
        '<div class="cb-row" style="margin-top:0.3rem"><button type="button" class="cb-btn cb-btn--why" data-why-decision="' + esc('action=' + encodeURIComponent(r.action) + (r.target ? '&target=' + encodeURIComponent(r.target) : '')) + '">WHY?</button></div>';
      simEl.innerHTML = r.simulation && r.simulation.delta
        ? UI.badge('simulation') + ' travel-time index ' + fmtDelta(r.simulation.delta.travelTimeIndex) + ' · delay index ' + fmtDelta(r.simulation.delta.delayIndexPcuSec) + '<br><span class="cb-note">' + esc((r.simulation.notes || [])[0] || '') + '</span>'
        : '<span class="cb-note">No simulation applies to this recommendation.</span>';
    }

    var act = document.getElementById('ccActions');
    var btns = [];
    if (issue && issue.kind === 'event') {
      btns.push('<button type="button" class="cb-btn cb-btn--why" data-why-event="' + esc(issue.e.eventId) + '">WHY?</button>');
      if (canOperate() && issue.e.status !== 'resolved') {
        ['INVESTIGATING', 'MITIGATING', 'RESOLVED'].forEach(function (st) {
          if (issue.e.lifecycle !== st) btns.push('<button type="button" class="cb-btn" data-lifecycle="' + st + '" data-event="' + esc(issue.e.eventId) + '">' + st.charAt(0) + st.slice(1).toLowerCase() + '</button>');
        });
      }
    } else if (issue && issue.kind === 'road') {
      btns.push('<button type="button" class="cb-btn cb-btn--why" data-why-road="' + esc(issue.road.cameraIds[0]) + '">WHY IS THIS ROAD ' + esc(levelOf(issue.road).toUpperCase()) + '?</button>');
    }
    var pending = ((S.state && S.state.corridors) || []).filter(function (k) { return k.state === 'PENDING_APPROVAL'; })[0];
    if (pending && canOperate()) {
      btns.push('<button type="button" class="cb-btn cb-btn--primary" data-corridor-op="approve" data-corridor-id="' + esc(pending.corridorId) + '"' + (pending.safety && pending.safety.approvable ? '' : ' disabled') + '>Approve corridor ' + esc(pending.vehicleId) + '</button>');
      btns.push('<button type="button" class="cb-btn cb-btn--warn" data-corridor-op="reject" data-corridor-id="' + esc(pending.corridorId) + '">Reject</button>');
    }
    act.innerHTML = btns.length ? btns.join('') : '<span class="cb-note">' + (canOperate() ? 'Nothing requires action.' : 'Viewer role — actions require operator.') + '</span>';
  }

  function fmtDelta(v) { return v == null ? '—' : (v > 0 ? '+' : '') + v; }

  // ---------------- bottom: events ----------------
  function renderEvents() {
    var list = S.events;
    document.getElementById('ccEventCount').textContent = list.length + ' event(s)';
    document.getElementById('ccEvents').innerHTML = list.length ? list.slice(0, 60).map(function (e) {
      var isNew = !S.seenEvents[e.eventId];
      S.seenEvents[e.eventId] = true;
      var p = e.priority ? e.priority.label : 'LOW';
      return '<div class="cc-row' + (isNew ? ' cc-row--new' : '') + '"><span class="cc-mono">' + esc(e.eventId) + '</span>' +
        '<span class="cc-prio cc-prio--' + p + '">' + p + '</span>' +
        '<span><b>' + esc(e.description || e.type) + '</b> <span class="cb-note">' + esc((e.memberTypes || [e.type]).join(' + ')) + ' · ' + esc((e.sources || []).join(', ')) + ' · ' + Math.round(e.confidence * 100) + '%</span></span>' +
        '<span class="cb-note">' + esc(e.lifecycle || e.status) + ' · ' + ago(e.timestamp) + '</span>' +
        '<span class="cb-row"><button type="button" class="cb-btn" data-fly="' + e.latitude + ',' + e.longitude + '" aria-label="Fly to event">◎</button>' +
        '<button type="button" class="cb-btn" data-timeline="' + esc(e.eventId) + '">Timeline</button>' +
        '<button type="button" class="cb-btn cb-btn--why" data-why-event="' + esc(e.eventId) + '">WHY?</button></span></div>' +
        '<ul class="cc-timeline" id="tl-' + esc(e.eventId) + '" hidden>' + (e.timeline || []).map(function (t) {
          return '<li><b>' + esc(t.stage) + '</b> · ' + esc(new Date(t.at).toLocaleTimeString()) + ' · ' + esc(t.by) + (t.note ? ' — ' + esc(t.note) : '') + '</li>';
        }).join('') + '</ul>';
    }).join('') : '<div class="tms-empty-state">' + (S.eventQuery ? 'No matching events' : 'No events — ' + EMPTY) + '</div>';
  }

  // ---------------- bottom: prediction / emergency ----------------
  function renderPredictions() {
    var el = document.getElementById('ccPredictions');
    var roads = (S.state && S.state.roads) || [];
    API.city.predict().then(function (res) {
      var by = {};
      ((res.ok && res.data && res.data.predictions) || []).forEach(function (p) { by[p.entityId] = p; });
      el.innerHTML = roads.map(function (r) {
        var p = by['seg-' + r.cameraIds[0]];
        var hs = p && p.horizons ? p.horizons : [];
        return '<div class="cc-card"><b>' + esc(r.displayName) + '</b><br><span class="cb-note">now: ' + esc(levelOf(r)) + '</span><br>' +
          (hs.length ? hs.map(function (h) { return '+' + h.horizonMin + 'm ' + (h.available ? h.predictedLevel + ' (' + Math.round(h.confidence * 100) + '%)' : '—'); }).join(' · ') : EMPTY) +
          (hs.some(function (h) { return !h.available; }) && hs[0] && !hs[0].available ? '<br><span class="cb-note">' + esc(hs[0].reason) + '</span>' : '') + '</div>';
      }).join('') || '<div class="tms-empty-state">' + EMPTY + '</div>';
    });
  }

  function renderCorridors() {
    var list = ((S.state && S.state.corridors) || []).slice(0, 10);
    document.getElementById('ccCorridors').innerHTML = list.length ? list.map(function (k) {
      var s = k.summary || {};
      var ops = [];
      if (canOperate()) {
        if (k.state === 'PENDING_APPROVAL') ops.push(['approve', 'Approve'], ['reject', 'Reject']);
        if (k.state === 'APPROVED') ops.push(['activate', 'Publish plan']);
        if (k.state === 'APPROVED' || k.state === 'ACTIVE') ops.push(['complete', 'Complete']);
      }
      return '<div class="cc-row"><span class="cc-mono">' + esc(k.vehicleId) + '</span><span class="cb-state cb-state--' + esc(k.state) + '">' + esc(k.state) + '</span>' +
        '<span>→ <b>' + esc(s.destination || (k.destination && k.destination.name) || '…') + '</b> <span class="cb-note">' +
        (s.distanceKm != null ? s.distanceKm + ' km · ' : '') + (s.etaSec != null ? 'ETA ' + Math.round(s.etaSec) + ' s · ' : '') + (s.intersections != null ? s.intersections + ' intersections · ' : '') +
        (s.confidence != null ? 'confidence ' + Math.round(s.confidence * 100) + '%' : esc(s.confidenceReason || '')) +
        (k.eta && k.eta.predictedEtaSec != null ? ' · predicted ' + k.eta.predictedEtaSec + ' s' : '') +
        (k.eta && k.eta.actualEtaSec != null ? ' · actual ' + k.eta.actualEtaSec + ' s' + (k.eta.timeSavedSec != null ? ' (saved ' + k.eta.timeSavedSec + ' s vs model)' : ' (implausible track)') : '') +
        ((k.signalPlans || []).length ? ' · signals: ' + k.signalPlans.map(function (p) { return p.status; }).join('/') : '') + '</span></span>' +
        '<span>' + UI.badge('recommendation') + '</span><span class="cb-row">' +
        ops.map(function (o) { return '<button type="button" class="cb-btn" data-corridor-op="' + o[0] + '" data-corridor-id="' + esc(k.corridorId) + '">' + o[1] + '</button>'; }).join('') +
        '<button type="button" class="cb-btn cb-btn--why" data-why-corridor="' + esc(k.corridorId) + '">WHY?</button></span></div>';
    }).join('') : '<div class="tms-empty-state">No corridors. Create one from the Digital Twin → Emergency.</div>';
  }

  // ---------------- routing / simulation ----------------
  function onMapClick(e) {
    var tab = document.querySelector('.cc-tabs [aria-selected="true"]').dataset.tab;
    if (tab !== 'routing') return;
    if (!S.routeStart || S.routeEnd) { S.routeStart = e.latlng; S.routeEnd = null; S.layers.route.clearLayers(); S.layers.route.addLayer(L.circleMarker(e.latlng, { radius: 6, color: '#00D9FF' })); return; }
    S.routeEnd = e.latlng;
    S.layers.route.addLayer(L.circleMarker(e.latlng, { radius: 6, color: '#00E69A' }));
    planRoute();
  }

  function planRoute() {
    var out = document.getElementById('ccRouteOut');
    out.innerHTML = '<div class="tms-empty-state">Routing…</div>';
    API.city.route(S.routeStart, S.routeEnd, document.getElementById('ccStrategy').value).then(function (res) {
      if (!res.ok) { out.innerHTML = '<div class="cb-note cb-note--warn">' + esc((res.data && res.data.error) || 'Routing failed') + '</div>'; return; }
      var plan = res.data;
      plan.candidates.forEach(function (c) {
        S.layers.route.addLayer(L.polyline(c.geometry.coordinates.map(function (x) { return [x[1], x[0]]; }), {
          color: c.label === plan.selected.label ? '#00E69A' : '#6B8299', weight: c.label === plan.selected.label ? 6 : 4, opacity: 0.9, dashArray: c.label === plan.selected.label ? null : '6,6',
        }).bindTooltip('Route ' + c.label + ': ' + c.predictedDurationMin + ' min'));
      });
      out.innerHTML = plan.candidates.map(function (c) {
        return '<div class="cc-row"><span class="cc-mono">Route ' + c.label + (c.label === plan.selected.label ? ' ✓' : '') + '</span><span>' + c.distanceKm + ' km</span>' +
          '<span>' + c.predictedDurationMin + ' min predicted (+' + c.predictedDelayMin + ' traffic) · ' + c.observedRoads + ' observed road(s) · risk ' + c.safetyRisk + '</span><span class="cb-note">' + esc(c.source) + '</span><span></span></div>';
      }).join('') + '<div class="cb-note" style="margin-top:0.3rem">' + plan.reasoning.map(esc).join(' ') + '</div>' +
        '<button type="button" class="cb-btn cb-btn--why" id="ccRouteWhy" style="margin-top:0.3rem">WHY THIS ROUTE?</button>';
      document.getElementById('ccRouteWhy').addEventListener('click', function () { global.TMSWhy.show(global.TMSWhy.fromRoutePlan(plan)); });
    });
  }

  function fillSimRoads() {
    var sel = document.getElementById('ccSimRoad');
    var roads = ((S.state && S.state.roads) || []).filter(function (r) { return levelOf(r) !== 'unknown'; });
    var cur = sel.value;
    sel.innerHTML = roads.length ? roads.map(function (r) { return '<option value="' + esc(r.cameraIds[0]) + '">' + esc(r.displayName) + '</option>'; }).join('') : '<option value="">' + EMPTY + '</option>';
    if (cur) sel.value = cur;
  }

  function runSim() {
    var type = document.getElementById('ccSimType').value;
    var cam = document.getElementById('ccSimRoad').value;
    var params = type === 'surge' ? { percent: 25 } : type === 'signal_strategy' ? { cameraId: cam, greenRatio: 0.55 } : type === 'incident' ? { cameraId: cam, lanesBlocked: 1 } : { cameraId: cam };
    var out = document.getElementById('ccSimOut');
    out.innerHTML = '<div class="tms-empty-state">Simulating…</div>';
    API.city.simulate({ type: type, params: params }).then(function (res) {
      if (!res.ok) { out.innerHTML = '<div class="cb-note cb-note--warn">' + esc((res.data && res.data.error) || 'Simulation failed') + '</div>'; return; }
      S.simResult = res.data;
      var b = res.data.baseline.summary;
      var r = res.data.result.summary;
      var row = function (label, k) {
        var d = r[k] == null || b[k] == null ? null : Math.round((r[k] - b[k]) * 1000) / 1000;
        return '<tr><td>' + label + '</td><td>' + (b[k] == null ? '—' : b[k]) + '</td><td class="' + (d > 0 ? 'up' : d < 0 ? 'down' : '') + '">' + (r[k] == null ? '—' : r[k]) + '</td></tr>';
      };
      out.innerHTML = '<table class="cb-compare"><tr><th>SIMULATION</th><th>Baseline</th><th>Scenario</th></tr>' + row('Mean v/c', 'meanVC') + row('Roads over capacity', 'roadsOverCapacity') +
        row('Travel-time index', 'travelTimeIndex') + row('Delay index (PCU·s)', 'delayIndexPcuSec') + '</table>' +
        (res.data.notes || []).map(function (n) { return '<div class="cb-note">' + esc(n) + '</div>'; }).join('') +
        '<button type="button" class="cb-btn" id="ccSimClear" style="margin-top:0.3rem">Clear simulation overlay</button>';
      document.getElementById('ccSimClear').addEventListener('click', function () { S.simResult = null; drawRoads(); out.innerHTML = ''; });
      drawRoads();
    });
  }

  // ---------------- search ----------------
  function bindSearch() {
    var input = document.getElementById('ccSearch');
    var box = document.getElementById('ccSearchResults');
    document.addEventListener('keydown', function (e) {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); input.focus(); input.select(); }
      if (e.key === 'Escape') box.hidden = true;
    });
    input.addEventListener('input', function () {
      var q = input.value.trim();
      if (q.length < 2) { box.hidden = true; return; }
      debounce('search', 250, function () {
        var c = S.map.getCenter();
        API.city.search(q, c.lat, c.lng).then(function (res) {
          var items = (res.ok && res.data && res.data.results) || [];
          box.innerHTML = items.length ? items.map(function (it, i) {
            return '<button type="button" class="cc-result" role="option" data-idx="' + i + '"><span>' + esc(it.label) + (it.sublabel ? ' <span class="cb-note">' + esc(it.sublabel) + '</span>' : '') + '</span><small>' + esc(it.type) + '</small></button>';
          }).join('') : '<div class="cb-note" style="padding:0.5rem">' + esc((res.data && res.data.message) || 'No matching entity') + '</div>';
          box.hidden = false;
          box.querySelectorAll('[data-idx]').forEach(function (b) {
            b.addEventListener('click', function () { openResult(items[Number(b.dataset.idx)]); box.hidden = true; });
          });
        });
      });
    });
  }

  function openResult(it) {
    if (!it) return;
    if (it.type === 'message') return;
    if (it.type === 'action') {
      if (it.id === 'simulation') selectTab('simulation');
      else if (it.id === 'prediction') selectTab('prediction');
      return;
    }
    if (it.lat != null) S.map.flyTo([it.lat, it.lng], 17, { duration: 1.1 });
    if (it.type === 'road') global.TMSWhy.open('road', it.id.replace('road-', ''));
    if (it.type === 'event') global.TMSWhy.open('event', it.id);
    if (it.type === 'corridor') { global.TMSWhy.open('corridor', it.id); selectTab('emergency'); }
    if (it.type === 'camera' && it.lat == null) global.location.href = it.url;
  }

  // ---------------- tabs / collapse / actions ----------------
  function selectTab(name) {
    document.querySelectorAll('.cc-tabs [role="tab"]').forEach(function (b) { b.setAttribute('aria-selected', String(b.dataset.tab === name)); });
    document.querySelectorAll('.cc-tabpanel').forEach(function (p) { p.hidden = p.dataset.panel !== name; });
    document.getElementById('ccBottom').classList.remove('is-collapsed');
    if (name === 'prediction') renderPredictions();
    if (name === 'emergency') renderCorridors();
    if (name === 'simulation') fillSimRoads();
  }

  function bindUi() {
    document.querySelectorAll('.cc-tabs [role="tab"]').forEach(function (b) { b.addEventListener('click', function () { selectTab(b.dataset.tab); }); });
    document.querySelectorAll('[data-collapse]').forEach(function (b) {
      b.addEventListener('click', function () {
        var el = document.getElementById(b.dataset.collapse);
        var c = el.classList.toggle('is-collapsed');
        b.setAttribute('aria-expanded', String(!c));
      });
    });
    document.getElementById('ccEventSearch').addEventListener('input', function (e) {
      S.eventQuery = e.target.value.trim();
      debounce('events', 300, loadEvents);
    });
    document.getElementById('ccRouteReset').addEventListener('click', function () { S.routeStart = S.routeEnd = null; S.layers.route.clearLayers(); document.getElementById('ccRouteOut').innerHTML = ''; });
    document.getElementById('ccSimRun').addEventListener('click', runSim);
    document.addEventListener('click', function (e) {
      var t = e.target.closest ? e.target.closest('[data-fly],[data-timeline],[data-lifecycle],[data-corridor-op]') : null;
      if (!t) return;
      if (t.dataset.fly) { var p = t.dataset.fly.split(','); S.map.flyTo([Number(p[0]), Number(p[1])], 17, { duration: 1.1 }); }
      if (t.dataset.timeline) { var tl = document.getElementById('tl-' + t.dataset.timeline); if (tl) tl.hidden = !tl.hidden; }
      if (t.dataset.lifecycle) {
        var note = t.dataset.lifecycle === 'RESOLVED' ? global.prompt('Resolution note (optional):') : null;
        API.city.lifecycle(t.dataset.event, t.dataset.lifecycle, note || undefined).then(function (res) {
          if (!res.ok) global.alert((res.data && (res.data.error || res.data.message)) || 'Not permitted');
          loadEvents();
        });
      }
      if (t.dataset.corridorOp) {
        var body;
        if (t.dataset.corridorOp === 'reject') { var why = global.prompt('Reason for rejecting:'); if (why === null) return; body = { reason: why }; }
        API.city.corridorAction(t.dataset.corridorId, t.dataset.corridorOp, body).then(function (res) {
          if (!res.ok) global.alert((res.data && (res.data.error || res.data.message)) || 'Not permitted');
          loadState();
        });
      }
    });
    setInterval(function () { document.getElementById('ccClock').textContent = new Date().toISOString().slice(11, 19); }, 1000);
  }

  // ---------------- data loading ----------------
  function loadState() {
    return API.city.state().then(function (res) {
      if (!res.ok || !res.data) return;
      S.state = res.data;
      drawRoads();
      drawCorridorsAndVehicles();
      renderHealth();
      renderTop();
      renderBrain();
      if (!document.querySelector('[data-panel="emergency"]').hidden) renderCorridors();
      if (!document.querySelector('[data-panel="simulation"]').hidden) fillSimRoads();
    });
  }

  function loadEvents() {
    var p = S.eventQuery ? global.fetch('/api/city/events?q=' + encodeURIComponent(S.eventQuery), { credentials: 'include' }).then(function (r) { return r.json().then(function (d) { return { ok: r.ok, data: d }; }); })
      : API.city.events({});
    return p.then(function (res) {
      S.events = (res.ok && res.data && res.data.events) || [];
      drawEvents();
      renderEvents();
      renderHealth();
      renderBrain();
    });
  }

  function loadMetrics() {
    return API.city.metrics().then(function (res) {
      S.metrics = res.ok ? res.data : null;
      renderTop();
      renderHealth();
    });
  }

  function fitToCity() {
    var cams = (S.state && S.state.cameras) || [];
    if (cams.length) S.map.fitBounds(L.latLngBounds(cams.map(function (c) { return [c.lat, c.lng]; })).pad(0.35));
  }

  function bindSocket() {
    if (!global.io) return;
    var socket = global.io({ transports: ['websocket', 'polling'] });
    socket.on('combined_frame', function (frame) {
      S.combined = frame;
      debounce('brain', 500, function () { renderTop(); renderBrain(); });
    });
    socket.on('city_event', function () { debounce('events', 800, loadEvents); });
    socket.on('corridor_update', function () { debounce('state', 500, loadState); });
    socket.on('city_observation', function () { debounce('state', 2000, loadState); });
  }

  function init() {
    initMap();
    bindUi();
    bindSearch();
    API.me().then(function (res) { S.role = res.ok && res.data ? res.data.role : null; renderBrain(); });
    loadState().then(fitToCity);
    loadEvents();
    loadMetrics();
    bindSocket();
    // slow fallbacks in case the socket drops
    setInterval(loadState, 30000);
    setInterval(loadEvents, 30000);
    setInterval(loadMetrics, 30000);
  }

  global.TMSCityCommand = { init: init, state: S };
})(typeof window !== 'undefined' ? window : globalThis);
