/**
 * Digital Twin × City Brain (Phase 11).
 * Extends TMSDigitalTwin.DigitalTwin without replacing it:
 *   - modes LIVE / PREDICTED / SIMULATION (no fake LIVE overlays)
 *   - real road geometry, correlated events, corridors, GPS vehicles, OSM hospitals
 *   - WHY on roads, events, corridors and AI decisions
 *   - Emergency Mobility dock and What-If simulation dock
 */
(function (global) {
  'use strict';

  var TW = global.TMSDigitalTwin && global.TMSDigitalTwin.DigitalTwin;
  if (!TW) return;
  var P = TW.prototype;
  var UI = global.TMSCityUI;
  var esc = UI.esc;
  var EMPTY = UI.EMPTY;
  var LOOP = ['OBSERVE', 'FUSE', 'UNDERSTAND', 'PREDICT', 'EXPLAIN', 'SIMULATE', 'OPTIMIZE', 'DECIDE', 'RESPOND', 'LEARN'];
  var CORRIDOR_STEPS = ['DETECTED', 'ROUTING', 'PREPARING', 'SIMULATION', 'PENDING_APPROVAL', 'APPROVED', 'ACTIVE', 'COMPLETED'];

  function levelColor(v) {
    if (v == null) return '#64748B';
    return v >= 0.8 ? '#EF4444' : v >= 0.55 ? '#F97316' : v >= 0.3 ? '#F59E0B' : '#10B981';
  }

  function api() { return global.TMSApi.city; }

  function decisionQuery(r) {
    return 'action=' + encodeURIComponent(r.action) + (r.target ? '&target=' + encodeURIComponent(r.target) : '');
  }

  // ---------- init / polling ----------
  var baseInit = P.init;
  P.init = function () {
    var self = this;
    this.mode = 'LIVE';
    this.horizon = 15;
    this.city = null;
    this.predictions = {};
    this.simResult = null;
    this.pickTarget = null;
    this.emOrigin = null;
    ['events', 'corridors', 'vehicles', 'hospitals', 'satellite', 'transit'].forEach(function (id) {
      if (self.layerEnabled[id] === undefined) self.layerEnabled[id] = ['hospitals', 'satellite', 'transit'].indexOf(id) < 0;
    });
    return baseInit.call(this).then(function () {
      ['events', 'corridors', 'vehicles', 'hospitals', 'satellite', 'transit'].forEach(function (id) {
        if (!self.layerGroups[id]) self.layerGroups[id] = L.layerGroup();
      });
      self._buildBrainBar();
      self._buildDocks();
      self.map.on('click', function (e) { self._onMapPick(e.latlng); });
      document.addEventListener('tms:city-voice', function (e) { self._onCityVoice(e.detail || {}); });
      return self._refreshCity().then(function () { self._applyDeepLink(); });
    });
  };

  P._applyDeepLink = function () {
    var params = new URLSearchParams(global.location.search);
    var mode = params.get('mode');
    if (mode && ['LIVE', 'PREDICTED', 'SIMULATION'].indexOf(mode) >= 0) this.setMode(mode);
    var focus = params.get('focus');
    if (!focus || !this.city) return;
    var sep = focus.indexOf(':');
    this.focusEntity(focus.slice(0, sep), focus.slice(sep + 1));
  };

  P.focusEntity = function (type, id) {
    var c = this.city || {};
    var hit = null;
    if (type === 'camera' || type === 'road') {
      hit = (c.cameras || []).filter(function (x) { return x.id === id; })[0];
      if (hit) { this.map.flyTo([hit.lat, hit.lng], 17, { duration: 1.2 }); this.selectCamera(hit); }
      if (type === 'road') global.TMSWhy.open('road', id);
    } else if (type === 'event') {
      hit = (c.events || []).filter(function (e) { return e.eventId === id; })[0];
      if (hit) this.map.flyTo([hit.latitude, hit.longitude], 17, { duration: 1.2 });
      global.TMSWhy.open('event', id);
    } else if (type === 'hospital') {
      hit = (c.hospitals || []).filter(function (h) { return h.id === id; })[0];
      if (hit) { this.setLayer('hospitals', true); this.map.flyTo([hit.lat, hit.lng], 17, { duration: 1.2 }); }
    } else if (type === 'vehicle') {
      hit = (c.vehicles || []).filter(function (v) { return v.id === id; })[0];
      if (hit) this.map.flyTo([hit.lat, hit.lng], 17, { duration: 1.2 });
    } else if (type === 'corridor') {
      var k = (c.corridors || []).filter(function (x) { return x.corridorId === id; })[0];
      if (k && k.route && k.route.geometry) {
        this.map.fitBounds(L.polyline(k.route.geometry.coordinates.map(function (x) { return [x[1], x[0]]; })).getBounds(), { padding: [40, 40] });
        document.getElementById('cbDockEmergency').classList.add('is-open');
      }
      global.TMSWhy.open('corridor', id);
    }
  };

  var basePoll = P._poll;
  P._poll = function () {
    var self = this;
    return basePoll.call(this).then(function () { return self._refreshCity(); });
  };

  P._refreshCity = function () {
    var self = this;
    return api().state().then(function (res) {
      if (!res.ok || !res.data) return;
      self.city = res.data;
      (self.city.cameras || []).forEach(function (c) {
        self.cameraHealth[c.id] = c.feed.status === 'reporting' ? 'online' : c.feed.status === 'stale' ? 'stale' : 'offline';
      });
      self._renderBrainBar();
      self._renderEmergencyDock();
      if (self.playbackTs == null) {
        ['events', 'corridors', 'vehicles', 'hospitals', 'satellite', 'transit', 'cctv', 'congestion'].forEach(function (id) {
          if (self.layerEnabled[id]) self._renderLayer(id);
        });
      }
      self._renderHealthPanel();
      if (self.mode === 'PREDICTED') return self._loadPredictions();
    }).catch(function () {});
  };

  // camera health now comes from the city model (feed status), not dataset probes
  P._probeHealth = function () {
    var self = this;
    this.health = { api: null, flask: null, yolo: null };
    return global.TMSApi.monitoring.health().then(function (res) {
      var s = res.ok && res.data && res.data.services;
      self.health.api = !!res.ok;
      self.health.flask = s ? s.flask.status === 'ok' : false;
      self.health.yolo = s ? s.yolo.status === 'ok' : false;
    }).catch(function () { self.health.api = false; });
  };

  // ---------- brain bar ----------
  P._buildBrainBar = function () {
    var self = this;
    var host = document.getElementById('twinMap').parentNode;
    var bar = document.createElement('div');
    bar.className = 'cb-brainbar cb-hud';
    bar.innerHTML =
      '<div class="cb-mode" role="group" aria-label="Twin mode">' +
      ['LIVE', 'PREDICTED', 'SIMULATION'].map(function (m) {
        return '<button type="button" data-mode="' + m + '" aria-pressed="' + (m === 'LIVE') + '">' + m + '</button>';
      }).join('') + '</div>' +
      '<label class="cb-horizon" id="cbHorizon">Horizon <select id="cbHorizonSel">' +
      [5, 15, 30, 60].map(function (h) { return '<option value="' + h + '"' + (h === 15 ? ' selected' : '') + '>+' + h + ' min</option>'; }).join('') +
      '</select></label>' +
      '<div class="cb-loop" id="cbLoop">' + LOOP.map(function (s) { return '<span data-stage="' + s + '">' + s + '</span>'; }).join('<i>›</i>') + '</div>' +
      '<div class="cb-datastate"><span id="cbDataBadge">' + UI.badge('none') + '</span><span id="cbDataText">' + EMPTY + '</span>' +
      '<button type="button" class="cb-btn" id="cbBtnEmergency">Emergency</button>' +
      '<button type="button" class="cb-btn" id="cbBtnSignals">Signals</button>' +
      '<button type="button" class="cb-btn" id="cbBtnSim">What-if</button></div>';
    host.appendChild(bar);
    bar.querySelectorAll('[data-mode]').forEach(function (b) {
      b.addEventListener('click', function () { self.setMode(b.dataset.mode); });
    });
    document.getElementById('cbHorizonSel').addEventListener('change', function (e) {
      self.horizon = Number(e.target.value);
      self._renderLayer('congestion');
    });
    document.getElementById('cbBtnEmergency').addEventListener('click', function () { self._toggleDock('cbDockEmergency'); });
    document.getElementById('cbBtnSim').addEventListener('click', function () { self.setMode('SIMULATION'); });
    document.getElementById('cbBtnSignals').addEventListener('click', function () { self._toggleDock('cbDockSignals'); if (document.getElementById('cbDockSignals').classList.contains('is-open')) self._loadSignals(); });
  };

  P._renderBrainBar = function () {
    var c = this.city;
    if (!c) return;
    var ds = c.dataState || {};
    var prov = ds.label === 'LIVE' ? 'live' : ds.label === 'REPLAY' ? 'replay' : 'none';
    if (this.mode === 'PREDICTED') prov = 'predicted';
    if (this.mode === 'SIMULATION') prov = 'simulation';
    document.getElementById('cbDataBadge').innerHTML = UI.badge(prov);
    document.getElementById('cbDataText').textContent = ds.observedSegments
      ? ds.observedSegments + '/' + ds.totalSegments + ' roads observed · ' + (c.events || []).length + ' events'
      : EMPTY;
    var active = {
      OBSERVE: ds.observedSegments > 0,
      FUSE: (c.events || []).length > 0,
      UNDERSTAND: ds.observedSegments > 0,
      PREDICT: this.mode === 'PREDICTED',
      EXPLAIN: !!document.querySelector('.cb-why.is-open'),
      SIMULATE: !!this.simResult,
      OPTIMIZE: (c.corridors || []).some(function (k) { return k.route; }),
      DECIDE: !!(this.combined && this.combined.multiAgent && this.combined.multiAgent.recommendations && this.combined.multiAgent.recommendations.length),
      RESPOND: (c.corridors || []).some(function (k) { return k.state === 'ACTIVE' || k.state === 'APPROVED'; }),
      LEARN: !!(this.combined && this.combined.multiAgent && this.combined.multiAgent.outcomes && this.combined.multiAgent.outcomes.length),
    };
    document.querySelectorAll('#cbLoop [data-stage]').forEach(function (el) {
      el.classList.toggle('is-active', !!active[el.dataset.stage]);
    });
  };

  P.setMode = function (mode) {
    this.mode = mode;
    document.querySelectorAll('.cb-mode [data-mode]').forEach(function (b) { b.setAttribute('aria-pressed', String(b.dataset.mode === mode)); });
    document.getElementById('cbHorizon').classList.toggle('is-on', mode === 'PREDICTED');
    var simDock = document.getElementById('cbDockSim');
    if (simDock) simDock.classList.toggle('is-open', mode === 'SIMULATION');
    if (mode === 'SIMULATION') ['cbDockEmergency', 'cbDockSignals'].forEach(function (x) { var o = document.getElementById(x); if (o) o.classList.remove('is-open'); });
    this._renderBrainBar();
    if (mode === 'PREDICTED') this._loadPredictions();
    else this._renderLayer('congestion');
  };

  P._loadPredictions = function () {
    var self = this;
    return api().predict().then(function (res) {
      self.predictions = {};
      ((res.ok && res.data && res.data.predictions) || []).forEach(function (p) {
        self.predictions[p.entityId.replace('seg-', '')] = p;
      });
      self._renderLayer('congestion');
    });
  };

  // ---------- layers ----------
  P._roadLines = function () {
    return ((this.city && this.city.roads) || []);
  };

  P._drawCongestionLayer = function (combined) {
    var self = this;
    var group = this.layerGroups.congestion;
    group.clearLayers();
    var roads = this._roadLines();
    if (!roads.length) return;
    this._ensureLayerOnMap('congestion');
    var simByCam = {};
    if (this.mode === 'SIMULATION' && this.simResult && this.simResult.result && this.simResult.result.roads) {
      this.simResult.result.roads.forEach(function (r) { simByCam[r.cameraId] = r; });
    }
    roads.forEach(function (road) {
      var camId = road.cameraIds[0];
      var value = null;
      var label = EMPTY;
      var dash = null;
      if (self.mode === 'LIVE') {
        if (road.state && !road.state.stale) {
          value = road.state.congestionScore;
          label = Math.round(value * 100) + '% · ' + road.state.congestionLevel + ' · ' + road.state.vehicleCount + ' veh';
        }
      } else if (self.mode === 'PREDICTED') {
        var p = self.predictions[camId];
        var h = p && (p.horizons || []).filter(function (x) { return x.horizonMin === self.horizon; })[0];
        if (h && h.available) {
          value = h.value;
          label = '+' + self.horizon + ' min: ' + Math.round(h.value * 100) + '% (' + h.level + ') · conf ' + Math.round(h.confidence * 100) + '%';
        } else {
          label = 'No forecast: ' + ((h && h.reason) || (p && p.reason) || EMPTY);
        }
        dash = '10,7';
      } else {
        var r = simByCam[camId];
        if (r) {
          value = r.open ? Math.min(1, r.vc) : null;
          label = r.open ? 'Scenario v/c ' + r.vc : 'CLOSED in scenario';
          dash = r.open ? '2,6' : '1,8';
        } else {
          label = 'Run a what-if scenario';
        }
      }
      var latlngs = road.geometry && road.geometry.length >= 2
        ? road.geometry.map(function (p2) { return [p2.lat, p2.lng]; })
        : null;
      var color = levelColor(value);
      var layer = latlngs
        ? L.polyline(latlngs, { color: color, weight: 7, opacity: value == null ? 0.35 : 0.85, dashArray: dash })
        : L.circleMarker([road.lat, road.lng], { radius: 14, color: color, weight: 3, fillOpacity: 0.12, dashArray: dash });
      var prov = self.mode === 'LIVE' ? (road.state && road.state.provenance) : self.mode === 'PREDICTED' ? 'predicted' : 'simulation';
      layer.bindPopup(
        '<div class="cb-pop"><strong>' + esc(road.displayName) + '</strong>' + UI.badge(prov) +
        '<div style="margin-top:0.3rem">' + esc(label) + '</div>' +
        (road.lanes ? '<div class="cb-note">' + road.lanes + ' lanes · ' + esc(road.highway || '') + ' (OSM)</div>' : '') +
        '<div class="cb-row"><button type="button" class="cb-btn cb-btn--why" data-why-road="' + esc(camId) + '">WHY?</button></div></div>'
      );
      group.addLayer(layer);
    });
  };

  P._renderExtraLayer = function (layerId) {
    var self = this;
    var group = this.layerGroups[layerId];
    if (!group || !this.city) return;
    group.clearLayers();
    var c = this.city;
    if (layerId === 'events') {
      (c.events || []).forEach(function (e) {
        var col = e.family === 'incident' ? '#EF4444' : e.family === 'hazard' ? '#F97316' : e.family === 'emergency' ? '#EC4899' : '#F59E0B';
        var m = L.circleMarker([e.latitude, e.longitude], { radius: 7 + Math.min(6, (e.sources || []).length * 2), color: col, weight: 2, fillColor: col, fillOpacity: 0.35 });
        m.bindPopup('<div class="cb-pop"><strong>' + esc(e.type) + ' · ' + esc(e.severity) + '</strong>' + UI.badge(e.provenance) +
          '<div class="cb-note">' + esc((e.memberTypes || []).join(' + ')) + '<br>sources: ' + esc((e.sources || []).join(', ')) +
          ' · confidence ' + Math.round(e.confidence * 100) + '%</div>' +
          '<div class="cb-row"><button type="button" class="cb-btn cb-btn--why" data-why-event="' + esc(e.eventId) + '">WHY?</button></div></div>');
        group.addLayer(m);
      });
    } else if (layerId === 'corridors') {
      (c.corridors || []).filter(function (k) { return k.route && k.route.geometry && ['COMPLETED', 'CANCELLED', 'FAILED'].indexOf(k.state) < 0; }).forEach(function (k) {
        var line = L.polyline(k.route.geometry.coordinates.map(function (x) { return [x[1], x[0]]; }), {
          color: k.state === 'ACTIVE' ? '#10B981' : '#22D3EE', weight: 5, opacity: 0.9, dashArray: k.state === 'ACTIVE' ? null : '6,6',
        });
        line.bindPopup('<div class="cb-pop"><strong>Corridor ' + esc(k.vehicleId) + '</strong><span class="cb-state cb-state--' + esc(k.state) + '">' + esc(k.state) + '</span>' +
          UI.badge('recommendation') + '<div class="cb-note">→ ' + esc(k.destination ? k.destination.name : '') + '</div>' +
          '<div class="cb-row"><button type="button" class="cb-btn cb-btn--why" data-why-corridor="' + esc(k.corridorId) + '">WHY?</button></div></div>');
        group.addLayer(line);
        (k.intersections || []).forEach(function (i) {
          group.addLayer(L.circleMarker([i.lat, i.lng], { radius: 6, color: '#22D3EE', weight: 2, fillOpacity: 0.6 })
            .bindTooltip(esc(i.name) + ' · ETA ' + i.etaSec + ' s · pre-clear ' + (i.plan ? i.plan.holdSec + ' s (recommendation)' : '')));
        });
      });
    } else if (layerId === 'vehicles') {
      (c.vehicles || []).forEach(function (v) {
        var em = ['ambulance', 'police', 'fire', 'fire_truck', 'emergency'].indexOf(v.type) >= 0;
        group.addLayer(L.marker([v.lat, v.lng], {
          icon: L.divIcon({
            className: '',
            html: '<div style="background:' + (em ? '#EF4444' : '#3B82F6') + ';color:#fff;padding:2px 6px;border-radius:4px;font:700 10px/1.3 monospace;opacity:' + (v.stale ? 0.5 : 1) + '">' +
              esc(v.type.toUpperCase()) + ' ' + esc(v.id) + '</div>',
            iconAnchor: [24, 10],
          }),
        }).bindPopup('<div class="cb-pop"><strong>' + esc(v.id) + '</strong>' + UI.badge('gps') +
          '<div class="cb-note">' + (v.speedKmh != null ? v.speedKmh + ' km/h · ' : '') + 'seen ' + v.ageSec + ' s ago' + (v.stale ? ' (stale)' : '') + '</div></div>'));
      });
    } else if (layerId === 'transit') {
      var tr = c.transit || {};
      if (!tr.available) {
        if (this.layerEnabled.transit) this._showLayerError('transit', (tr.message || 'Public transport data unavailable') + (tr.reason ? ' — ' + tr.reason : ''));
      } else if (!this._transitFetchedAt || Date.now() - this._transitFetchedAt > 30000) {
        this._transitFetchedAt = Date.now();
        var center = this.map.getCenter();
        Promise.all([
          fetch('/api/city/transit/stops?lat=' + center.lat + '&lng=' + center.lng + '&radius=2000', { credentials: 'same-origin' }).then(function (r) { return r.json(); }),
          fetch('/api/city/transit/vehicles', { credentials: 'same-origin' }).then(function (r) { return r.json(); }),
        ]).then(function (res) {
          self.transitData = { stops: res[0].stops || [], vehicles: res[1].vehicles || [] };
          if (self.layerEnabled.transit) self._renderExtraLayer('transit');
        }).catch(function () {});
      }
      var td = this.transitData || { stops: [], vehicles: [] };
      td.stops.forEach(function (s) {
        group.addLayer(L.circleMarker([s.lat, s.lng], { radius: 3, color: '#A78BFA', weight: 1, fillOpacity: 0.8 })
          .bindTooltip(esc(s.name || s.id) + (s.routes && s.routes.length ? ' — ' + esc(s.routes.map(function (r) { return r.shortName || r.id; }).slice(0, 6).join(', ')) : '') + ' (GTFS)'));
      });
      td.vehicles.forEach(function (v) {
        group.addLayer(L.circleMarker([v.lat, v.lng], { radius: 5, color: '#8B5CF6', weight: 2, fillColor: '#8B5CF6', fillOpacity: 0.9 })
          .bindTooltip(esc(v.label || v.id) + (v.routeId ? ' · route ' + esc(v.routeId) : '') + (v.timestamp ? ' · ' + esc(new Date(v.timestamp).toLocaleTimeString()) : '') + ' (GTFS-RT)'));
      });
    } else if (layerId === 'satellite') {
      // geo-referenced uploads only (backend refuses to place images without bounds); refetched ≤ every 30 s
      if (!this._satFetchedAt || Date.now() - this._satFetchedAt > 30000) {
        this._satFetchedAt = Date.now();
        fetch('/api/city/satellite/hotspots?limit=5', { credentials: 'same-origin' })
          .then(function (r) { return r.ok ? r.json() : { analyses: [] }; })
          .then(function (d) { self.satAnalyses = d.analyses || []; if (self.layerEnabled.satellite) self._renderExtraLayer('satellite'); })
          .catch(function () {});
      }
      var seenFootprints = {};
      (this.satAnalyses || []).filter(function (a) {
        // newest first: show only the latest analysis per image footprint
        var k = JSON.stringify(a.bounds);
        if (seenFootprints[k]) return false;
        seenFootprints[k] = true;
        return true;
      }).forEach(function (a) {
        var b = a.bounds;
        if (b) group.addLayer(L.rectangle([[b.south, b.west], [b.north, b.east]], { color: '#38BDF8', weight: 1, dashArray: '4,4', fill: false })
          .bindTooltip(esc(a.label)));
        (a.hotspots || []).forEach(function (h) {
          group.addLayer(L.circle([h.lat, h.lng], { radius: h.radiusM, color: '#F59E0B', weight: 2, fillColor: '#F59E0B', fillOpacity: 0.25 })
            .bindPopup('<div class="cb-pop"><strong>Satellite hotspot</strong>' + UI.badge('satellite') +
              '<div class="cb-note">' + h.vehicleCount + ' vehicles · ' + h.densityPerKm2 + ' / km² · detector confidence ' + Math.round(h.confidence * 100) + '%<br>' +
              esc(a.label) + ' · ' + esc(a.model) +
              (h.affectedRoads && h.affectedRoads.length ? '<br>roads: ' + esc(h.affectedRoads.map(function (r) { return r.name; }).join(', ')) : '') + '</div></div>'));
        });
      });
    } else if (layerId === 'hospitals') {
      (c.hospitals || []).forEach(function (h) {
        group.addLayer(L.circleMarker([h.lat, h.lng], { radius: 5, color: '#EC4899', weight: 2, fillOpacity: 0.7 })
          .bindTooltip(esc(h.name) + ' (OSM' + (h.emergency ? ', emergency' : '') + ')'));
      });
    }
    if (group.getLayers().length) this._ensureLayerOnMap(layerId);
  };

  // ---------- camera panel: this camera's own observation ----------
  P._renderCameraPanel = function (cam) {
    var el = document.getElementById('cameraDetailBody');
    if (!el || !cam) return;
    var self = this;
    var c = this.city || {};
    var camState = (c.cameras || []).filter(function (x) { return x.id === cam.id; })[0];
    var road = (c.roads || []).filter(function (r) { return r.cameraIds[0] === cam.id; })[0];
    var lanes = (c.lanes || []).filter(function (j) { return j.junctionId === cam.id; })[0];
    var st = road && road.state;
    var feed = camState ? camState.feed : null;
    el.innerHTML =
      '<h4>' + esc(cam.name || cam.id) + '</h4>' +
      '<div class="tms-detail-row"><span>Feed</span><span>' + UI.badge(feed ? feed.provenance : 'none') + ' ' + esc(feed ? feed.status : 'no-data') + '</span></div>' +
      '<div class="tms-detail-row"><span>Road</span><span>' + esc(road ? road.displayName : EMPTY) + (road && road.lanes ? ' · ' + road.lanes + ' lanes' : '') + '</span></div>' +
      '<div class="tms-detail-row"><span>Coordinates</span><span class="tms-mono">' + Number(cam.lat).toFixed(5) + ', ' + Number(cam.lng).toFixed(5) + '</span></div>' +
      '<div class="tms-detail-row"><span>Detection</span><span>' + (st ? st.vehicleCount + ' vehicles · density ' + st.density : EMPTY) + '</span></div>' +
      '<div class="tms-detail-row"><span>Congestion</span><span>' + (st ? Math.round(st.congestionScore * 100) + '% ' + esc(st.congestionLevel) + ' · conf ' + Math.round(st.confidence * 100) + '%' : EMPTY) + '</span></div>' +
      '<div class="tms-detail-row"><span>Lanes</span><span>' + (lanes && lanes.lanes.length ? lanes.lanes.map(function (l) { return esc(l.laneId) + ' ' + Math.round((l.occupancy || 0) * 100) + '%'; }).join(' · ') + ' <small>(uncalibrated zones)</small>' : EMPTY) + '</span></div>' +
      '<div class="tms-detail-row"><span>Observed</span><span class="tms-mono">' + esc(feed && feed.lastFrameAt ? new Date(feed.lastFrameAt).toLocaleTimeString() : '—') + '</span></div>' +
      '<div class="tms-feed-preview">' + (feed && feed.lastFrameAt
        ? '<img src="/api/city/cameras/' + encodeURIComponent(cam.id) + '/frame.jpg?t=' + encodeURIComponent(feed.lastFrameAt) + '" alt="Last observed frame for ' + esc(cam.name) + '" loading="lazy">'
        : '<div class="tms-empty-state">' + EMPTY + '</div>') + '</div>' +
      '<div class="cb-row" style="margin-top:0.6rem"><button type="button" class="cb-btn cb-btn--why" data-why-road="' + esc(cam.id) + '">WHY IS THIS ROAD ' + esc(st ? String(st.congestionLevel).toUpperCase() : 'UNKNOWN') + '?</button>' +
      '<a class="cb-btn" style="text-decoration:none" href="/index.html">CCTV Dashboard →</a></div>';
    void self;
  };

  // ---------- AI panel: WHY on decisions, emergencies from real reports ----------
  var baseAi = P._renderAiPanel;
  P._renderAiPanel = function (combined) {
    baseAi.call(this, combined);
    if (!combined) return;
    var recs = combined.multiAgent && combined.multiAgent.recommendations;
    if (recs && recs.length) {
      global.TMSData.renderList(document.getElementById('aiDecisions'), recs.slice(0, 6), function (r, i) {
        var pct = r.confidencePercent != null ? r.confidencePercent : Math.round((r.confidence || 0) * 100);
        return '<div class="tms-intel-item"><strong>' + esc(r.recommendation) + '</strong>' +
          '<div class="cb-row" style="margin-top:0.25rem;justify-content:space-between"><span class="tms-mono" style="font-size:0.68rem">' + pct + '% · evidence ' + esc(r.evidenceStrength || 'n/a') +
          (r.executionMode === 'recommendation' ? ' · recommendation' : '') + '</span>' +
          '<button type="button" class="cb-btn cb-btn--why" data-why-decision="' + esc(decisionQuery(r)) + '">WHY?</button></div></div>';
      });
    }
    var cors = (combined.city && combined.city.corridors) || [];
    var veh = combined.priorityVehicles || [];
    var items = cors.map(function (k) { return { k: k }; }).concat(veh.filter(function (v) { return !cors.some(function (k) { return k.vehicleId === v.id; }); }).map(function (v) { return { v: v }; }));
    global.TMSData.renderList(document.getElementById('aiEmergency'), items, function (it) {
      if (it.k) {
        return '<div class="tms-intel-item tms-intel-item--danger">' + esc(it.k.vehicleId) + ' → ' + esc(it.k.destination ? it.k.destination.name : '…') +
          ' <span class="cb-state cb-state--' + esc(it.k.state) + '">' + esc(it.k.state) + '</span> <button type="button" class="cb-btn cb-btn--why" data-why-corridor="' + esc(it.k.corridorId) + '">WHY?</button></div>';
      }
      return '<div class="tms-intel-item tms-intel-item--danger">' + esc(it.v.type) + ' · ' + esc(it.v.id) + ' ' + UI.badge(it.v.provenance) + '</div>';
    });
  };

  // ---------- docks ----------
  P._buildDocks = function () {
    var self = this;
    var host = document.getElementById('twinMap').parentNode;
    var em = document.createElement('section');
    em.className = 'cb-dock cb-hud';
    em.id = 'cbDockEmergency';
    em.innerHTML =
      '<div class="cb-hud__title">Emergency Mobility ' + UI.badge('recommendation') + '</div>' +
      '<div class="cb-note cb-note--warn" style="margin-bottom:0.5rem">No signal-controller integration: corridors are plans for operators. No signal is ever reported as changed.</div>' +
      '<div class="cb-card"><div class="cb-field">Ambulance ID<input id="cbEmId" value="AMB-' + Math.floor(Date.now() / 1000 % 1000) + '"></div>' +
      '<div class="cb-field">Ambulance position<div class="cb-row"><span id="cbEmOrigin" class="cb-note">Not set</span><button type="button" class="cb-btn" id="cbEmPick">Pick on map</button><button type="button" class="cb-btn" id="cbEmGps">Use my GPS</button></div></div>' +
      '<div class="cb-field">Destination<select id="cbEmHospital"><option value="">Fastest of 3 nearest hospitals (OSM)</option></select></div>' +
      '<button type="button" class="cb-btn cb-btn--primary" id="cbEmCreate" disabled>Plan corridor</button><div class="cb-note" id="cbEmMsg"></div></div>' +
      '<div id="cbEmList"></div>';
    host.appendChild(em);

    var sim = document.createElement('section');
    sim.className = 'cb-dock cb-hud';
    sim.id = 'cbDockSim';
    sim.innerHTML =
      '<div class="cb-hud__title">Simulate what-if ' + UI.badge('simulation') + '</div>' +
      '<div class="cb-field">Engine<select id="cbSimEngine"><option value="deterministic">Deterministic (BPR)</option><option value="sumo" disabled>SUMO (checking…)</option></select></div>' +
      '<div class="cb-field">Scenario<select id="cbSimType">' +
      '<option value="close_road">Close road</option><option value="incident">Create incident</option><option value="surge">Traffic surge</option>' +
      '<option value="signal_strategy">Signal strategy</option><option value="diversion">Diversion</option><option value="ambulance">Ambulance emergency</option><option value="weather">Weather (current or what-if)</option></select></div>' +
      '<div id="cbSimParams"></div>' +
      '<button type="button" class="cb-btn cb-btn--primary" id="cbSimRun">Run simulation</button>' +
      '<div id="cbSimOut" style="margin-top:0.6rem"></div>';
    host.appendChild(sim);

    var sig = document.createElement('section');
    sig.className = 'cb-dock cb-hud';
    sig.id = 'cbDockSignals';
    sig.innerHTML =
      '<div class="cb-hud__title">Signal plans ' + UI.badge('recommendation') + '</div>' +
      '<div id="cbSigCtl"></div>' +
      '<div class="cb-field">Intersection<select id="cbSigInt"></select></div>' +
      '<div class="cb-card"><div class="cb-row"><div class="cb-field">Main green (s)<input id="cbSigG1" type="number" value="45" min="7" max="150"></div>' +
      '<div class="cb-field">Cross green (s)<input id="cbSigG2" type="number" value="35" min="7" max="150"></div></div>' +
      '<div class="cb-field">Reason<input id="cbSigReason" placeholder="e.g. queue on main approach"></div>' +
      '<button type="button" class="cb-btn cb-btn--primary" id="cbSigPropose">Recommend plan</button><div class="cb-note" id="cbSigMsg"></div></div>' +
      '<div id="cbSigPlans"></div>';
    host.appendChild(sig);
    document.getElementById('cbSigInt').addEventListener('change', function () { self._loadSignalState(); });
    document.getElementById('cbSigPropose').addEventListener('click', function () { self._proposeSignalPlan(); });

    document.getElementById('cbEmPick').addEventListener('click', function () { self.pickTarget = 'em'; document.getElementById('cbEmOrigin').textContent = 'Click the map…'; });
    document.getElementById('cbEmGps').addEventListener('click', function () {
      if (!navigator.geolocation) return;
      navigator.geolocation.getCurrentPosition(function (pos) { self._setEmOrigin({ lat: pos.coords.latitude, lng: pos.coords.longitude }); });
    });
    document.getElementById('cbEmCreate').addEventListener('click', function () { self._createCorridor(); });
    document.getElementById('cbSimType').addEventListener('change', function () { self._renderSimParams(); });
    document.getElementById('cbSimRun').addEventListener('click', function () { self._runSimulation(); });
    this._renderSimParams();
    api().simulationEngines().then(function (res) {
      var opt = document.querySelector('#cbSimEngine option[value="sumo"]');
      var sumo = res.ok && res.data && (res.data.engines || []).filter(function (e) { return e.name === 'sumo'; })[0];
      if (!opt) return;
      opt.disabled = !(sumo && sumo.available);
      opt.textContent = sumo && sumo.available ? 'SUMO (' + (sumo.version || 'installed') + ')' : 'SUMO — not installed';
      opt.title = sumo && sumo.available ? 'Supports: ' + (sumo.scenarios || []).join(', ') : ((sumo && sumo.reason) || '');
    });

    document.addEventListener('click', function (e) {
      var t = e.target.closest ? e.target.closest('[data-corridor-op],[data-why-road],[data-why-event],[data-why-corridor],[data-why-decision]') : null;
      if (!t) return;
      if (t.dataset.corridorOp) self._corridorOp(t.dataset.corridorId, t.dataset.corridorOp);
      setTimeout(function () { self._renderBrainBar(); }, 50);
    });
  };

  P._toggleDock = function (id) {
    var el = document.getElementById(id);
    if (el) el.classList.toggle('is-open');
    if (el && el.classList.contains('is-open')) {
      ['cbDockEmergency', 'cbDockSim', 'cbDockSignals'].filter(function (x) { return x !== id; }).forEach(function (x) {
        var o = document.getElementById(x); if (o) o.classList.remove('is-open');
      });
    }
  };

  // ---------- signal plans (RECOMMENDED → APPROVED → SIMULATED | EXECUTED) ----------
  P._loadSignals = function () {
    var self = this;
    var el = document.getElementById('cbSigPlans');
    api().signals().then(function (res) {
      if (!res.ok) { el.innerHTML = '<div class="cb-note cb-note--warn">Signals unavailable</div>'; return; }
      var d = res.data;
      self.signalInfo = d;
      var c = d.controller;
      document.getElementById('cbSigCtl').innerHTML = c.integrated
        ? '<span class="cb-badge cb-badge--live">CONTROLLER: ' + esc(c.type) + '</span><div class="cb-note">EXECUTED only after controller confirmation.</div>'
        : UI.badge('simulation') + '<div class="cb-note cb-note--warn">No signal controller integrated — approved plans are simulated, never sent to the field.</div>';
      var sel = document.getElementById('cbSigInt');
      var cur = sel.value;
      sel.innerHTML = d.intersections.map(function (i) { return '<option value="' + esc(i.id) + '">' + esc(i.name) + '</option>'; }).join('');
      if (cur) sel.value = cur;
      self._loadSignalState();
    });
  };

  P._loadSignalState = function () {
    var self = this;
    var id = document.getElementById('cbSigInt').value;
    var list = document.getElementById('cbSigPlans');
    if (!id) { list.innerHTML = '<div class="tms-empty-state">' + EMPTY + '</div>'; return; }
    api().signalState(id).then(function (res) {
      if (!res.ok) { list.innerHTML = '<div class="cb-note cb-note--warn">' + esc((res.data && res.data.error) || 'unavailable') + '</div>'; return; }
      var s = res.data;
      var role = global.TMSAuth && global.TMSAuth.role ? global.TMSAuth.role() : null;
      list.innerHTML = '<div class="cb-note">' + esc(s.activePlanNote) + '</div>' + (s.plans.length ? s.plans.map(function (p) {
        var acts = [];
        if (p.status === 'RECOMMENDED') acts.push('<button type="button" class="cb-btn" data-sig="approve" data-plan="' + esc(p.planId) + '">Approve</button>', '<button type="button" class="cb-btn" data-sig="reject" data-plan="' + esc(p.planId) + '">Reject</button>');
        if (p.status === 'APPROVED') acts.push('<button type="button" class="cb-btn cb-btn--primary" data-sig="apply" data-plan="' + esc(p.planId) + '"' + (role && role !== 'admin' ? ' disabled title="admin only"' : '') + '>' + (self.signalInfo && self.signalInfo.controller.integrated ? 'Send to controller' : 'Simulate apply') + '</button>', '<button type="button" class="cb-btn" data-sig="reject" data-plan="' + esc(p.planId) + '">Reject</button>');
        var sim = p.simulation && p.simulation.available && p.simulation.delta ? '<div class="cb-note">Predicted Δ mean v/c ' + p.simulation.delta.meanVC + ' (green ratio ' + p.simulation.greenRatio + ', SIMULATION)</div>' : '';
        return '<div class="cb-card"><div class="cb-row"><strong class="cc-mono">' + esc(p.planId) + '</strong><span class="cb-state cb-state--' + esc(p.status) + '">' + esc(p.status) + '</span></div>' +
          '<div class="cb-note">cycle ' + p.cycleSec + ' s · ' + p.phases.map(function (ph) { return esc(ph.name) + ' ' + ph.greenSec + ' s'; }).join(' / ') + ' · by ' + esc(p.createdBy) + '</div>' +
          (p.reason ? '<div class="cb-note">' + esc(p.reason) + '</div>' : '') + sim +
          (p.execution && p.execution.note ? '<div class="cb-note">' + esc(p.execution.note) + '</div>' : '') +
          (p.execution && p.execution.error ? '<div class="cb-note cb-note--warn">' + esc(p.execution.error) + '</div>' : '') +
          (acts.length ? '<div class="cb-row">' + acts.join('') + '</div>' : '') + '</div>';
      }).join('') : '<div class="tms-empty-state">No plans for this intersection.</div>');
      list.querySelectorAll('[data-sig]').forEach(function (b) {
        b.addEventListener('click', function () {
          b.disabled = true;
          api().signalPlanAction(b.dataset.plan, b.dataset.sig).then(function (r) {
            if (!r.ok) document.getElementById('cbSigMsg').textContent = (r.data && r.data.error) || 'Action failed';
            self._loadSignalState();
          });
        });
      });
    });
  };

  P._proposeSignalPlan = function () {
    var self = this;
    var v = function (id) { return Number(document.getElementById(id).value); };
    var g1 = v('cbSigG1'); var g2 = v('cbSigG2');
    var body = { cycleSec: g1 + g2 + 10, phases: [{ name: 'Main (observed approach)', greenSec: g1 }, { name: 'Cross', greenSec: g2 }], reason: document.getElementById('cbSigReason').value };
    api().proposeSignalPlan(document.getElementById('cbSigInt').value, body).then(function (r) {
      document.getElementById('cbSigMsg').textContent = r.ok ? 'Plan ' + r.data.plan.planId + ' recommended (cycle ' + body.cycleSec + ' s incl. 2 × 5 s intergreen).' : ((r.data && r.data.error) || 'Rejected');
      self._loadSignalState();
    });
  };

  P._onMapPick = function (latlng) {
    if (this.pickTarget === 'em') this._setEmOrigin({ lat: latlng.lat, lng: latlng.lng });
    else if (this.pickTarget === 'sim') {
      this.simOrigin = { lat: latlng.lat, lng: latlng.lng };
      var o = document.getElementById('cbSimOrigin');
      if (o) o.textContent = latlng.lat.toFixed(5) + ', ' + latlng.lng.toFixed(5);
    }
    this.pickTarget = null;
  };

  P._setEmOrigin = function (p) {
    var self = this;
    this.emOrigin = p;
    document.getElementById('cbEmOrigin').textContent = p.lat.toFixed(5) + ', ' + p.lng.toFixed(5);
    document.getElementById('cbEmCreate').disabled = false;
    api().hospitals(p.lat, p.lng, 5).then(function (res) {
      var sel = document.getElementById('cbEmHospital');
      var list = (res.ok && res.data && res.data.hospitals) || [];
      sel.innerHTML = '<option value="">Fastest of 3 nearest hospitals (OSM)</option>' + list.map(function (h) {
        return '<option value="' + esc(h.id) + '">' + esc(h.name) + ' · ' + (h.straightLineM / 1000).toFixed(1) + ' km</option>';
      }).join('');
      if (!list.length) document.getElementById('cbEmMsg').textContent = 'No hospital data available.';
      void self;
    });
  };

  P._createCorridor = function () {
    var self = this;
    var msg = document.getElementById('cbEmMsg');
    if (!this.emOrigin) return;
    msg.textContent = 'Routing, preparing and simulating…';
    api().createCorridor({
      vehicleId: document.getElementById('cbEmId').value.trim() || undefined,
      lat: this.emOrigin.lat,
      lng: this.emOrigin.lng,
      hospitalId: document.getElementById('cbEmHospital').value || undefined,
      priority: 1,
    }).then(function (res) {
      if (!res.ok) { msg.textContent = (res.data && (res.data.error || res.data.message)) || 'Failed (operator role required)'; return; }
      msg.textContent = 'Corridor ' + res.data.corridorId + ' is ' + res.data.state + (res.data.error ? ': ' + res.data.error : '');
      self._refreshCity();
    });
  };

  P._corridorOp = function (id, op) {
    var self = this;
    var body;
    if (op === 'reject' || op === 'escalate') {
      var note = global.prompt(op === 'reject' ? 'Reason for rejecting this corridor plan:' : 'Escalation note:');
      if (note === null) return;
      body = op === 'reject' ? { reason: note } : { note: note };
    }
    api().corridorAction(id, op, body).then(function (res) {
      if (!res.ok) global.alert((res.data && (res.data.error || res.data.message)) || 'Action failed');
      self._refreshCity();
    });
  };

  P._renderEmergencyDock = function () {
    var el = document.getElementById('cbEmList');
    if (!el || !this.city) return;
    var list = (this.city.corridors || []).slice(0, 6);
    if (!list.length) { el.innerHTML = '<div class="tms-empty-state">No corridors</div>'; return; }
    el.innerHTML = list.map(function (k) {
      var idx = CORRIDOR_STEPS.indexOf(k.state);
      var sim = k.simulation;
      var ops = [];
      if (k.state === 'PENDING_APPROVAL') ops.push(['approve', 'Approve', !k.safety || !k.safety.approvable]);
      if (k.state === 'PENDING_APPROVAL' || k.state === 'APPROVED') ops.push(['reject', 'Reject', false]);
      if (k.state === 'APPROVED') ops.push(['activate', 'Publish plan', false]);
      if (['PENDING_APPROVAL', 'APPROVED', 'ACTIVE'].indexOf(k.state) >= 0) ops.push(['simulate', 'Re-simulate', false]);
      if (k.state === 'APPROVED' || k.state === 'ACTIVE') ops.push(['complete', 'Complete', false]);
      if (['COMPLETED', 'CANCELLED', 'FAILED', 'REJECTED'].indexOf(k.state) < 0) ops.push(['escalate', k.escalated ? 'Escalated' : 'Escalate', !!k.escalated]);
      if (['COMPLETED', 'CANCELLED', 'FAILED', 'REJECTED'].indexOf(k.state) < 0) ops.push(['cancel', 'Cancel', false]);
      var sm = k.summary || {};
      return '<div class="cb-card"><div class="cb-row" style="justify-content:space-between"><b style="font-size:0.78rem">' + esc(k.vehicleId) + ' → ' +
        esc(k.destination ? k.destination.name : '…') + '</b><span class="cb-state cb-state--' + esc(k.state) + '">' + esc(k.state) + '</span></div>' +
        '<div class="cb-steps">' + CORRIDOR_STEPS.map(function (s, i) { return '<span class="' + (i <= idx ? 'is-done' : '') + '" title="' + s + '"></span>'; }).join('') + '</div>' +
        '<dl class="cb-kv">' +
        '<dt>Distance</dt><dd>' + (sm.distanceKm != null ? sm.distanceKm + ' km' : (k.route ? k.route.distanceKm + ' km' : '—')) + '</dd>' +
        '<dt>ETA</dt><dd>' + (sm.etaSec != null ? Math.round(sm.etaSec) + ' s with corridor · ' + Math.round(sm.baselineEtaSec) + ' s without' : '—') + '</dd>' +
        '<dt>Est. delay</dt><dd>' + (sm.estimatedDelaySec != null ? sm.estimatedDelaySec + ' s over free-flow' : '—') + '</dd>' +
        '<dt>Confidence</dt><dd>' + (sm.confidence != null ? Math.round(sm.confidence * 100) + '% · ' : '') + esc(sm.confidenceReason || '—') + '</dd>' +
        (sim ? '<dt>Time saved</dt><dd>' + sim.timeSavedSec + ' s (SIMULATION)</dd>' : '') +
        (k.eta ? '<dt>Planned ETA</dt><dd>' + (k.eta.plannedEtaSec != null ? k.eta.plannedEtaSec + ' s' : '—') + '</dd>' +
          '<dt>Predicted ETA</dt><dd>' + (k.eta.predictedEtaSec != null ? k.eta.predictedEtaSec + ' s · ' + esc(k.eta.predictedBasis) : 'waiting for ambulance GPS') + '</dd>' +
          '<dt>Actual</dt><dd>' + (k.eta.actualEtaSec != null ? k.eta.actualEtaSec + ' s · ' + (k.eta.timeSavedSec != null ? 'saved ' + k.eta.timeSavedSec + ' s vs modelled no-corridor baseline' : esc(k.eta.note || 'time saved not reported')) : (k.state === 'COMPLETED' ? 'not measured (completed without GPS arrival)' : '—')) + '</dd>' : '') +
        '<dt>Signals changed</dt><dd>' + (k.signalsChanged ? 'Yes (controller confirmed every plan)' : (k.signalPlans || []).length
          ? 'No — ' + k.signalPlans.filter(function (p) { return p.status === 'SIMULATED'; }).length + ' SIMULATED, ' + k.signalPlans.filter(function (p) { return p.status === 'FAILED'; }).length + ' FAILED'
          : 'No — RECOMMENDED, operator approval required') + '</dd>' +
        '</dl>' +
        ((k.intersections || []).length ? '<table class="cb-compare" style="margin-top:0.4rem"><tr><th>Intersection</th><th>ETA</th><th>Queue/lane</th><th>Ready</th><th>Risk</th><th>Signal</th></tr>' +
          k.intersections.map(function (i) {
            return '<tr title="' + esc(i.recommendedStrategy || '') + '"><td>' + esc(i.name) + '</td><td>' + i.etaSec + ' s</td><td>' +
              (i.expectedQueuePcuPerLane != null ? i.expectedQueuePcuPerLane + ' PCU' : '—') + '</td><td>' + esc(i.readiness || '—') + '</td><td class="' + (i.risk === 'high' ? 'up' : '') + '">' + esc(i.risk || '—') + '</td><td>' + (i.plan && i.plan.status ? '<span class="cb-state cb-state--' + esc(i.plan.status) + '" title="' + esc(i.plan.signalPlanId || i.plan.error || '') + '">' + esc(i.plan.status) + '</span>' : '—') + '</td></tr>';
          }).join('') + '</table>' : '<div class="cb-note">No monitored intersection on this route.</div>') +
        (k.escalated ? '<div class="cb-note cb-note--warn">Escalated by ' + esc(k.escalated.by) + '</div>' : '') +
        '<div class="cb-row" style="margin-top:0.45rem">' +
        ops.map(function (o) { return '<button type="button" class="cb-btn' + (o[0] === 'approve' ? ' cb-btn--primary' : o[0] === 'cancel' ? ' cb-btn--warn' : '') + '" data-corridor-op="' + o[0] + '" data-corridor-id="' + esc(k.corridorId) + '"' + (o[2] ? ' disabled' : '') + '>' + o[1] + '</button>'; }).join('') +
        '<button type="button" class="cb-btn cb-btn--why" data-why-corridor="' + esc(k.corridorId) + '">WHY?</button></div></div>';
    }).join('');
  };

  P._roadOptions = function () {
    var roads = this._roadLines().filter(function (r) { return r.state && !r.state.stale; });
    if (!roads.length) return '<option value="">' + EMPTY + '</option>';
    return roads.map(function (r) { return '<option value="' + esc(r.cameraIds[0]) + '">' + esc(r.displayName) + '</option>'; }).join('');
  };

  P._renderSimParams = function () {
    var self = this;
    var type = document.getElementById('cbSimType').value;
    var el = document.getElementById('cbSimParams');
    var road = '<div class="cb-field">Road<select id="cbSimRoad">' + this._roadOptions() + '</select></div>';
    var html = '';
    if (type === 'close_road') html = road;
    if (type === 'incident') html = road + '<div class="cb-field">Lanes blocked<select id="cbSimLanes"><option>1</option><option>2</option><option>3</option></select></div>';
    if (type === 'surge') html = '<div class="cb-field">Demand change (%)<input id="cbSimPct" type="number" value="25" step="5"></div>';
    if (type === 'signal_strategy') html = road + '<div class="cb-field">Green ratio (baseline 0.45)<input id="cbSimGreen" type="number" value="0.55" step="0.05" min="0.1" max="0.9"></div>';
    if (type === 'diversion') html = '<div class="cb-field">From<select id="cbSimFrom">' + this._roadOptions() + '</select></div><div class="cb-field">To<select id="cbSimTo">' + this._roadOptions() + '</select></div><div class="cb-field">Share diverted<input id="cbSimShare" type="number" value="0.3" step="0.05" min="0" max="1"></div>';
    if (type === 'weather') html = '<div class="cb-field">Capacity factor (blank = current weather)<input id="cbSimCap" type="number" step="0.05" min="0.5" max="1" placeholder="current"></div><div class="cb-field">Speed factor for SUMO (blank = current weather)<input id="cbSimSpd" type="number" step="0.05" min="0.5" max="1" placeholder="current"></div>';
    if (type === 'ambulance') html = '<div class="cb-field">Ambulance position<div class="cb-row"><span id="cbSimOrigin" class="cb-note">Not set</span><button type="button" class="cb-btn" id="cbSimPick">Pick on map</button></div></div>';
    el.innerHTML = html;
    var pick = document.getElementById('cbSimPick');
    if (pick) pick.addEventListener('click', function () { self.pickTarget = 'sim'; document.getElementById('cbSimOrigin').textContent = 'Click the map…'; });
  };

  P._runSimulation = function () {
    var self = this;
    var type = document.getElementById('cbSimType').value;
    var v = function (id) { var e = document.getElementById(id); return e ? e.value : undefined; };
    var params = {};
    if (type === 'close_road' || type === 'incident' || type === 'signal_strategy') params.cameraId = v('cbSimRoad');
    if (type === 'incident') params.lanesBlocked = Number(v('cbSimLanes'));
    if (type === 'surge') params.percent = Number(v('cbSimPct'));
    if (type === 'signal_strategy') params.greenRatio = Number(v('cbSimGreen'));
    if (type === 'diversion') { params.fromCameraId = v('cbSimFrom'); params.toCameraId = v('cbSimTo'); params.share = Number(v('cbSimShare')); }
    if (type === 'weather') { if (v('cbSimCap')) params.capacityFactor = Number(v('cbSimCap')); if (v('cbSimSpd')) params.speedFactor = Number(v('cbSimSpd')); }
    var engine = v('cbSimEngine') || 'deterministic';
    if (type === 'ambulance') {
      if (!this.simOrigin) { document.getElementById('cbSimOut').innerHTML = '<div class="cb-note cb-note--warn">Pick the ambulance position on the map first.</div>'; return; }
      params.lat = this.simOrigin.lat; params.lng = this.simOrigin.lng;
    }
    var out = document.getElementById('cbSimOut');
    out.innerHTML = '<div class="tms-empty-state">Simulating…</div>';
    api().simulate({ type: type, params: params }, undefined, engine).then(function (res) {
      if (!res.ok) { out.innerHTML = '<div class="cb-note cb-note--warn">' + esc((res.data && res.data.error) || 'Simulation failed') + '</div>'; return; }
      var d = res.data;
      self.simResult = d.kind === 'network' && d.engine !== 'sumo' ? d : null;
      if (d.engine === 'sumo') {
        var sm = d.summary;
        out.innerHTML = '<table class="cb-compare"><tr><th></th><th>Baseline</th><th>Scenario</th></tr>' +
          '<tr><td>Vehicle-hours</td><td>' + sm.baselineVehicleHours + '</td><td class="' + (sm.scenarioVehicleHours > sm.baselineVehicleHours ? 'up' : 'down') + '">' + sm.scenarioVehicleHours + '</td></tr>' +
          '<tr><td>Throughput (veh)</td><td>' + sm.baselineThroughput + '</td><td class="' + (sm.scenarioThroughput < sm.baselineThroughput ? 'up' : 'down') + '">' + sm.scenarioThroughput + '</td></tr></table>' +
          d.roads.map(function (r) { return '<div class="cb-note">' + esc(r.road) + ': ' + 'mean time in system ' + (r.baseline.meanTimeInSystemSec == null ? '—' : r.baseline.meanTimeInSystemSec + ' s') + ' → ' + (r.scenario.meanTimeInSystemSec == null ? '—' : r.scenario.meanTimeInSystemSec + ' s') + (r.scenario.unfinished ? ' · ' + r.scenario.unfinished + ' unfinished' : '') + '</div>'; }).join('') +
          (d.notes || []).map(function (n) { return '<div class="cb-note">' + esc(n) + '</div>'; }).join('') +
          '<div class="cb-note">' + esc(d.engineVersion || 'SUMO') + ' · ' + esc(d.method) + ' · ' + d.wallMs + ' ms</div>';
        return;
      }
      if (d.kind === 'emergency-corridor') {
        var s = d.detail.simulation;
        out.innerHTML = '<table class="cb-compare"><tr><th></th><th>Baseline</th><th>Scenario</th></tr>' +
          '<tr><td>Ambulance ETA</td><td>' + d.baseline.etaSec + ' s</td><td class="' + (d.delta.timeSavedSec > 0 ? 'down' : '') + '">' + d.result.etaSec + ' s</td></tr></table>' +
          '<div class="cb-note">→ ' + esc(d.detail.destination.name) + ' · ' + d.detail.route.distanceKm + ' km · ' + (s.monitoredIntersections || 0) + ' monitored intersection(s)</div>' +
          (s.note ? '<div class="cb-note cb-note--warn">' + esc(s.note) + '</div>' : '') +
          '<div class="cb-note">' + esc(s.method) + '</div>';
      } else {
        var b = d.baseline.summary;
        var r = d.result.summary;
        var row = function (label, k, lowerIsBetter) {
          var dv = r[k] == null || b[k] == null ? null : r[k] - b[k];
          var cls = dv == null || dv === 0 ? '' : (dv > 0) === lowerIsBetter ? 'up' : 'down';
          return '<tr><td>' + label + '</td><td>' + (b[k] == null ? '—' : b[k]) + '</td><td class="' + cls + '">' + (r[k] == null ? '—' : r[k]) + '</td></tr>';
        };
        out.innerHTML = '<table class="cb-compare"><tr><th></th><th>Baseline</th><th>Scenario</th></tr>' +
          row('Mean v/c', 'meanVC', true) + row('Roads over capacity', 'roadsOverCapacity', true) +
          row('Travel-time index', 'travelTimeIndex', true) + row('Delay index (PCU·s)', 'delayIndexPcuSec', true) + '</table>' +
          (d.notes || []).map(function (n) { return '<div class="cb-note">' + esc(n) + '</div>'; }).join('') +
          '<div class="cb-note">Baseline: ' + esc(d.provenance) + ' observations · ' + esc(d.method) + '</div>';
      }
      self._renderLayer('congestion');
      self._renderBrainBar();
    });
  };

  /** Show voice results on the twin (routes, WHY, simulations). Nothing is executed. */
  P._onCityVoice = function (d) {
    var data = d.data || {};
    var act = d.action || {};
    if (act.type === 'fly_to' && act.lat != null) {
      this.map.flyTo([act.lat, act.lng], 17, { duration: 1.2 });
      this.voiceHighlightGroup.clearLayers();
      this.voiceHighlightGroup.addLayer(L.circleMarker([act.lat, act.lng], { radius: 12, color: '#22D3EE', weight: 3, fillOpacity: 0.25, className: 'cb-pulse-marker' }));
      if (act.entity === 'camera') this.focusEntity('camera', act.id);
      return;
    }
    if (act.type === 'show_corridor') { this.focusEntity('corridor', act.id); return; }
    if (data.plan && data.plan.selected && data.plan.selected.geometry) {
      this.navRouteGroup.clearLayers();
      var g = data.plan.selected.geometry.coordinates.map(function (x) { return [x[1], x[0]]; });
      var line = L.polyline(g, { color: '#22D3EE', weight: 6, opacity: 0.9 });
      this.navRouteGroup.addLayer(line);
      this.map.fitBounds(line.getBounds(), { padding: [40, 40] });
      global.TMSWhy.show(global.TMSWhy.fromRoutePlan(data.plan));
    } else if (data.why) {
      global.TMSWhy.show(Object.assign({}, data.why, { explanation: d.response }));
    } else if (data.simulation) {
      this.simResult = data.simulation;
      this.setMode('SIMULATION');
    }
  };

  // keep road lists fresh when data arrives
  var baseRefresh = P._refreshCity;
  P._refreshCity = function () {
    var self = this;
    return baseRefresh.call(this).then(function () {
      var sel = document.getElementById('cbSimRoad');
      if (sel && sel.options.length <= 1 && sel.value === '') self._renderSimParams();
    });
  };
})(typeof window !== 'undefined' ? window : globalThis);
