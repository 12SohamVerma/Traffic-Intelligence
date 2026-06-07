/**
 * City Map controller — routing, layers, quick actions, AI integration.
 */
(function (global) {
  'use strict';

  var state = {
    map: null,
    userMarker: null,
    routeLayer: null,
    layerGroups: {},
    layerEnabled: {
      traffic: true,
      accidents: true,
      emergency: true,
      route: true,
      junctions: true,
      cctv: false,
      closures: false,
      heatmap: true,
    },
    overlayOpacity: 0.75,
    currentBase: 'street',
    baseLayers: {},
    combined: null,
    cameras: [],
    closures: [],
    myGps: null,
    searchMarker: null,
  };

  function esc(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;');
  }

  function initLayerGroups() {
    ['traffic', 'accidents', 'emergency', 'cctv', 'junctions', 'closures', 'heatmap'].forEach(function (id) {
      state.layerGroups[id] = L.layerGroup();
    });
    Object.keys(state.layerGroups).forEach(function (id) {
      if (state.layerEnabled[id]) state.layerGroups[id].addTo(state.map);
    });
  }

  function initMap(containerId, center) {
    var lat = center && center.lat != null ? center.lat : 0;
    var lng = center && center.lng != null ? center.lng : 0;
    var zoom = center && center.source === 'cameras' ? 13 : 12;

    state.map = L.map(containerId).setView([lat, lng], zoom);
    var attr = '&copy; <a href="https://www.openstreetmap.org/copyright">OSM</a> | ESRI | CARTO';

    state.baseLayers.street = L.tileLayer(
      'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}',
      { attribution: attr, maxZoom: 19 }
    );
    state.baseLayers.satellite = L.tileLayer(
      'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
      { attribution: attr, maxZoom: 19 }
    );
    var labels = L.tileLayer(
      'https://{s}.basemaps.cartocdn.com/light_only_labels/{z}/{x}/{y}{r}.png',
      { attribution: attr, maxZoom: 20 }
    );
    state.baseLayers.hybrid = L.layerGroup([state.baseLayers.satellite, labels]);
    state.baseLayers._labels = labels;

    state.baseLayers.street.addTo(state.map);
    state.currentBase = 'street';
    state.routeLayer = TMSRouting.ensureRouteLayer(state.map, null);
    initLayerGroups();

    state.map.on('click', function (e) {
      var el = document.getElementById('routeTo');
      if (el) el.value = TMSRouting.formatCoordPair(e.latlng);
    });

    bindMapTypeControls();
    return state.map;
  }

  function setLayerVisible(layerId, enabled) {
    if (!state.map || !state.layerGroups[layerId]) return;
    state.layerEnabled[layerId] = enabled;
    if (enabled) state.layerGroups[layerId].addTo(state.map);
    else state.map.removeLayer(state.layerGroups[layerId]);
    if (layerId === 'route' && state.routeLayer) {
      if (enabled) state.routeLayer.addTo(state.map);
      else state.map.removeLayer(state.routeLayer);
    }
  }

  function bindMapTypeControls() {
    document.querySelectorAll('[data-map-layer]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var layer = btn.dataset.mapLayer;
        if (layer === state.currentBase) return;
        switchBaseLayer(layer);
        document.querySelectorAll('[data-map-layer]').forEach(function (b) {
          b.classList.toggle('active', b.dataset.mapLayer === layer);
        });
      });
    });
  }

  function switchBaseLayer(layer) {
    if (!state.map) return;
    if (state.currentBase === 'hybrid') {
      state.map.removeLayer(state.baseLayers.satellite);
      state.map.removeLayer(state.baseLayers._labels);
    } else {
      state.map.removeLayer(state.baseLayers[state.currentBase]);
    }
    if (layer === 'hybrid') {
      state.baseLayers.satellite.addTo(state.map);
      state.baseLayers._labels.addTo(state.map);
    } else {
      state.baseLayers[layer].addTo(state.map);
    }
    state.currentBase = layer;
  }

  function switchTab(tab) {
    document.querySelectorAll('[data-city-tab]').forEach(function (btn) {
      btn.classList.toggle('active', btn.dataset.cityTab === tab);
    });
    document.querySelectorAll('[data-city-panel]').forEach(function (p) {
      p.classList.toggle('hidden', p.dataset.cityPanel !== tab);
    });
  }

  function bindTabs() {
    document.querySelectorAll('[data-city-tab]').forEach(function (btn) {
      btn.addEventListener('click', function () { switchTab(btn.dataset.cityTab); });
    });
  }

  function bindLayerControls() {
    document.querySelectorAll('[data-layer]').forEach(function (input) {
      input.addEventListener('change', function () {
        setLayerVisible(input.dataset.layer, input.checked);
        if (state.combined) renderOverlays(state.combined);
      });
    });
    var opacity = document.getElementById('overlayOpacity');
    if (opacity) {
      opacity.addEventListener('input', function () {
        state.overlayOpacity = Number(opacity.value) / 100;
        if (state.combined) renderOverlays(state.combined);
      });
    }
  }

  function bindQuickActions() {
    var qaReport = document.getElementById('qaReportAccident');
    if (qaReport) qaReport.addEventListener('click', function () {
      switchTab('accidents');
      showToast('Incident panel opened — review live API incident data.');
    });
    var qaAmb = document.getElementById('qaRequestAmbulance');
    if (qaAmb) qaAmb.addEventListener('click', function () {
      switchTab('emergency');
      showToast('Emergency panel opened — route to priority vehicles from list.');
    });
    var qaPath = document.getElementById('qaShortestPath');
    if (qaPath) qaPath.addEventListener('click', function () { switchTab('route'); });
    var qaTraffic = document.getElementById('qaTrafficOverview');
    if (qaTraffic) qaTraffic.addEventListener('click', function () { switchTab('congestion'); });
    var qaExport = document.getElementById('qaExportMap');
    if (qaExport) qaExport.addEventListener('click', exportMapData);
  }

  function showToast(msg) {
    var el = document.getElementById('searchStatus');
    if (el) {
      el.textContent = msg;
      setTimeout(function () { if (el.textContent === msg) el.textContent = ''; }, 4000);
    }
  }

  function exportMapData() {
    var payload = {
      exportedAt: new Date().toISOString(),
      gps: state.myGps,
      combined: state.combined,
      cameras: state.cameras,
      closures: state.closures,
      layers: state.layerEnabled,
    };
    var blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'city-map-export-' + Date.now() + '.json';
    a.click();
    URL.revokeObjectURL(a.href);
    showToast('Map data exported.');
  }

  function bindSearch() {
    var btn = document.getElementById('btnSearchLocation');
    var input = document.getElementById('locationSearch');
    if (!btn || !input) return;
    function runSearch() {
      var q = input.value.trim();
      if (!q) return;
      showToast('Searching…');
      fetch('https://nominatim.openstreetmap.org/search?format=json&limit=1&q=' + encodeURIComponent(q))
        .then(function (r) { return r.json(); })
        .then(function (results) {
          if (!results || !results.length) {
            showToast('Location not found.');
            return;
          }
          var hit = results[0];
          var lat = Number(hit.lat);
          var lng = Number(hit.lng);
          state.map.setView([lat, lng], 15);
          if (state.searchMarker) state.map.removeLayer(state.searchMarker);
          state.searchMarker = L.marker([lat, lng]).addTo(state.map).bindPopup(esc(hit.display_name)).openPopup();
          var to = document.getElementById('routeTo');
          if (to) to.value = TMSRouting.formatCoordPair({ lat: lat, lng: lng });
          showToast('Found: ' + hit.display_name);
        })
        .catch(function () { showToast('Search failed.'); });
    }
    btn.addEventListener('click', runSearch);
    input.addEventListener('keydown', function (e) { if (e.key === 'Enter') runSearch(); });
  }

  function useMyLocation(btn) {
    if (btn) { btn.disabled = true; btn.textContent = 'Getting location…'; }
    return TMSRouting.acquireGps().then(function (gps) {
      state.myGps = gps;
      state.userMarker = TMSRouting.placeUserMarker(state.map, state.userMarker, gps);
      state.map.setView([gps.lat, gps.lng], 15);
      var from = document.getElementById('routeFrom');
      if (from) from.value = TMSRouting.formatCoordPair(gps);
      if (global.TMSSpatial) TMSSpatial.setGps(gps);
      return gps;
    }).finally(function () {
      if (btn) {
        btn.disabled = false;
        btn.textContent = btn.dataset.label || '📍 Use my location (GPS)';
      }
    });
  }

  function getRoute(btn) {
    var from = TMSRouting.parseCoords((document.getElementById('routeFrom') || {}).value) || state.myGps;
    var to = TMSRouting.parseCoords((document.getElementById('routeTo') || {}).value);
    var info = document.getElementById('routeInfo');
    if (!from || !to) {
      if (info) info.textContent = 'Enter valid from/to coordinates or use GPS + map click.';
      return Promise.resolve();
    }
    if (btn) { btn.disabled = true; btn.textContent = 'Finding path…'; }
    return TMSRouting.routeBetween(state.map, state.routeLayer, from, to, { color: '#10B981' })
      .then(function (result) {
        if (!state.layerEnabled.route) setLayerVisible('route', true);
        if (info) info.textContent = TMSRouting.formatSummary(result);
        var sum = document.getElementById('routeSummary');
        if (sum) {
          sum.textContent = TMSRouting.formatSummary(result);
          sum.classList.remove('hidden');
        }
      })
      .catch(function (err) {
        if (info) info.textContent = err.message || 'Routing failed.';
      })
      .finally(function () {
        if (btn) { btn.disabled = false; btn.textContent = 'Get shortest path'; }
      });
  }

  function renderStats(d) {
    if (!d) return;
    setText('statJunctions', (d.lanes || []).length || '—');
    setText('statVehicles', d.agent && d.agent.vehicleCount != null ? d.agent.vehicleCount : '—');
    setText('statCongestion', d.summary && d.summary.avgCongestion != null
      ? Math.round(Number(d.summary.avgCongestion) * 100) + '%' : '—');
    var incidents = (d.multiAgent && d.multiAgent.recommendations || []).filter(function (r) {
      return String(r.action || '').indexOf('incident') >= 0;
    }).length;
    setText('statAccidents', incidents || '0');
    setText('statEmergency', (d.priorityVehicles || []).length || '0');
    setText('lastUpdate', d.timestamp ? new Date(d.timestamp).toLocaleTimeString() : new Date().toLocaleTimeString());
    renderMapSummary(d, incidents);
  }

  function renderMapSummary(d, incidents) {
    var segs = (d.congestion || []).length;
    var alerts = incidents + (d.priorityVehicles || []).length + (d.predictiveWarnings || []).length;
    setText('sumCoverage', segs ? segs + ' corridors' : '—');
    setText('sumAlerts', String(alerts));
    setText('sumUpdate', d.timestamp ? new Date(d.timestamp).toLocaleTimeString() : '—');
  }

  function setText(id, val) {
    var el = document.getElementById(id);
    if (el) el.textContent = val != null ? val : '—';
  }

  function renderOverlays(d) {
    if (!state.map) return;
    Object.keys(state.layerGroups).forEach(function (id) {
      state.layerGroups[id].clearLayers();
    });
    if (!d) return;

    var op = state.overlayOpacity;

    if (state.layerEnabled.traffic || state.layerEnabled.heatmap) {
      (d.congestion || []).forEach(function (seg) {
        if (seg.lat1 == null) return;
        var color = (seg.level || 0) >= 0.7 ? '#EF4444' : (seg.level || 0) >= 0.4 ? '#F59E0B' : '#10B981';
        var weight = state.layerEnabled.heatmap ? 8 + Math.round((seg.level || 0) * 6) : 6;
        var line = L.polyline([[seg.lat1, seg.lng1], [seg.lat2, seg.lng2]], {
          color: color, weight: weight, opacity: op,
        });
        line.bindPopup('<strong>' + esc(seg.name || seg.id) + '</strong><br>' +
          (seg.level != null ? Math.round(seg.level * 100) + '% congestion' : ''));
        line.segmentData = seg;
        line.on('click', function () {
          var el = document.getElementById('routeTo');
          if (el && global.TMSSpatial) {
            var mid = TMSSpatial.segMidpoint(seg);
            el.value = TMSRouting.formatCoordPair(mid);
          }
        });
        state.layerGroups.traffic.addLayer(line);
        if (state.layerEnabled.heatmap) state.layerGroups.heatmap.addLayer(line);
      });
    }

    if (state.layerEnabled.emergency) {
      (d.priorityVehicles || []).forEach(function (v) {
        if (v.lat == null) return;
        var m = L.circleMarker([v.lat, v.lng], {
          radius: 9, color: '#2563EB', fillColor: '#2563EB', fillOpacity: op, weight: 2,
        });
        m.bindPopup('<strong>' + esc(v.type || 'Emergency') + '</strong> · ' + esc(v.id || ''));
        m.vehicleData = v;
        m.on('click', function () {
          var el = document.getElementById('routeTo');
          if (el) el.value = TMSRouting.formatCoordPair(v);
        });
        state.layerGroups.emergency.addLayer(m);
      });
    }

    if (state.layerEnabled.accidents) {
      (d.multiAgent && d.multiAgent.recommendations || []).filter(function (r) {
        return String(r.action || '').indexOf('incident') >= 0;
      }).forEach(function (r, i) {
        var seg = (d.congestion || [])[i % Math.max(1, (d.congestion || []).length)];
        if (!seg || seg.lat1 == null) return;
        var mid = global.TMSSpatial ? TMSSpatial.segMidpoint(seg) : {
          lat: (Number(seg.lat1) + Number(seg.lat2 || seg.lat1)) / 2,
          lng: (Number(seg.lng1) + Number(seg.lng2 || seg.lng1)) / 2,
        };
        var m = L.circleMarker([mid.lat, mid.lng], {
          radius: 8, color: '#EF4444', fillColor: '#EF4444', fillOpacity: op, weight: 2,
        });
        m.bindPopup('<strong>' + esc(r.recommendation) + '</strong>');
        state.layerGroups.accidents.addLayer(m);
      });
    }

    if (state.layerEnabled.cctv) {
      state.cameras.forEach(function (cam) {
        var m = L.circleMarker([cam.lat, cam.lng], {
          radius: 7, color: '#8B5CF6', fillColor: '#8B5CF6', fillOpacity: op, weight: 2,
        });
        m.bindPopup(esc(cam.name || cam.id));
        m.cameraData = cam;
        m.on('click', function () {
          var el = document.getElementById('routeTo');
          if (el) el.value = TMSRouting.formatCoordPair(cam);
        });
        state.layerGroups.cctv.addLayer(m);
      });
    }

    if (state.layerEnabled.junctions) {
      state.cameras.forEach(function (cam) {
        var m = L.circleMarker([cam.lat, cam.lng], {
          radius: 5, color: '#6B7280', fillColor: '#9CA3AF', fillOpacity: 0.7, weight: 1,
        });
        m.bindPopup(esc(cam.name || cam.id || 'Junction'));
        state.layerGroups.junctions.addLayer(m);
      });
    }

    if (state.layerEnabled.closures) {
      state.closures.forEach(function (c) {
        if (c.lat == null) return;
        var m = L.circleMarker([c.lat, c.lng], {
          radius: 8, color: '#111827', fillColor: '#374151', fillOpacity: 0.85, weight: 2,
        });
        m.bindPopup('<strong>' + esc(c.name || 'Closure') + '</strong><br>' + esc(c.reason || ''));
        state.layerGroups.closures.addLayer(m);
      });
    }
  }

  function renderLists(d) {
    d = d || state.combined || {};
    var emergEl = document.getElementById('emergencyList');
    if (emergEl) {
      var vehicles = d.priorityVehicles || [];
      emergEl.innerHTML = vehicles.length ? vehicles.map(function (v) {
        return '<button type="button" class="tms-city-list-item" data-emergency-lat="' + v.lat + '" data-emergency-lng="' + v.lng + '">' +
          '<strong>' + esc(v.type || 'Emergency') + '</strong> · ' + esc(v.id || '') + '</button>';
      }).join('') : '<div class="tms-empty-state">No live data available</div>';
    }

    var congEl = document.getElementById('congestionList');
    if (congEl) {
      var segs = d.congestion || [];
      congEl.innerHTML = segs.length ? segs.map(function (s) {
        var pct = s.level != null ? Math.round(s.level * 100) : '—';
        return '<button type="button" class="tms-city-list-item" data-cong-lat="' +
          ((Number(s.lat1) + Number(s.lat2 || s.lat1)) / 2) + '" data-cong-lng="' +
          ((Number(s.lng1) + Number(s.lng2 || s.lng1)) / 2) + '">' +
          esc(s.name || s.id) + ' <span class="tms-mono">' + pct + '%</span></button>';
      }).join('') : '<div class="tms-empty-state">No live data available</div>';
    }

    var accEl = document.getElementById('accidentsList');
    if (accEl) {
      var incidents = (d.multiAgent && d.multiAgent.recommendations || []).filter(function (r) {
        return String(r.action || '').indexOf('incident') >= 0;
      });
      accEl.innerHTML = incidents.length ? incidents.map(function (r) {
        return '<div class="tms-city-list-item tms-city-list-item--static">' +
          '<strong>' + esc(r.recommendation) + '</strong>' +
          '<div class="tms-mono" style="font-size:0.72rem;">' + esc(r.reasoning) + '</div></div>';
      }).join('') : '<div class="tms-empty-state">No live data available</div>';
    }

    document.querySelectorAll('[data-emergency-lat]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        zoomAndSetDestination(Number(btn.dataset.emergencyLat), Number(btn.dataset.emergencyLng));
        switchTab('route');
      });
    });
    document.querySelectorAll('[data-cong-lat]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        zoomAndSetDestination(Number(btn.dataset.congLat), Number(btn.dataset.congLng));
        switchTab('route');
      });
    });
  }

  function zoomAndSetDestination(lat, lng) {
    if (!state.map || isNaN(lat)) return;
    state.map.setView([lat, lng], 15);
    var el = document.getElementById('routeTo');
    if (el) el.value = TMSRouting.formatCoordPair({ lat: lat, lng: lng });
  }

  function loadData() {
    return Promise.all([
      global.TMSApi.ai.combined(),
      global.TMSApi.cameras(),
      global.TMSApi.roadClosures(),
    ]).then(function (results) {
      var comb = results[0];
      var cams = results[1];
      var closures = results[2];
      if (comb.ok && comb.data) {
        state.combined = comb.data;
        if (global.TMSSpatial && TMSSpatial.refresh) TMSSpatial.refresh({ probeHealth: false });
        renderStats(state.combined);
        renderOverlays(state.combined);
        renderLists(state.combined);
      }
      if (cams.ok && cams.data && cams.data.cameras) {
        state.cameras = cams.data.cameras;
        if (state.combined) renderOverlays(state.combined);
      }
      if (closures.ok && closures.data) {
        state.closures = closures.data.closures || [];
        if (state.combined) renderOverlays(state.combined);
      }
    });
  }

  function bindControls() {
    bindTabs();
    bindLayerControls();
    bindQuickActions();
    bindSearch();
    var btnGps = document.getElementById('btnMyLocation');
    if (btnGps) {
      btnGps.dataset.label = btnGps.textContent;
      btnGps.addEventListener('click', function () { useMyLocation(btnGps); });
    }
    var btnFrom = document.getElementById('btnFromMyLocation');
    if (btnFrom) btnFrom.addEventListener('click', function () { useMyLocation(btnFrom); });
    var btnRoute = document.getElementById('btnGetRoute');
    if (btnRoute) btnRoute.addEventListener('click', function () { getRoute(btnRoute); });
  }

  function init(options) {
    options = options || {};
    return TMSGeo.resolveCenter({ skipGps: true }).then(function (center) {
      initMap(options.mapId || 'map', center);
      bindControls();
      return loadData().then(function () {
        if (options.poll !== false) setInterval(loadData, 5000);
        var params = new URLSearchParams(global.location.search || '');
        var nav = params.get('nav');
        if (nav) {
          var parts = nav.split(',');
          if (parts.length === 2) {
            routeToPoint(Number(parts[0]), Number(parts[1])).catch(function () {});
          }
        }
        return state;
      });
    });
  }

  function routeToPoint(lat, lng, options) {
    if (!state.map || lat == null || lng == null) return Promise.reject(new Error('Invalid destination'));
    options = options || {};
    var dest = { lat: Number(lat), lng: Number(lng) };
    var routePromise;
    if (state.myGps && !options.forceGps) {
      routePromise = TMSRouting.routeBetween(state.map, state.routeLayer, state.myGps, dest, { color: '#10B981' });
    } else {
      routePromise = TMSRouting.routeFromGps(state.map, state.routeLayer, state.userMarker, dest, { color: '#10B981' })
        .then(function (r) {
          state.myGps = r.gps;
          state.userMarker = r.userMarker;
          return r.route;
        });
    }
    return routePromise.then(function (result) {
      if (!state.layerEnabled.route) setLayerVisible('route', true);
      switchTab('route');
      var sum = document.getElementById('routeSummary');
      var info = document.getElementById('routeInfo');
      var text = TMSRouting.formatSummary(result);
      if (sum) { sum.textContent = text; sum.classList.remove('hidden'); }
      if (info) info.textContent = text;
      return result;
    });
  }

  function getState() { return state; }

  global.TMSCityMap = {
    init: init,
    useMyLocation: useMyLocation,
    getRoute: getRoute,
    routeToPoint: routeToPoint,
    loadData: loadData,
    getState: getState,
    switchTab: switchTab,
    exportMapData: exportMapData,
  };
})(typeof window !== 'undefined' ? window : globalThis);
