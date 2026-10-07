/**
 * Traffic Digital Twin — Primary Operational Dashboard (Phase 3)
 * Frontend-only. Layer virtualization. No fabricated data.
 */
(function (global) {
  'use strict';

  var CAMERA_FEED_TYPE = {
    cam1: 'cctv', cam2: 'lane', cam3: 'satellite',
    cam4: 'cctv', cam5: 'lane', cam6: 'satellite',
  };

  /** Future-ready layer registry — extend without page redesign */
  var LAYER_REGISTRY = [
    { id: 'cctv',      label: 'CCTV Cameras',     implemented: true },
    { id: 'congestion', label: 'Congestion Zones', implemented: true },
    { id: 'emergency', label: 'Emergency Events', implemented: true },
    { id: 'routes',    label: 'Routes',           implemented: true },
    { id: 's2',        label: 'S2 Cells',         implemented: true, lazyLib: 's2' },
    { id: 'junction',  label: 'Junction Status',  implemented: true },
    { id: 'events',    label: 'Correlated Events', implemented: true },
    { id: 'corridors', label: 'Emergency Corridors', implemented: true },
    { id: 'vehicles',  label: 'GPS Vehicles',     implemented: true },
    { id: 'hospitals', label: 'Hospitals (OSM)',  implemented: true },
    { id: 'satellite', label: 'Satellite Hotspots', implemented: true },
    { id: 'transit',   label: 'Public Transport (GTFS)', implemented: true },
    { id: 'rtsp',      label: 'RTSP Fleet',       implemented: false, future: true },
    { id: 'signals',   label: 'Smart Signals',    implemented: false, future: true },
    { id: 'iot',       label: 'IoT Sensors',      implemented: false, future: true },
    { id: 'drones',    label: 'Drone Feeds',      implemented: false, future: true },
  ];

  var DEFAULT_LAYERS = {
    cctv: true,
    congestion: true,
    emergency: true,
    routes: false,
    s2: false,
    junction: true,
    events: true,
    corridors: true,
    vehicles: true,
    hospitals: false,
    satellite: false,
    transit: false,
  };

  function TwinHistory(maxMs) {
    this.maxMs = maxMs || 30 * 60 * 1000;
    this.entries = [];
  }

  TwinHistory.prototype.push = function (snapshot) {
    this.entries.push(snapshot);
    var cutoff = Date.now() - this.maxMs;
    while (this.entries.length && this.entries[0].ts < cutoff) {
      this.entries.shift();
    }
  };

  TwinHistory.prototype.getInWindow = function (windowMs) {
    var cutoff = Date.now() - windowMs;
    return this.entries.filter(function (e) { return e.ts >= cutoff; });
  };

  TwinHistory.prototype.getAtTime = function (targetTs, windowMs) {
    var list = this.getInWindow(windowMs);
    if (!list.length) return null;
    var best = list[0];
    var bestDiff = Math.abs(best.ts - targetTs);
    list.forEach(function (e) {
      var d = Math.abs(e.ts - targetTs);
      if (d < bestDiff) { best = e; bestDiff = d; }
    });
    return best;
  };

  function DigitalTwin(options) {
    this.options = options || {};
    this.map = null;
    this.layerGroups = {};
    this.layerEnabled = Object.assign({}, DEFAULT_LAYERS);
    this.renderedLayers = Object.create(null);
    this.cameras = [];
    this.combined = null;
    this.health = {};
    this.cameraHealth = {};
    this.history = new TwinHistory(30 * 60 * 1000);
    this.timelineWindowMs = 5 * 60 * 1000;
    this.playbackTs = null;
    this.playbackTimer = null;
    this.isPlaying = false;
    this.selectedCamera = null;
    this.pollTimer = null;
    this.s2CellsCache = null;
    this.s2MoveTimer = null;
    this.voiceHighlightGroup = null;
    this.navRouteGroup = null;
    this.navUserMarker = null;
  }

  DigitalTwin.prototype.init = function () {
    var self = this;
    return TMSGeo.resolveCenter({ skipGps: true }).then(function (center) {
      return self._initMap(center);
    }).then(function () {
      self._bindLayerToggles();
      self._bindTimeline();
      self._bindMapSpatialEvents();
      self._renderLayerList();
      self._startPolling();
      return TMSSpatial.refresh({ probeHealth: false }).then(function () {
        self._renderNearbyPanel();
        self._renderSpatialStats();
      });
    });
  };

  DigitalTwin.prototype._initMap = function (center) {
    var self = this;
    var mapEl = document.getElementById('twinMap');
    if (!mapEl || !global.L) return Promise.reject(new Error('Leaflet not loaded'));

    var lat = center && center.lat != null ? center.lat : 0;
    var lng = center && center.lng != null ? center.lng : 0;
    var zoom = center && center.source === 'cameras' ? 13 : 2;

    this.map = L.map(mapEl, { zoomControl: true }).setView([lat, lng], zoom);
    // CARTO basemaps now require an API key (keyless requests return an "API KEY REQUIRED" tile);
    // Esri dark-gray canvas + its label reference layer are keyless.
    L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}', {
      attribution: 'Tiles &copy; Esri &mdash; Esri, HERE, Garmin, &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors', maxNativeZoom: 16, maxZoom: 19,
    }).addTo(this.map);
    L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}', { maxNativeZoom: 16, maxZoom: 19 }).addTo(this.map);

    Object.keys(DEFAULT_LAYERS).forEach(function (id) {
      self.layerGroups[id] = L.layerGroup();
    });
    this.voiceHighlightGroup = L.layerGroup().addTo(this.map);
    this.navRouteGroup = L.layerGroup().addTo(this.map);

    return TMSApi.cameras().then(function (res) {
      if (res.ok && res.data && res.data.cameras) {
        self.cameras = res.data.cameras;
        if (self.cameras.length) {
          var cluster = TMSGeo.computeCentroid ? TMSGeo.computeCentroid(self.cameras) :
            (global.TMSGlobe && TMSGlobe.computeClusterCenter(self.cameras));
          if (cluster) self.map.setView([cluster.lat, cluster.lng], 13);
        }
      }
    });
  };

  DigitalTwin.prototype._renderLayerList = function () {
    var self = this;
    var el = document.getElementById('layerToggles');
    if (!el) return;
    el.innerHTML = LAYER_REGISTRY.map(function (layer) {
      if (!layer.implemented) {
        return '<label class="tms-layer-toggle tms-layer-toggle--future" title="Future integration">' +
          '<input type="checkbox" disabled> ' + escapeHtml(layer.label) +
          ' <span class="tms-badge tms-badge--primary" style="font-size:0.6rem;">Soon</span></label>';
      }
      var checked = self.layerEnabled[layer.id] ? ' checked' : '';
      return '<label class="tms-layer-toggle"><input type="checkbox" data-layer="' + layer.id + '"' + checked + '> ' +
        escapeHtml(layer.label) + '</label>';
    }).join('');

    el.querySelectorAll('input[data-layer]').forEach(function (input) {
      input.addEventListener('change', function () {
        self.setLayer(input.dataset.layer, input.checked);
      });
    });
  };

  DigitalTwin.prototype.setLayer = function (layerId, enabled) {
    if (!this.layerEnabled.hasOwnProperty(layerId)) return;
    this.layerEnabled[layerId] = enabled;
    if (enabled) {
      this._renderLayer(layerId);
    } else {
      this._clearLayer(layerId);
    }
  };

  DigitalTwin.prototype._clearLayer = function (layerId) {
    var group = this.layerGroups[layerId];
    if (group && this.map) {
      group.clearLayers();
      if (this.map.hasLayer(group)) this.map.removeLayer(group);
    }
    this.renderedLayers[layerId] = false;
    if (layerId === 's2') this.s2CellsCache = null;
  };

  DigitalTwin.prototype._renderLayer = function (layerId) {
    var self = this;
    var data = this._getDisplayData();
    if (!this.map || !this.layerGroups[layerId]) return;

    if (layerId === 's2') {
      if (!this.layerEnabled.s2) return;
      var bounds = TMSSpatial.boundsFromLeaflet(this.map);
      TMSSpatial.buildVisibleRegionCells(bounds, TMSS2.DEFAULT_LEVEL)
        .then(function (cells) {
          if (!self.layerEnabled.s2) return;
          self.s2CellsCache = cells;
          self._drawS2Layer(cells);
          self._renderSpatialStats(cells);
        })
        .catch(function () {
          self._showLayerError('s2', 'S2 library unavailable');
        });
      return;
    }

    switch (layerId) {
      case 'cctv': this._drawCctvLayer(data.cameras); break;
      case 'congestion': this._drawCongestionLayer(data.combined); break;
      case 'emergency': this._drawEmergencyLayer(data.combined); break;
      case 'routes': this._drawRoutesLayer(data.combined); break;
      case 'junction': this._drawJunctionLayer(data.combined); break;
      default:
        if (typeof this._renderExtraLayer === 'function') this._renderExtraLayer(layerId, data);
    }
  };

  DigitalTwin.prototype._getDisplayData = function () {
    if (this.playbackTs != null) {
      var snap = this.history.getAtTime(this.playbackTs, this.timelineWindowMs);
      if (snap) {
        return { cameras: snap.cameras || this.cameras, combined: snap.combined, health: snap.health };
      }
    }
    return { cameras: this.cameras, combined: this.combined, health: this.health };
  };

  DigitalTwin.prototype._ensureLayerOnMap = function (layerId) {
    var group = this.layerGroups[layerId];
    if (group && this.map && !this.map.hasLayer(group)) {
      group.addTo(this.map);
    }
    this.renderedLayers[layerId] = true;
  };

  DigitalTwin.prototype._drawCctvLayer = function (cameras) {
    var self = this;
    var group = this.layerGroups.cctv;
    group.clearLayers();
    if (!cameras || !cameras.length) return;
    this._ensureLayerOnMap('cctv');

    cameras.forEach(function (cam) {
      var health = self.cameraHealth[cam.id] || 'unknown';
      var color = health === 'online' ? '#2563EB' : health === 'offline' ? '#EF4444' : '#94A3B8';
      var marker = L.circleMarker([cam.lat, cam.lng], {
        radius: 9,
        color: '#fff',
        weight: 2,
        fillColor: color,
        fillOpacity: 0.9,
      });
      marker.bindTooltip(cam.name || cam.id, { direction: 'top' });
      marker.on('click', function () { self.selectCamera(cam); });
      marker.cameraData = cam;
      group.addLayer(marker);
    });
  };

  DigitalTwin.prototype._drawCongestionLayer = function (combined) {
    var group = this.layerGroups.congestion;
    group.clearLayers();
    var segs = combined && combined.congestion;
    if (!segs || !segs.length) return;
    this._ensureLayerOnMap('congestion');

    segs.forEach(function (seg) {
      if (seg.lat1 == null) return;
      var level = Number(seg.level) || 0;
      var color = level >= 0.7 ? '#EF4444' : level >= 0.45 ? '#F59E0B' : '#10B981';
      var line = L.polyline([[seg.lat1, seg.lng1], [seg.lat2, seg.lng2]], {
        color: color,
        weight: 6,
        opacity: 0.55,
      });
      line.bindPopup('<strong>' + escapeHtml(seg.name || seg.id) + '</strong><br>' +
        (level ? Math.round(level * 100) + '% load' : 'No live data available'));
      group.addLayer(line);
    });
  };

  DigitalTwin.prototype._drawEmergencyLayer = function (combined) {
    var group = this.layerGroups.emergency;
    group.clearLayers();
    var vehicles = combined && combined.priorityVehicles;
    if (!vehicles || !vehicles.length) return;
    this._ensureLayerOnMap('emergency');

    vehicles.forEach(function (v) {
      if (v.lat == null) return;
      var m = L.marker([v.lat, v.lng], {
        icon: L.divIcon({
          className: '',
          html: '<div style="background:#EF4444;color:#fff;padding:2px 6px;border-radius:4px;font-size:10px;font-weight:700;white-space:nowrap;">' +
            escapeHtml((v.type || 'EM').toUpperCase()) + '</div>',
          iconAnchor: [20, 10],
        }),
      });
      m.bindPopup(escapeHtml(v.type || 'Emergency') + ' · ' + escapeHtml(v.id || ''));
      group.addLayer(m);
    });
  };

  DigitalTwin.prototype._drawRoutesLayer = function (combined) {
    var group = this.layerGroups.routes;
    group.clearLayers();
    var segs = combined && combined.congestion;
    if (!segs || !segs.length) return;
    var withSug = segs.filter(function (s) { return s.suggestion; });
    if (!withSug.length) return;
    this._ensureLayerOnMap('routes');

    withSug.forEach(function (seg) {
      if (seg.lat1 == null) return;
      var line = L.polyline([[seg.lat1, seg.lng1], [seg.lat2, seg.lng2]], {
        color: '#2563EB',
        weight: 3,
        opacity: 0.7,
        dashArray: '8,6',
      });
      line.bindPopup('Recommendation: ' + escapeHtml(seg.suggestion));
      group.addLayer(line);
    });
  };

  DigitalTwin.prototype._drawJunctionLayer = function (combined) {
    var self = this;
    var group = this.layerGroups.junction;
    group.clearLayers();
    var lanes = combined && combined.lanes;
    if (!lanes || !lanes.length) return;
    this._ensureLayerOnMap('junction');

    lanes.forEach(function (j) {
      var cam = self.cameras.find(function (c) { return c.id === j.junctionId; });
      if (!cam) return;
      var occ = (j.lanes || []).reduce(function (m, l) { return Math.max(m, Number(l.occupancy) || 0); }, 0);
      var color = occ >= 0.65 ? '#EF4444' : occ >= 0.4 ? '#F59E0B' : '#10B981';
      var ring = L.circleMarker([cam.lat, cam.lng], {
        radius: 16,
        color: color,
        weight: 3,
        fillColor: color,
        fillOpacity: 0.15,
      });
      ring.bindPopup('<strong>' + escapeHtml(j.name || j.junctionId) + '</strong><br>Max occupancy: ' +
        (occ ? Math.round(occ * 100) + '%' : 'No live data available'));
      group.addLayer(ring);
    });
  };

  DigitalTwin.prototype._drawS2Layer = function (cells) {
    var group = this.layerGroups.s2;
    group.clearLayers();
    if (!cells || !cells.length) return;
    this._ensureLayerOnMap('s2');

    cells.forEach(function (cell) {
      if (!cell.corners || cell.corners.length < 3) return;
      var color = TMSS2.congestionColor(cell.congestionLevel);
      var poly = L.polygon(cell.corners, {
        color: color,
        weight: 1.5,
        fillColor: color,
        fillOpacity: 0.12,
      });
      poly.bindPopup(
        '<strong>S2 Cell</strong><br><code style="font-size:0.7rem;">' + escapeHtml(cell.cellId) + '</code><br>' +
        'Population: ' + (cell.cellPopulation != null ? cell.cellPopulation : cell.cameraCount) + '<br>' +
        'Cameras: ' + cell.cameraCount + '<br>' +
        (cell.emergencyCount ? 'Emergencies: ' + cell.emergencyCount + '<br>' : '') +
        'Congestion density: ' + (cell.congestionDensity != null ? cell.congestionDensity + '% (' + cell.congestionLabel + ')' :
          (cell.congestionLevel != null ? Math.round(cell.congestionLevel * 100) + '% (' + cell.congestionLabel + ')' : 'No live data available'))
      );
      group.addLayer(poly);
    });
  };

  DigitalTwin.prototype._bindMapSpatialEvents = function () {
    var self = this;
    if (!this.map) return;
    this.map.on('moveend', function () {
      if (self.s2MoveTimer) clearTimeout(self.s2MoveTimer);
      self.s2MoveTimer = setTimeout(function () {
        if (self.layerEnabled.s2) {
          self._clearLayer('s2');
          self._renderLayer('s2');
        }
        self._renderSpatialStats();
      }, 350);
    });
  };

  DigitalTwin.prototype._renderNearbyPanel = function () {
    var self = this;
    var el = document.getElementById('nearbyIntelPanel');
    if (!el || !global.TMSSpatial) return;
    TMSSpatial.acquireGps({ timeout: 6000 }).catch(function () {
      return TMSSpatial.getState().gps;
    }).then(function (gps) {
      if (!gps) {
        el.innerHTML = '<div class="tms-empty-state">Enable GPS for nearby intelligence</div>';
        return;
      }
      var intel = TMSSpatial.getNearbyIntelligence(gps);
      if (!intel) {
        el.innerHTML = '<div class="tms-empty-state">No live data available</div>';
        return;
      }
      var rows = [];
      function row(label, item, type) {
        if (!item) return;
        var displayId = 'twin-nearby-item-' + (item.id || Math.random());
        if (global.TMSApi && TMSApi.getPlaceName) {
          TMSApi.getPlaceName(item.lat, item.lng).then(function (name) {
            var btnEl = document.getElementById(displayId);
            if (btnEl) btnEl.querySelector('.place-name').textContent = name;
          });
        }
        rows.push('<button type="button" class="tms-nearby-row" id="' + displayId + '" data-type="' + type + '" data-lat="' + item.lat + '" data-lng="' + item.lng + '" data-id="' + escapeHtml(item.id || '') + '">' +
          '<span>' + escapeHtml(label) + ' (<span class="place-name">Resolving...</span>)</span><span class="tms-mono">' + formatDist(item.distanceKm) + '</span></button>');
      }
      row('Nearest camera', intel.nearestCamera, 'camera');
      row('Nearest congestion', intel.nearestCongestion, 'congestion');
      row('Nearest emergency', intel.nearestEmergency, 'emergency');
      row('Nearest junction', intel.nearestJunction, 'junction');
      if (!rows.length) {
        el.innerHTML = '<div class="tms-empty-state">No live data available</div>';
        return;
      }
      el.innerHTML = rows.join('');
      el.querySelectorAll('.tms-nearby-row').forEach(function (btn) {
        btn.addEventListener('click', function () {
          self.zoomToEntity({
            type: btn.dataset.type,
            lat: Number(btn.dataset.lat),
            lng: Number(btn.dataset.lng),
            id: btn.dataset.id,
            label: btn.querySelector('span').textContent,
          });
        });
      });
    });
  };

  function formatDist(km) {
    if (km == null) return '—';
    if (km < 1) return Math.round(km * 1000) + ' m';
    return km.toFixed(1) + ' km';
  }

  DigitalTwin.prototype._renderSpatialStats = function (cells) {
    var el = document.getElementById('spatialStatsPanel');
    if (!el || !global.TMSSpatial || !this.map) return;
    var bounds = TMSSpatial.boundsFromLeaflet(this.map);
    var clusters = TMSSpatial.buildClusters(bounds);
    var promise = cells ? Promise.resolve(cells) : TMSSpatial.buildVisibleRegionCells(bounds, TMSS2.DEFAULT_LEVEL);
    promise.then(function (cellList) {
      el.innerHTML =
        '<div class="tms-spatial-stat"><span>Visible cameras</span><strong>' + clusters.cameras.length + '</strong></div>' +
        '<div class="tms-spatial-stat"><span>Congestion clusters</span><strong>' + clusters.congestion.length + '</strong></div>' +
        '<div class="tms-spatial-stat"><span>Emergency clusters</span><strong>' + clusters.emergencies.length + '</strong></div>' +
        '<div class="tms-spatial-stat"><span>S2 cells (visible)</span><strong>' + (cellList ? cellList.length : 0) + '</strong></div>';
      var listEl = document.getElementById('spatialCellList');
      if (listEl && cellList && cellList.length) {
        listEl.innerHTML = cellList.slice(0, 8).map(function (c) {
          return '<div class="tms-spatial-cell"><code>' + escapeHtml(String(c.cellId).slice(0, 16)) + '…</code>' +
            '<span>pop ' + (c.cellPopulation != null ? c.cellPopulation : c.cameraCount) +
            ' · cam ' + c.cameraCount +
            (c.congestionDensity != null ? ' · ' + c.congestionDensity + '%' : '') + '</span></div>';
        }).join('');
      } else if (listEl) {
        listEl.innerHTML = '<div class="tms-empty-state">Toggle S2 layer or pan map</div>';
      }
    }).catch(function () {
      el.innerHTML = '<div class="tms-empty-state">S2 unavailable</div>';
    });
  };

  DigitalTwin.prototype.routeToEntity = function (entity) {
    var self = this;
    if (!entity || entity.lat == null || !global.TMSRouting || !this.navRouteGroup) {
      return Promise.resolve(null);
    }
    return TMSRouting.routeFromGps(this.map, this.navRouteGroup, this.navUserMarker, {
      lat: Number(entity.lat),
      lng: Number(entity.lng),
    }, { color: '#10B981' }).then(function (result) {
      self.navUserMarker = result.userMarker;
      self.highlightEntity(entity);
      var panel = document.getElementById('layerStatus');
      if (panel && result.route) {
        panel.textContent = 'Route: ' + TMSRouting.formatSummary(result.route) + ' → ' + (entity.label || entity.type);
      }
      return result.route;
    }).catch(function (err) {
      var panel = document.getElementById('layerStatus');
      if (panel) panel.textContent = err.message || 'Routing unavailable';
      return null;
    });
  };

  DigitalTwin.prototype.clearNavRoute = function () {
    if (global.TMSRouting && this.navRouteGroup) TMSRouting.clearRoute(this.navRouteGroup);
  };

  DigitalTwin.prototype.zoomToEntity = function (entity, zoom) {
    if (!entity || !this.map || entity.lat == null || entity.lng == null) return;
    zoom = zoom || (entity.type === 'gps' ? 15 : 16);
    this.map.setView([entity.lat, entity.lng], zoom, { animate: true });
    this.highlightEntity(entity);
    if (entity.type === 'camera') {
      var cam = this.cameras.find(function (c) { return c.id === entity.id; });
      if (cam) this.selectCamera(cam);
    }
  };

  DigitalTwin.prototype.highlightEntity = function (entity) {
    if (!this.voiceHighlightGroup || !entity || entity.lat == null) return;
    this.voiceHighlightGroup.clearLayers();
    var colors = { camera: '#2563EB', congestion: '#F59E0B', emergency: '#EF4444', junction: '#10B981', gps: '#8B5CF6' };
    var color = colors[entity.type] || '#2563EB';
    if (entity.type === 'gps') {
      var pulseIcon = L.divIcon({
        className: 'tms-gps-pulse-marker',
        html: '',
        iconSize: [24, 24],
        iconAnchor: [12, 12]
      });
      var m = L.marker([entity.lat, entity.lng], { icon: pulseIcon });
      m.bindTooltip(entity.label || 'Your Location', { permanent: true, direction: 'top', className: 'tms-voice-tooltip' });
      this.voiceHighlightGroup.addLayer(m);
    } else {
      var ring = L.circleMarker([entity.lat, entity.lng], {
        radius: 18,
        color: color,
        weight: 3,
        fillColor: color,
        fillOpacity: 0.15,
      });
      ring.bindTooltip(entity.label || entity.type || 'Selected', { permanent: true, direction: 'top', className: 'tms-voice-tooltip' });
      this.voiceHighlightGroup.addLayer(ring);
    }
  };

  DigitalTwin.prototype.clearVoiceHighlight = function () {
    if (this.voiceHighlightGroup) this.voiceHighlightGroup.clearLayers();
  };

  DigitalTwin.prototype._showLayerError = function (layerId, msg) {
    var el = document.getElementById('layerStatus');
    if (el) el.textContent = msg;
  };

  DigitalTwin.prototype.refreshLayers = function () {
    var self = this;
    Object.keys(this.layerEnabled).forEach(function (id) {
      if (self.layerEnabled[id]) {
        self._clearLayer(id);
        self._renderLayer(id);
      }
    });
  };

  DigitalTwin.prototype.selectCamera = function (cam) {
    this.selectedCamera = cam;
    this._renderCameraPanel(cam);
    var panel = document.getElementById('cameraDetailPanel');
    if (panel) panel.classList.add('open');
  };

  DigitalTwin.prototype._renderCameraPanel = function (cam) {
    var el = document.getElementById('cameraDetailBody');
    if (!el || !cam) return;

    var health = this.cameraHealth[cam.id] || 'unknown';
    var feedType = CAMERA_FEED_TYPE[cam.id] || 'cctv';
    var lane = (this.combined && this.combined.lanes || []).find(function (j) { return j.junctionId === cam.id; });
    var maxOcc = lane && lane.lanes ? Math.max.apply(null, lane.lanes.map(function (l) { return Number(l.occupancy) || 0; }).concat([0])) : null;
    var emergencies = (this.combined && this.combined.priorityVehicles || []).filter(function (v) { return v.cameraId === cam.id; });
    var agent = this.combined && this.combined.agent;
    var yoloSummary = agent && agent.vehicleCount != null
      ? agent.vehicleCount + ' vehicles (network aggregate)'
      : 'No live data available';

    var s2Promise = TMSS2.latLngToCellId(cam.lat, cam.lng, TMSS2.DEFAULT_LEVEL).catch(function () { return null; });
    var placePromise = (global.TMSApi && TMSApi.getPlaceName) ? TMSApi.getPlaceName(cam.lat, cam.lng) : Promise.resolve(null);

    Promise.all([s2Promise, placePromise]).then(function (results) {
      var cellId = results[0];
      var placeName = results[1];

      el.innerHTML =
        '<h4>' + escapeHtml(cam.name || cam.id) + '</h4>' +
        '<div class="tms-detail-row"><span>Status</span><span class="tms-badge ' +
          (health === 'online' ? 'tms-badge--success' : health === 'offline' ? 'tms-badge--live' : '') + '">' +
          (health === 'online' ? 'Online' : health === 'offline' ? 'Offline' : 'Unknown') + '</span></div>' +
        (placeName ? '<div class="tms-detail-row"><span>Location</span><span>' + escapeHtml(placeName) + '</span></div>' : '') +
        '<div class="tms-detail-row"><span>Coordinates</span><span class="tms-mono">' + Number(cam.lat).toFixed(5) + ', ' + Number(cam.lng).toFixed(5) + '</span></div>' +
        '<div class="tms-detail-row"><span>S2 Cell</span><span class="tms-mono">' + (cellId ? escapeHtml(cellId) : 'No live data available') + '</span></div>' +
        '<div class="tms-detail-row"><span>Detection</span><span>' + escapeHtml(yoloSummary) + '</span></div>' +
        '<div class="tms-detail-row"><span>Junction</span><span>' +
          (maxOcc != null ? Math.round(maxOcc * 100) + '% max occupancy' : 'No live data available') + '</span></div>' +
        '<div class="tms-detail-row"><span>Emergency</span><span>' +
          (emergencies.length ? emergencies.length + ' active' : 'None') + '</span></div>' +
        '<div class="tms-feed-preview"><img src="' + TMSApi.detectImageUrl(feedType) + '" alt="Latest feed" loading="lazy"></div>' +
        '<a class="tms-btn tms-btn--primary" style="width:100%;margin-top:0.75rem;text-decoration:none;" href="/index.html">Open CCTV Dashboard →</a>';
    });
  };

  DigitalTwin.prototype._renderAiPanel = function (combined) {
    if (!combined) {
      ['aiNarrative', 'aiDecisions', 'aiForecasts', 'aiEmergency', 'aiRoutes'].forEach(function (id) {
        TMSData.renderHtmlOrEmpty(document.getElementById(id), '');
      });
      return;
    }

    var narrative = (combined.llm && combined.llm.narrative) ||
      (combined.multiAgent && combined.multiAgent.narrative);
    if (narrative && narrative.lines && narrative.lines.length) {
      TMSData.renderList(document.getElementById('aiNarrative'), narrative.lines, function (line) {
        return '<div class="tms-intel-item">' + escapeHtml(line) + '</div>';
      });
    } else {
      TMSData.renderHtmlOrEmpty(document.getElementById('aiNarrative'), '');
    }

    var summary = combined.summary || {};
    var summaryItems = [];
    if (summary.avgCongestion != null) summaryItems.push('Avg congestion: ' + Math.round((summary.avgCongestion || 0) * 100) + '%');
    if (summary.priorityCount != null) summaryItems.push('Priority vehicles: ' + summary.priorityCount);
    if (summary.openLanes != null) summaryItems.push('Open lanes: ' + summary.openLanes);
    var coordinated = combined.multiAgent && combined.multiAgent.recommendations;
    if (coordinated && coordinated.length) {
      TMSData.renderList(document.getElementById('aiDecisions'), coordinated.slice(0, 6), function (r) {
        var pct = r.confidencePercent != null ? r.confidencePercent : Math.round((r.confidence || 0) * 100);
        return '<div class="tms-intel-item"><strong>' + escapeHtml(r.recommendation) + '</strong>' +
          '<div class="tms-mono" style="font-size:0.7rem;margin-top:0.2rem;">' +
          pct + '% · ' + escapeHtml((r.contributorNames || r.contributors || []).join(', ')) + '</div></div>';
      });
    } else {
      var decisions = combined.panel || (combined.decisions || []).map(function (d) { return d.recommendation || d.decision; });
      TMSData.renderList(document.getElementById('aiDecisions'), decisions.filter(Boolean), function (t) {
        return '<div class="tms-intel-item">' + escapeHtml(t) + '</div>';
      });
    }

    var forecastHtml = [];
    if (summaryItems.length) {
      forecastHtml.push('<div class="tms-intel-item" style="padding-bottom:0.35rem; border-bottom:1px solid var(--border);">' + escapeHtml(summaryItems.join(' · ')) + '</div>');
    }
    (combined.predictiveWarnings || []).forEach(function (w) {
      forecastHtml.push('<div class="tms-intel-item tms-intel-item--warn">' + escapeHtml(w.warning || w.name || 'Forecast') + '</div>');
    });
    TMSData.renderHtmlOrEmpty(document.getElementById('aiForecasts'), forecastHtml.join(''));

    var emerg = combined.priorityVehicles || [];
    TMSData.renderList(document.getElementById('aiEmergency'), emerg, function (v) {
      return '<div class="tms-intel-item tms-intel-item--danger">' + escapeHtml(v.type || 'Emergency') + ' · ' + escapeHtml(v.id || '') + '</div>';
    });

    var routes = (combined.congestion || []).filter(function (s) { return s.suggestion; });
    TMSData.renderList(document.getElementById('aiRoutes'), routes, function (s) {
      return '<div class="tms-intel-item">' + escapeHtml(s.name || s.id) + ': ' + escapeHtml(s.suggestion) + '</div>';
    });
  };

  DigitalTwin.prototype._renderHealthPanel = function () {
    var h = this.health;
    var online = this.cameras.filter(function (c) { return this.cameraHealth[c.id] === 'online'; }.bind(this)).length;
    var offline = this.cameras.filter(function (c) { return this.cameraHealth[c.id] === 'offline'; }.bind(this)).length;
    var unknown = this.cameras.length - online - offline;

    setText('healthOnline', online || '0');
    setText('healthOffline', offline || '0');
    setText('healthUnknown', unknown > 0 ? unknown : '—');
    setHealthBadge('healthApi', h.api);
    setHealthBadge('healthFlask', h.flask);
    setHealthBadge('healthYolo', h.yolo);
  };

  function setText(id, val) {
    var el = document.getElementById(id);
    if (el) el.textContent = val;
  }

  function setHealthBadge(id, ok) {
    var el = document.getElementById(id);
    if (!el) return;
    if (ok === true) {
      el.textContent = 'Online';
      el.className = 'tms-health-val tms-health-val--ok';
    } else if (ok === false) {
      el.textContent = 'Offline';
      el.className = 'tms-health-val tms-health-val--err';
    } else {
      el.textContent = 'Checking…';
      el.className = 'tms-health-val';
    }
  }

  DigitalTwin.prototype._probeHealth = function () {
    var self = this;
    this.health = { api: null, flask: null, yolo: null };

    return TMSApi.health().then(function (res) {
      self.health.api = res.ok && res.data && res.data.status === 'ok';
      return fetch(TMSApi.detectImageUrl('cctv'), { cache: 'no-store' })
        .then(function (r) {
          self.health.flask = r.ok;
          self.health.yolo = r.ok;
        })
        .catch(function () {
          self.health.flask = false;
          self.health.yolo = false;
        });
    }).catch(function () {
      self.health.api = false;
    }).then(function () {
      var types = { cctv: false, lane: false, satellite: false };
      return Promise.all(Object.keys(types).map(function (t) {
        return fetch(TMSApi.detectImageUrl(t), { cache: 'no-store' })
          .then(function (r) { types[t] = r.ok; })
          .catch(function () { types[t] = false; });
      })).then(function () {
        self.cameras.forEach(function (cam) {
          var ft = CAMERA_FEED_TYPE[cam.id] || 'cctv';
          self.cameraHealth[cam.id] = types[ft] ? 'online' : 'offline';
        });
      });
    });
  };

  DigitalTwin.prototype._poll = function () {
    var self = this;
    return Promise.all([
      TMSApi.ai.combined(),
      this._probeHealth(),
      global.TMSSpatial ? TMSSpatial.refresh({ probeHealth: false }) : Promise.resolve(),
    ]).then(function (results) {
      var res = results[0];
      if (res.ok && res.data) {
        self.combined = res.data;
        if (self.playbackTs == null) {
          self._renderAiPanel(self.combined);
          self.refreshLayers();
          self._renderNearbyPanel();
        }
      }
      self._renderHealthPanel();
      if (self.selectedCamera) self._renderCameraPanel(self.selectedCamera);

      self.history.push({
        ts: Date.now(),
        combined: self.combined,
        cameras: self.cameras.slice(),
        health: Object.assign({}, self.health),
        cameraHealth: Object.assign({}, self.cameraHealth),
      });
      self._updateTimelineUi();
    });
  };

  DigitalTwin.prototype._startPolling = function () {
    var self = this;
    this._poll();
    if (global.TMSLive) {
      // push-triggered refresh (throttled to 4 s); 4 s polling only while the socket is down
      global.TMSLive.refreshOn(function () { self._poll(); }, { events: ['combined_frame', 'city_event', 'corridor_update', 'signal_plan', 'camera_status'], minIntervalMs: 4000, fallbackMs: 4000 });
    } else {
      this.pollTimer = setInterval(function () { self._poll(); }, 4000);
    }
  };

  DigitalTwin.prototype._bindLayerToggles = function () {
    var self = this;
    Object.keys(DEFAULT_LAYERS).forEach(function (id) {
      if (self.layerEnabled[id]) self._renderLayer(id);
    });

    // Toggle logic for floating layers panel
    var btnToggle = document.getElementById('btnLayerTogglePanel');
    var configPanel = document.getElementById('layerConfigPanel');
    if (btnToggle && configPanel) {
      btnToggle.addEventListener('click', function (e) {
        e.stopPropagation();
        var show = configPanel.style.display === 'none' || !configPanel.style.display;
        configPanel.style.display = show ? 'block' : 'none';
      });
      document.addEventListener('click', function (e) {
        if (!configPanel.contains(e.target) && e.target !== btnToggle) {
          configPanel.style.display = 'none';
        }
      });
    }
  };

  DigitalTwin.prototype._bindTimeline = function () {
    var self = this;
    document.querySelectorAll('[data-timeline-window]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        document.querySelectorAll('[data-timeline-window]').forEach(function (b) { b.classList.remove('active'); });
        btn.classList.add('active');
        self.timelineWindowMs = parseInt(btn.dataset.timelineWindow, 10);
        self.playbackTs = null;
        self.isPlaying = false;
        self._updateTimelineUi();
        self.refreshLayers();
        self._renderAiPanel(self.combined);
      });
    });

    var scrub = document.getElementById('timelineScrub');
    if (scrub) {
      scrub.addEventListener('input', function () {
        var list = self.history.getInWindow(self.timelineWindowMs);
        if (!list.length) {
          self.playbackTs = null;
          return;
        }
        var idx = Math.floor((scrub.value / 100) * (list.length - 1));
        self.playbackTs = list[idx].ts;
        var snap = list[idx];
        self._renderAiPanel(snap.combined);
        self.combined = snap.combined;
        self.health = snap.health || self.health;
        self.cameraHealth = snap.cameraHealth || self.cameraHealth;
        self.refreshLayers();
        self._renderHealthPanel();
      });
    }

    var playBtn = document.getElementById('timelinePlay');
    if (playBtn) {
      playBtn.addEventListener('click', function () {
        self.isPlaying = !self.isPlaying;
        playBtn.textContent = self.isPlaying ? 'Pause' : 'Play';
        if (self.isPlaying) self._playbackLoop();
        else if (self.playbackTimer) clearInterval(self.playbackTimer);
      });
    }
  };

  DigitalTwin.prototype._playbackLoop = function () {
    var self = this;
    if (this.playbackTimer) clearInterval(this.playbackTimer);
    this.playbackTimer = setInterval(function () {
      if (!self.isPlaying) return;
      var list = self.history.getInWindow(self.timelineWindowMs);
      if (list.length < 2) return;
      var scrub = document.getElementById('timelineScrub');
      var cur = scrub ? parseInt(scrub.value, 10) : 0;
      cur = Math.min(100, cur + 2);
      if (scrub) {
        scrub.value = cur;
        scrub.dispatchEvent(new Event('input'));
      }
      if (cur >= 100) self.isPlaying = false;
    }, 500);
  };

  DigitalTwin.prototype._updateTimelineUi = function () {
    var list = this.history.getInWindow(this.timelineWindowMs);
    var el = document.getElementById('timelineInfo');
    if (el) {
      if (!list.length) {
        el.textContent = 'No collected history yet — data accumulates while this page is open.';
      } else {
        el.textContent = list.length + ' snapshot(s) · ' + (this.timelineWindowMs / 60000) + ' min window';
      }
    }
    var scrub = document.getElementById('timelineScrub');
    if (scrub) scrub.disabled = list.length < 2;
  };

  DigitalTwin.prototype.destroy = function () {
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.playbackTimer) clearInterval(this.playbackTimer);
    if (this.map) this.map.remove();
  };

  function escapeHtml(str) {
    return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  global.TMSDigitalTwin = {
    LAYER_REGISTRY: LAYER_REGISTRY,
    DigitalTwin: DigitalTwin,
    init: function (options) {
      var app = new DigitalTwin(options);
      return app.init().then(function () { return app; });
    },
  };
})(typeof window !== 'undefined' ? window : globalThis);
