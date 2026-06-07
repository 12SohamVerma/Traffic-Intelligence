/**
 * City Map controller — restored routing/navigation UI with API-driven overlays.
 */
(function (global) {
  'use strict';

  var state = {
    map: null,
    userMarker: null,
    routeLayer: null,
    overlayLayer: null,
    myGps: null,
    currentBase: 'street',
    baseLayers: {},
    combined: null,
    cameras: [],
  };

  function esc(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;');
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
    state.baseLayers.hybrid = L.layerGroup([
      state.baseLayers.satellite,
      labels,
    ]);
    state.baseLayers._labels = labels;

    state.baseLayers.street.addTo(state.map);
    state.currentBase = 'street';

    state.routeLayer = TMSRouting.ensureRouteLayer(state.map, null);
    state.overlayLayer = L.layerGroup().addTo(state.map);

    state.map.on('click', function (e) {
      var el = document.getElementById('routeTo');
      if (el) el.value = TMSRouting.formatCoordPair(e.latlng);
    });

    bindMapTypeControls();
    return state.map;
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

  function bindTabs() {
    document.querySelectorAll('[data-city-tab]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var tab = btn.dataset.cityTab;
        document.querySelectorAll('[data-city-tab]').forEach(function (b) {
          b.classList.toggle('active', b === btn);
        });
        document.querySelectorAll('[data-city-panel]').forEach(function (p) {
          p.classList.toggle('hidden', p.dataset.cityPanel !== tab);
        });
      });
    });
  }

  function useMyLocation(btn) {
    if (btn) { btn.disabled = true; btn.textContent = 'Getting location…'; }
    return TMSRouting.acquireGps().then(function (gps) {
      state.myGps = gps;
      state.userMarker = TMSRouting.placeUserMarker(state.map, state.userMarker, gps);
      state.map.setView([gps.lat, gps.lng], 15);
      var from = document.getElementById('routeFrom');
      if (from) from.value = TMSRouting.formatCoordPair(gps);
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
  }

  function setText(id, val) {
    var el = document.getElementById(id);
    if (el) el.textContent = val != null ? val : '—';
  }

  function renderOverlays(d) {
    if (!state.overlayLayer) return;
    state.overlayLayer.clearLayers();
    if (!d) return;

    (d.congestion || []).forEach(function (seg) {
      if (seg.lat1 == null) return;
      var color = (seg.level || 0) >= 0.7 ? '#EF4444' : (seg.level || 0) >= 0.4 ? '#F59E0B' : '#10B981';
      var line = L.polyline([[seg.lat1, seg.lng1], [seg.lat2, seg.lng2]], {
        color: color, weight: 6, opacity: 0.75,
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
      state.overlayLayer.addLayer(line);
    });

    (d.priorityVehicles || []).forEach(function (v) {
      if (v.lat == null) return;
      var m = L.circleMarker([v.lat, v.lng], {
        radius: 9, color: '#2563EB', fillColor: '#2563EB', fillOpacity: 0.85, weight: 2,
      });
      m.bindPopup('<strong>' + esc(v.type || 'Emergency') + '</strong> · ' + esc(v.id || ''));
      m.vehicleData = v;
      m.on('click', function () {
        var el = document.getElementById('routeTo');
        if (el) el.value = TMSRouting.formatCoordPair(v);
      });
      state.overlayLayer.addLayer(m);
    });

    state.cameras.forEach(function (cam) {
      var m = L.circleMarker([cam.lat, cam.lng], {
        radius: 7, color: '#8B5CF6', fillColor: '#8B5CF6', fillOpacity: 0.8, weight: 2,
      });
      m.bindPopup(esc(cam.name || cam.id));
      m.cameraData = cam;
      m.on('click', function () {
        var el = document.getElementById('routeTo');
        if (el) el.value = TMSRouting.formatCoordPair(cam);
      });
      state.overlayLayer.addLayer(m);
    });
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
      });
    });
    document.querySelectorAll('[data-cong-lat]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        zoomAndSetDestination(Number(btn.dataset.congLat), Number(btn.dataset.congLng));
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
    ]).then(function (results) {
      var comb = results[0];
      var cams = results[1];
      if (comb.ok && comb.data) {
        state.combined = comb.data;
        renderStats(state.combined);
        renderOverlays(state.combined);
        renderLists(state.combined);
      }
      if (cams.ok && cams.data && cams.data.cameras) {
        state.cameras = cams.data.cameras;
        if (state.combined) renderOverlays(state.combined);
      }
    });
  }

  function bindControls() {
    bindTabs();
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
        if (options.poll !== false) {
          setInterval(loadData, 5000);
        }
        return state;
      });
    });
  }

  function routeToPoint(lat, lng, options) {
    if (!state.map || lat == null || lng == null) return Promise.reject(new Error('Invalid destination'));
    options = options || {};
    var dest = { lat: Number(lat), lng: Number(lng) };
    if (state.myGps && !options.forceGps) {
      return TMSRouting.routeBetween(state.map, state.routeLayer, state.myGps, dest, { color: '#10B981' });
    }
    return TMSRouting.routeFromGps(state.map, state.routeLayer, state.userMarker, dest, { color: '#10B981' })
      .then(function (r) {
        state.myGps = r.gps;
        state.userMarker = r.userMarker;
        return r.route;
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
  };
})(typeof window !== 'undefined' ? window : globalThis);
