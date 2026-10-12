/**
 * AI Command Center map — Leaflet.js (replaces the Globe.gl 3D globe).
 * Same public API as before (TMSGlobe.*) so ai-command-center.html is unchanged in behaviour.
 * No fake markers or routes. Data sources: /api/cameras and /api/ai/combined only.
 *   cameras            → pulsing camera markers
 *   priorityVehicles   → red pulsing emergency markers
 *   congestion[]       → road polylines (real OSM geometry when present) coloured by load, animated flow
 * Views: 'global' = world overview, 'local' = fit to the camera cluster.
 */
(function (global) {
  'use strict';

  var LEAFLET_JS = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js';
  var LEAFLET_CSS = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css';
  var TILE_BASE = 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}';
  var TILE_LABELS = 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}';

  var loadPromise = null;
  var map = null;
  var layers = null;
  var currentView = 'local';
  var cameraCluster = null;
  var cameraBounds = null;
  var fittedOnce = false;

  function injectStyles() {
    if (document.getElementById('tmsCmdMapStyles')) return;
    var st = document.createElement('style');
    st.id = 'tmsCmdMapStyles';
    st.textContent =
      '.tms-cmdmap { width: 100%; height: 100%; background: #05080D; }' +
      '.tms-cmdmap .leaflet-top.leaflet-right { top: 3rem; right: 350px; }' +
      '.tms-cmdmap .leaflet-bar a { background: #101C2B; color: #F3F7FC; border-color: #163449; }' +
      '.tms-cmdmap .leaflet-bar a:hover { background: rgba(0,217,255,.12); color: #00D9FF; }' +
      '.tms-cmdmap .leaflet-control-attribution { background: rgba(5,8,13,.75); color: #6B8299; }' +
      '.tms-cmdmap .leaflet-control-attribution a { color: #91A4BB; }' +
      '.leaflet-tooltip.tms-cmdmap-tip { background: #101C2B; color: #F3F7FC; border: 1px solid #163449; border-radius: 8px; font: 500 .72rem Inter, system-ui, sans-serif; box-shadow: 0 6px 20px rgba(0,0,0,.5); }' +
      '.leaflet-tooltip.tms-cmdmap-tip::before { display: none; }' +
      '.tms-pulse { position: relative; width: 18px; height: 18px; }' +
      '.tms-pulse i { position: absolute; inset: 4px; border-radius: 50%; background: var(--c); box-shadow: 0 0 10px var(--c); }' +
      '.tms-pulse b { position: absolute; inset: 0; border-radius: 50%; border: 2px solid var(--c); animation: tms-cmd-ring var(--d, 1.6s) ease-out infinite; }' +
      '.tms-pulse b + b { animation-delay: calc(var(--d, 1.6s) / 2); }' +
      '@keyframes tms-cmd-ring { 0% { transform: scale(.6); opacity: .9 } 100% { transform: scale(3.2); opacity: 0 } }' +
      '.tms-flow { stroke-dasharray: 10 14; animation: tms-cmd-flow 1.6s linear infinite; }' +
      '@keyframes tms-cmd-flow { to { stroke-dashoffset: -24 } }' +
      '@media (prefers-reduced-motion: reduce) { .tms-pulse b, .tms-flow { animation: none } }';
    document.head.appendChild(st);
  }

  // Kept under the old name for compatibility: ensures Leaflet is available (loaded on demand).
  function loadGlobeLibrary() {
    if (global.L && global.L.map) return Promise.resolve(global.L);
    if (loadPromise) return loadPromise;
    loadPromise = new Promise(function (resolve, reject) {
      if (!document.querySelector('link[href="' + LEAFLET_CSS + '"]')) {
        var css = document.createElement('link');
        css.rel = 'stylesheet';
        css.href = LEAFLET_CSS;
        document.head.appendChild(css);
      }
      var script = document.createElement('script');
      script.src = LEAFLET_JS;
      script.async = true;
      script.onload = function () { if (global.L) resolve(global.L); else reject(new Error('Leaflet failed to initialize')); };
      script.onerror = function () { reject(new Error('Failed to load Leaflet')); };
      document.head.appendChild(script);
    });
    return loadPromise;
  }

  function congestionColor(level) {
    var l = Number(level) || 0;
    if (l >= 0.7) return '#FF4560';
    if (l >= 0.45) return '#FFB020';
    return '#00E69A';
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function computeClusterCenter(points) {
    if (!points || !points.length) return null;
    var sumLat = 0;
    var sumLng = 0;
    var n = 0;
    points.forEach(function (p) {
      if (p.lat != null && p.lng != null) {
        sumLat += Number(p.lat);
        sumLng += Number(p.lng);
        n++;
      }
    });
    if (!n) return null;
    return { lat: sumLat / n, lng: sumLng / n, count: n };
  }

  function pulseIcon(color, duration, size) {
    return L.divIcon({
      className: '',
      html: '<div class="tms-pulse" style="--c:' + color + ';--d:' + duration + 's;width:' + size + 'px;height:' + size + 'px"><b></b><b></b><i></i></div>',
      iconSize: [size, size],
      iconAnchor: [size / 2, size / 2],
    });
  }

  function initGlobe(container, options) {
    options = options || {};
    var el = typeof container === 'string' ? document.querySelector(container) : container;
    if (!el) return Promise.reject(new Error('Map container not found'));

    return loadGlobeLibrary().then(function () {
      injectStyles();
      el.innerHTML = '';
      el.classList.add('tms-cmdmap');
      map = L.map(el, { zoomControl: false, worldCopyJump: true, minZoom: 2, zoomSnap: 0.5 }).setView([20, 0], 2);
      // side panels cover the left/right edges; zoom buttons sit under the Global/Local/Cameras buttons
      L.control.zoom({ position: 'topright' }).addTo(map);
      L.tileLayer(TILE_BASE, { attribution: 'Tiles &copy; Esri &mdash; Esri, HERE, Garmin, &copy; OpenStreetMap contributors', maxNativeZoom: 16, maxZoom: 19 }).addTo(map);
      L.tileLayer(TILE_LABELS, { maxNativeZoom: 16, maxZoom: 19 }).addTo(map);
      layers = {
        roads: L.layerGroup().addTo(map),
        cameras: L.layerGroup().addTo(map),
        emergency: L.layerGroup().addTo(map),
        focus: L.layerGroup().addTo(map),
      };
      currentView = options.initialView || 'local';
      // keep the map sized correctly when the panel layout changes
      if (global.ResizeObserver) new ResizeObserver(function () { if (map) map.invalidateSize(); }).observe(el);
      if (options.onReady) options.onReady(map);
      return map;
    });
  }

  function updateGlobeData(payload) {
    if (!map) return;
    payload = payload || {};
    var cameras = (payload.cameras || []).filter(function (c) { return c.lat != null && c.lng != null && !isNaN(Number(c.lat)); });
    var combined = payload.combined || {};

    layers.cameras.clearLayers();
    cameras.forEach(function (cam, i) {
      L.marker([Number(cam.lat), Number(cam.lng)], { icon: pulseIcon('#00D9FF', 1.4 + (i % 3) * 0.25, 18), keyboard: false })
        .bindTooltip('<b>' + esc(cam.name || cam.id) + '</b><br>' + esc(cam.status || cam.sourceType || 'camera'), { className: 'tms-cmdmap-tip' })
        .addTo(layers.cameras);
    });

    if (combined.congestion) {
      layers.roads.clearLayers();
      combined.congestion.forEach(function (seg) {
        var pts = Array.isArray(seg.geometry) && seg.geometry.length > 1 ? seg.geometry
          : (seg.lat1 != null && seg.lat2 != null ? [[seg.lat1, seg.lng1], [seg.lat2, seg.lng2]] : null);
        if (!pts) return;
        var color = congestionColor(seg.level);
        var tip = '<b>' + esc(seg.name || seg.id) + '</b><br>' + esc(seg.congestionLevel || '') + ' · ' + Math.round((Number(seg.level) || 0) * 100) + '% load' +
          (seg.vehicleCount != null ? ' · ' + seg.vehicleCount + ' vehicles' : '');
        L.polyline(pts, { color: color, weight: 10, opacity: 0.16, interactive: false }).addTo(layers.roads);
        L.polyline(pts, { color: color, weight: 4, opacity: 0.95, className: 'tms-flow' }).bindTooltip(tip, { sticky: true, className: 'tms-cmdmap-tip' }).addTo(layers.roads);
      });
    }

    if (combined.priorityVehicles) {
      layers.emergency.clearLayers();
      combined.priorityVehicles.forEach(function (v) {
        if (v.lat == null || v.lng == null) return;
        L.marker([Number(v.lat), Number(v.lng)], { icon: pulseIcon('#FF4560', 0.9, 22), zIndexOffset: 500 })
          .bindTooltip(esc((v.type || 'Emergency') + (v.id ? ' · ' + v.id : '')), { className: 'tms-cmdmap-tip' })
          .addTo(layers.emergency);
      });
    }

    cameraCluster = computeClusterCenter(cameras);
    cameraBounds = cameras.length ? L.latLngBounds(cameras.map(function (c) { return [Number(c.lat), Number(c.lng)]; })) : null;
    if (currentView === 'local' && cameraBounds && !fittedOnce) {
      fittedOnce = true;
      applyView('local');
    }
  }

  function applyView(view) {
    if (!map) return;
    if (view === 'global' || !cameraBounds) {
      map.flyTo([20, 0], 2, { duration: 1.1 });
    } else {
      map.flyToBounds(cameraBounds.pad(0.35), { maxZoom: 15, duration: 1.1 });
    }
  }

  function setView(mode) {
    currentView = mode === 'global' ? 'global' : 'local';
    applyView(currentView);
  }

  function focusCameraCluster() {
    if (cameraBounds) {
      currentView = 'local';
      applyView('local');
    }
  }

  function focusPoint(lat, lng, zoom) {
    if (!map || lat == null || lng == null) return;
    currentView = 'local';
    // temporary cyan pulse at the focused point (removed after 6 s)
    var m = L.marker([Number(lat), Number(lng)], { icon: pulseIcon('#00D9FF', 1, 26), zIndexOffset: 800, interactive: false }).addTo(layers.focus);
    setTimeout(function () { if (layers) layers.focus.removeLayer(m); }, 6000);
    // callers used to pass a globe altitude (≈0.1); treat values < 3 as "close-up"
    var z = zoom == null || zoom < 3 ? 16 : zoom;
    map.flyTo([Number(lat), Number(lng)], z, { duration: 1.1 });
  }

  function destroyGlobe() {
    if (map) map.remove();
    map = null;
    layers = null;
    cameraCluster = null;
    cameraBounds = null;
    fittedOnce = false;
  }

  global.TMSGlobe = {
    loadGlobeLibrary: loadGlobeLibrary,
    initGlobe: initGlobe,
    updateGlobeData: updateGlobeData,
    setView: setView,
    focusCameraCluster: focusCameraCluster,
    focusPoint: focusPoint,
    destroyGlobe: destroyGlobe,
    computeClusterCenter: computeClusterCenter,
  };
})(typeof window !== 'undefined' ? window : globalThis);
