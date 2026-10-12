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
    currentBase: 'dark',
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
    var attr = '&copy; <a href="https://www.openstreetmap.org/copyright">OSM</a> | Esri';

    state.baseLayers.street = L.tileLayer(
      'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}',
      { attribution: attr, maxZoom: 19 }
    );
    state.baseLayers.satellite = L.tileLayer(
      'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
      { attribution: attr, maxZoom: 19 }
    );
    var labels = L.tileLayer(
      'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}',
      { attribution: attr, maxZoom: 19 }
    );
    state.baseLayers.hybrid = L.layerGroup([state.baseLayers.satellite, labels]);
    state.baseLayers._labels = labels;

    // Default basemap matches the app theme (keyless Esri dark-gray canvas + labels); others stay selectable
    state.baseLayers.dark = L.layerGroup([
      L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}', { attribution: attr, maxNativeZoom: 16, maxZoom: 19 }),
      L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}', { maxNativeZoom: 16, maxZoom: 19 }),
    ]);
    state.baseLayers.dark.addTo(state.map);
    state.currentBase = 'dark';
    state.routeLayer = TMSRouting.ensureRouteLayer(state.map, null);
    initLayerGroups();

    state.map.on('click', function (e) {
      var el = document.getElementById('routeTo');
      if (el) {
        el.setAttribute('data-coords', e.latlng.lat.toFixed(6) + ',' + e.latlng.lng.toFixed(6));
        if (global.TMSApi && TMSApi.getPlaceName) {
          TMSApi.getPlaceName(e.latlng.lat, e.latlng.lng).then(function (name) {
            el.value = name;
            el.title = e.latlng.lat.toFixed(6) + ', ' + e.latlng.lng.toFixed(6);
          });
        } else {
          el.value = e.latlng.lat.toFixed(6) + ', ' + e.latlng.lng.toFixed(6);
        }
      }
      showSmartCityIntel(e.latlng.lat, e.latlng.lng);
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
          if (to) {
            to.setAttribute('data-coords', lat.toFixed(6) + ',' + lng.toFixed(6));
            to.value = hit.display_name || TMSRouting.formatCoordPair({ lat: lat, lng: lng });
            to.title = lat.toFixed(6) + ', ' + lng.toFixed(6);
          }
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
      if (from) {
        from.setAttribute('data-coords', gps.lat.toFixed(6) + ',' + gps.lng.toFixed(6));
        if (global.TMSApi && TMSApi.getPlaceName) {
          TMSApi.getPlaceName(gps.lat, gps.lng).then(function (name) {
            from.value = name;
            from.title = gps.lat.toFixed(6) + ', ' + gps.lng.toFixed(6);
          });
        } else {
          from.value = gps.lat.toFixed(6) + ', ' + gps.lng.toFixed(6);
        }
      }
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
    var fromInput = document.getElementById('routeFrom');
    var toInput = document.getElementById('routeTo');
    var fromCoords = fromInput ? fromInput.getAttribute('data-coords') : null;
    var toCoords = toInput ? toInput.getAttribute('data-coords') : null;

    var from = fromCoords ? TMSRouting.parseCoords(fromCoords) : (TMSRouting.parseCoords(fromInput ? fromInput.value : '') || state.myGps);
    var to = toCoords ? TMSRouting.parseCoords(toCoords) : TMSRouting.parseCoords(toInput ? toInput.value : '');
    var info = document.getElementById('routeInfo');
    if (!from || !to) {
      if (info) info.textContent = 'Enter valid from/to coordinates or use GPS + map click.';
      return Promise.resolve();
    }
    if (btn) { btn.disabled = true; btn.textContent = 'Finding path…'; }
    var strategyEl = document.getElementById('routeStrategy');
    var strategy = strategyEl ? strategyEl.value : 'osrm';
    var reasonEl = document.getElementById('routeReasoning');
    if (reasonEl) reasonEl.innerHTML = '';
    if (strategy !== 'osrm' && global.TMSApi && TMSApi.city) {
      return TMSApi.city.route(from, to, strategy).then(function (res) {
        if (!res.ok || !res.data || !res.data.selected) throw new Error((res.data && res.data.error) || 'Routing failed.');
        var plan = res.data;
        if (!state.layerEnabled.route) setLayerVisible('route', true);
        state.routeLayer.clearLayers();
        plan.candidates.forEach(function (c) {
          if (c.label === plan.selected.label) return;
          state.routeLayer.addLayer(L.polyline(c.geometry.coordinates.map(function (x) { return [x[1], x[0]]; }), { color: '#6B8299', weight: 4, opacity: 0.6, dashArray: '6,6' })
            .bindTooltip('Route ' + c.label + ': ' + c.predictedDurationMin + ' min'));
        });
        var sel = L.polyline(plan.selected.geometry.coordinates.map(function (x) { return [x[1], x[0]]; }), { color: '#00E69A', weight: 6, opacity: 0.9 });
        state.routeLayer.addLayer(sel);
        state.map.fitBounds(sel.getBounds(), { padding: [30, 30] });
        var summary = 'Route ' + plan.selected.label + ' (' + plan.strategy + '): ' + plan.selected.distanceKm + ' km · ' +
          plan.selected.predictedDurationMin + ' min predicted (+' + plan.selected.predictedDelayMin + ' min traffic delay)';
        if (info) info.textContent = summary;
        var sum = document.getElementById('routeSummary');
        if (sum) { sum.textContent = summary; sum.classList.remove('hidden'); }
        if (reasonEl) {
          reasonEl.innerHTML = '<div class="cb-card" style="margin-top:0.5rem">' + plan.reasoning.map(function (r) {
            return '<div class="cb-note">' + esc(r) + '</div>';
          }).join('') + '<div class="cb-row" style="margin-top:0.35rem"><button type="button" class="cb-btn cb-btn--why" id="btnRouteWhy">WHY THIS ROUTE?</button></div></div>';
          document.getElementById('btnRouteWhy').addEventListener('click', function () { TMSWhy.show(TMSWhy.fromRoutePlan(plan)); });
        }
      }).catch(function (err) {
        if (info) info.textContent = err.message || 'Routing failed.';
      }).finally(function () {
        if (btn) { btn.disabled = false; btn.textContent = 'Get shortest path'; }
      });
    }
    return TMSRouting.routeBetween(state.map, state.routeLayer, from, to, { color: '#00E69A' })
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
        var color = (seg.level || 0) >= 0.7 ? '#FF4560' : (seg.level || 0) >= 0.4 ? '#FFB020' : '#00E69A';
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
            el.setAttribute('data-coords', mid.lat.toFixed(6) + ',' + mid.lng.toFixed(6));
            if (global.TMSApi && TMSApi.getPlaceName) {
              TMSApi.getPlaceName(mid.lat, mid.lng).then(function (name) {
                el.value = name;
                el.title = mid.lat.toFixed(6) + ', ' + mid.lng.toFixed(6);
              });
            } else {
              el.value = TMSRouting.formatCoordPair(mid);
              el.title = mid.lat.toFixed(6) + ', ' + mid.lng.toFixed(6);
            }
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
          radius: 9, color: '#0F72D9', fillColor: '#0F72D9', fillOpacity: op, weight: 2,
        });
        m.bindPopup('<strong>' + esc(v.type || 'Emergency') + '</strong> · ' + esc(v.id || ''));
        m.vehicleData = v;
        m.on('click', function () {
          var el = document.getElementById('routeTo');
          if (el) {
            el.setAttribute('data-coords', v.lat.toFixed(6) + ',' + v.lng.toFixed(6));
            if (global.TMSApi && TMSApi.getPlaceName) {
              TMSApi.getPlaceName(v.lat, v.lng).then(function (name) {
                el.value = name;
                el.title = v.lat.toFixed(6) + ', ' + v.lng.toFixed(6);
              });
            } else {
              el.value = TMSRouting.formatCoordPair(v);
              el.title = v.lat.toFixed(6) + ', ' + v.lng.toFixed(6);
            }
          }
        });
        state.layerGroups.emergency.addLayer(m);
      });
    }

    if (state.layerEnabled.accidents) {
      // Real correlated incident/hazard events at their reported/observed coordinates.
      ((d.city && d.city.events) || []).filter(function (e) {
        return e.family === 'incident' || e.family === 'hazard';
      }).forEach(function (e) {
        var m = L.circleMarker([e.latitude, e.longitude], {
          radius: 8, color: '#FF4560', fillColor: '#FF4560', fillOpacity: op, weight: 2,
        });
        m.bindPopup('<strong>' + esc(e.description || e.type) + '</strong><br>' + esc((e.sources || []).join(', ')) +
          ' · confidence ' + Math.round((e.confidence || 0) * 100) + '%' +
          '<br><button type="button" class="cb-btn cb-btn--why" data-why-event="' + esc(e.eventId) + '">WHY?</button>');
        state.layerGroups.accidents.addLayer(m);
      });
    }

    if (state.layerEnabled.cctv) {
      state.cameras.forEach(function (cam) {
        var m = L.circleMarker([cam.lat, cam.lng], {
          radius: 7, color: '#9B7BFF', fillColor: '#9B7BFF', fillOpacity: op, weight: 2,
        });
        m.bindPopup(esc(cam.name || cam.id));
        m.cameraData = cam;
        m.on('click', function () {
          var el = document.getElementById('routeTo');
          if (el) {
            el.setAttribute('data-coords', cam.lat.toFixed(6) + ',' + cam.lng.toFixed(6));
            if (global.TMSApi && TMSApi.getPlaceName) {
              TMSApi.getPlaceName(cam.lat, cam.lng).then(function (name) {
                el.value = name;
                el.title = cam.lat.toFixed(6) + ', ' + cam.lng.toFixed(6);
              });
            } else {
              el.value = TMSRouting.formatCoordPair(cam);
              el.title = cam.lat.toFixed(6) + ', ' + cam.lng.toFixed(6);
            }
          }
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
          radius: 8, color: '#080e17', fillColor: '#374151', fillOpacity: 0.85, weight: 2,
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
        var id = 'emerg-item-' + v.id;
        if (global.TMSApi && TMSApi.getPlaceName) {
          TMSApi.getPlaceName(v.lat, v.lng).then(function (name) {
            var el = document.getElementById(id);
            if (el) el.querySelector('.place').textContent = name;
          });
        }
        return '<button type="button" class="tms-city-list-item" id="' + id + '" data-emergency-lat="' + v.lat + '" data-emergency-lng="' + v.lng + '">' +
          '<strong>' + esc(v.type || 'Emergency') + '</strong> · ' + esc(v.id || '') + ' at <span class="place">Resolving...</span></button>';
      }).join('') : '<div class="tms-empty-state">No live data available</div>';
    }

    var congEl = document.getElementById('congestionList');
    if (congEl) {
      var segs = d.congestion || [];
      congEl.innerHTML = segs.length ? segs.map(function (s) {
        var pct = s.level != null ? Math.round(s.level * 100) : '—';
        var midLat = ((Number(s.lat1) + Number(s.lat2 || s.lat1)) / 2);
        var midLng = ((Number(s.lng1) + Number(s.lng2 || s.lng1)) / 2);
        var id = 'cong-item-' + (s.id || Math.random());
        if (global.TMSApi && TMSApi.getPlaceName) {
          TMSApi.getPlaceName(midLat, midLng).then(function (name) {
            var el = document.getElementById(id);
            if (el) el.querySelector('.place').textContent = name;
          });
        }
        return '<button type="button" class="tms-city-list-item" id="' + id + '" data-cong-lat="' + midLat + '" data-cong-lng="' + midLng + '">' +
          '<strong>' + esc(s.name || s.id) + '</strong> (<span class="place">Resolving...</span>) · <span class="tms-mono">' + pct + '% load</span></button>';
      }).join('') : '<div class="tms-empty-state">No live data available</div>';
    }

    var accEl = document.getElementById('accidentsList');
    if (accEl) {
      var incidents = ((d.city && d.city.events) || []).filter(function (e) {
        return e.family === 'incident' || e.family === 'hazard';
      });
      accEl.innerHTML = incidents.length ? incidents.map(function (e, i) {
        var lat = e.latitude, lng = e.longitude;
        var id = 'incident-item-' + i;
        if (global.TMSApi && TMSApi.getPlaceName) {
          TMSApi.getPlaceName(lat, lng).then(function (name) {
            var el = document.getElementById(id);
            if (el) el.querySelector('.place').textContent = name;
          });
        }
        return '<button type="button" class="tms-city-list-item" id="' + id + '" data-incident-lat="' + lat + '" data-incident-lng="' + lng + '">' +
          '<strong>' + esc(e.description || e.type) + '</strong> at <span class="place">Resolving...</span>' +
          '<div class="tms-mono" style="font-size:0.72rem; text-align:left; color:var(--text-secondary); margin-top:0.2rem;">' +
          esc((e.memberTypes || [e.type]).join(' + ')) + ' · ' + esc((e.sources || []).join(', ')) + ' · ' + Math.round((e.confidence || 0) * 100) + '%</div></button>';
      }).join('') : '<div class="tms-empty-state">No live data available</div>';
    }

    document.querySelectorAll('[data-emergency-lat]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var lat = Number(btn.dataset.emergencyLat);
        var lng = Number(btn.dataset.emergencyLng);
        zoomAndSetDestination(lat, lng);
        showSmartCityIntel(lat, lng);
        switchTab('route');
      });
    });
    document.querySelectorAll('[data-cong-lat]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var lat = Number(btn.dataset.congLat);
        var lng = Number(btn.dataset.congLng);
        zoomAndSetDestination(lat, lng);
        showSmartCityIntel(lat, lng);
        switchTab('route');
      });
    });
    document.querySelectorAll('[data-incident-lat]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var lat = Number(btn.dataset.incidentLat);
        var lng = Number(btn.dataset.incidentLng);
        zoomAndSetDestination(lat, lng);
        showSmartCityIntel(lat, lng);
        switchTab('route');
      });
    });
  }

  function zoomAndSetDestination(lat, lng) {
    if (!state.map || isNaN(lat)) return;
    state.map.setView([lat, lng], 15);
    var el = document.getElementById('routeTo');
    if (el) {
      el.setAttribute('data-coords', lat.toFixed(6) + ',' + lng.toFixed(6));
      if (global.TMSApi && TMSApi.getPlaceName) {
        TMSApi.getPlaceName(lat, lng).then(function (name) {
          el.value = name;
          el.title = lat.toFixed(6) + ', ' + lng.toFixed(6);
        });
      } else {
        el.value = lat.toFixed(6) + ', ' + lng.toFixed(6);
      }
    }
  }

  function showSmartCityIntel(lat, lng) {
    var panel = document.getElementById('smartCityIntelPanel');
    var body = document.getElementById('smartCityIntelBody');
    if (!panel || !body) return;

    panel.style.display = 'block';
    body.innerHTML = '<div>Resolving location intelligence...</div>';

    var pt = { lat: lat, lng: lng };
    var namePromise = (global.TMSApi && TMSApi.getPlaceName) 
      ? TMSApi.getPlaceName(lat, lng) 
      : Promise.resolve(lat.toFixed(4) + ', ' + lng.toFixed(4));

    namePromise.then(function (placeName) {
      var nearbyCams = [];
      var nearbyCong = [];
      var nearbyEmerg = [];

      if (global.TMSSpatial) {
        nearbyCams = TMSSpatial.getCamerasNear(pt, 3, 5);
        nearbyCong = TMSSpatial.getCongestionNear(pt, 3, 5);
        nearbyEmerg = TMSSpatial.getEmergenciesNear(pt, 3, 5);
      }

      var camList = nearbyCams.length 
        ? nearbyCams.map(function (c) { 
            var cName = c.item ? (c.item.name || c.item.id) : c.id;
            return '<li>' + esc(cName) + ' (' + c.distanceKm.toFixed(2) + ' km)</li>'; 
          }).join('')
        : '<li>No live data available</li>';

      var congList = nearbyCong.length
        ? nearbyCong.map(function (c) { 
            var cName = c.item ? (c.item.name || c.item.id) : c.id;
            var level = c.item ? c.item.level : c.level;
            return '<li>' + esc(cName) + ': ' + Math.round((level || 0) * 100) + '% (' + c.distanceKm.toFixed(2) + ' km)</li>'; 
          }).join('')
        : '<li>No live data available</li>';

      var emergList = nearbyEmerg.length
        ? nearbyEmerg.map(function (e) { 
            var eType = e.item ? (e.item.type || 'Emergency') : 'Emergency';
            var eId = e.item ? e.item.id : e.id;
            return '<li>' + esc(eType) + ' · ' + esc(eId || '') + ' (' + e.distanceKm.toFixed(2) + ' km)</li>'; 
          }).join('')
        : '<li>No live data available</li>';

      var aiRec = 'No live data available';
      if (state.combined && state.combined.multiAgent && state.combined.multiAgent.recommendations) {
        var recs = state.combined.multiAgent.recommendations;
        var matched = recs.filter(function (r) {
          var text = ((r.recommendation || '') + ' ' + (r.reasoning || '')).toLowerCase();
          var hasCamera = nearbyCams.some(function (c) {
            var cName = (c.item ? (c.item.name || c.item.id) : c.id).toLowerCase();
            return text.indexOf(cName) >= 0;
          });
          var hasCong = nearbyCong.some(function (c) {
            var cName = (c.item ? (c.item.name || c.item.id) : c.id).toLowerCase();
            return text.indexOf(cName) >= 0;
          });
          return hasCamera || hasCong;
        });

        if (matched.length) {
          aiRec = matched.map(function (r) { return '<strong>' + esc(r.recommendation) + '</strong>: ' + esc(r.reasoning); }).join('<br>');
        } else if (recs.length) {
          aiRec = '<strong>System Recommendation</strong>: ' + esc(recs[0].recommendation);
        }
      }

      var html = '';
      html += '<div style="margin-bottom:0.25rem;"><strong>Place:</strong> ' + esc(placeName) + '</div>';
      html += '<div style="font-size:0.7rem; color:var(--text-secondary); margin-bottom:0.5rem;">Coords: ' + lat.toFixed(6) + ', ' + lng.toFixed(6) + '</div>';
      
      html += '<div style="margin-top:0.4rem;"><strong>Nearby Cameras:</strong><ul style="margin:0 0 0.4rem 0; padding-left:1.2rem;">' + camList + '</ul></div>';
      html += '<div><strong>Nearby Congestion:</strong><ul style="margin:0 0 0.4rem 0; padding-left:1.2rem;">' + congList + '</ul></div>';
      html += '<div><strong>Priority/Emergencies:</strong><ul style="margin:0 0 0.4rem 0; padding-left:1.2rem;">' + emergList + '</ul></div>';
      
      html += '<div style="margin-top:0.4rem; padding-top:0.4rem; border-top:1px solid var(--border);">';
      html += '<strong>AI Intelligence Recommendation:</strong>';
      html += '<div style="font-size:0.74rem; background:rgba(22, 139, 255, 0.1); border-left:2px solid var(--primary); padding:0.3rem 0.5rem; margin-top:0.2rem; border-radius:0 4px 4px 0;">' + aiRec + '</div>';
      html += '</div>';

      html += '<div style="margin-top:0.5rem; display:flex; gap:0.4rem;">';
      html += '<button type="button" class="tms-btn" id="btnIntelRouteHere" style="flex:1; padding:0.25rem; font-size:0.72rem;">📍 Route Here</button>';
      html += '</div>';

      body.innerHTML = html;

      var routeBtn = document.getElementById('btnIntelRouteHere');
      if (routeBtn) {
        routeBtn.addEventListener('click', function () {
          routeToPoint(lat, lng).catch(function () {});
        });
      }
    }).catch(function (err) {
      body.innerHTML = '<div style="color:var(--danger);">Error loading intelligence: ' + esc(err.message) + '</div>';
    });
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

    // Floating layer panel toggle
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

    var btnCloseIntel = document.getElementById('btnCloseSmartCityIntel');
    if (btnCloseIntel) {
      btnCloseIntel.addEventListener('click', function () {
        var panel = document.getElementById('smartCityIntelPanel');
        if (panel) panel.style.display = 'none';
      });
    }
  }

  function init(options) {
    options = options || {};
    return TMSGeo.resolveCenter({ skipGps: true }).then(function (center) {
      initMap(options.mapId || 'map', center);
      bindControls();
      return loadData().then(function () {
        if (options.poll !== false) {
          if (global.TMSLive) global.TMSLive.refreshOn(loadData, { events: ['combined_frame', 'city_event', 'camera_status'], minIntervalMs: 5000, fallbackMs: 5000 });
          else setInterval(loadData, 5000);
        }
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
    
    // Set destination inputs geocoded
    var el = document.getElementById('routeTo');
    if (el) {
      el.setAttribute('data-coords', dest.lat.toFixed(6) + ',' + dest.lng.toFixed(6));
      if (global.TMSApi && TMSApi.getPlaceName) {
        TMSApi.getPlaceName(dest.lat, dest.lng).then(function (name) {
          el.value = name;
          el.title = dest.lat.toFixed(6) + ', ' + dest.lng.toFixed(6);
        });
      } else {
        el.value = dest.lat.toFixed(6) + ', ' + dest.lng.toFixed(6);
      }
    }

    var routePromise;
    if (state.myGps && !options.forceGps) {
      routePromise = TMSRouting.routeBetween(state.map, state.routeLayer, state.myGps, dest, { color: '#00E69A' });
    } else {
      routePromise = TMSRouting.routeFromGps(state.map, state.routeLayer, state.userMarker, dest, { color: '#00E69A' })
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
    showSmartCityIntel: showSmartCityIntel,
  };
})(typeof window !== 'undefined' ? window : globalThis);
