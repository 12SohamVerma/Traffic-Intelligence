/**
 * Globe.gl command center module (Phase 2)
 * Lazy-loads Globe.gl. No fake markers, arcs, or routes.
 * Data sources: /api/cameras, /api/ai/combined only.
 */
(function (global) {
  'use strict';

  var GLOBE_CDN = 'https://cdn.jsdelivr.net/npm/globe.gl@2.33.0/dist/globe.gl.min.js';
  // Dark Earth texture matches the application theme (blue-marble was near-white when zoomed to city level)
  var EARTH_IMG = 'https://unpkg.com/three-globe/example/img/earth-dark.jpg';
  var BUMP_IMG = 'https://unpkg.com/three-globe/example/img/earth-topology.png';
  var SKY_IMG = 'https://unpkg.com/three-globe/example/img/night-sky.png';

  var loadPromise = null;
  var globeInstance = null;
  var currentView = 'local';
  var cameraCluster = null;

  function loadGlobeLibrary() {
    if (global.Globe) return Promise.resolve(global.Globe);
    if (loadPromise) return loadPromise;
    loadPromise = new Promise(function (resolve, reject) {
      var script = document.createElement('script');
      script.src = GLOBE_CDN;
      script.async = true;
      script.onload = function () {
        if (global.Globe) resolve(global.Globe);
        else reject(new Error('Globe.gl failed to initialize'));
      };
      script.onerror = function () { reject(new Error('Failed to load Globe.gl')); };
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

  function buildCameraPoints(cameras) {
    if (!cameras || !cameras.length) return [];
    return cameras.map(function (cam) {
      return {
        lat: Number(cam.lat),
        lng: Number(cam.lng),
        size: 0.35,
        color: '#0F72D9',
        label: cam.name || cam.id,
        type: 'camera',
      };
    }).filter(function (p) { return !isNaN(p.lat) && !isNaN(p.lng); });
  }

  function buildEmergencyPoints(priorityVehicles) {
    if (!priorityVehicles || !priorityVehicles.length) return [];
    return priorityVehicles.map(function (v) {
      return {
        lat: Number(v.lat),
        lng: Number(v.lng),
        size: 0.55,
        color: '#FF4560',
        label: (v.type || 'Emergency') + (v.id ? ' · ' + v.id : ''),
        type: 'emergency',
      };
    }).filter(function (p) { return !isNaN(p.lat) && !isNaN(p.lng); });
  }

  function buildCongestionArcs(segments) {
    if (!segments || !segments.length) return [];
    return segments.map(function (seg) {
      if (seg.lat1 == null || seg.lng1 == null || seg.lat2 == null || seg.lng2 == null) return null;
      return {
        startLat: Number(seg.lat1),
        startLng: Number(seg.lng1),
        endLat: Number(seg.lat2),
        endLng: Number(seg.lng2),
        color: congestionColor(seg.level),
        label: seg.name || seg.id,
        stroke: 0.4 + (Number(seg.level) || 0) * 0.8,
      };
    }).filter(Boolean);
  }

  function applyPointOfView(view, center) {
    if (!globeInstance) return;
    var pov;
    if (view === 'global') {
      pov = { lat: 20, lng: 0, altitude: 2.4 };
    } else if (center && center.lat != null && center.lng != null) {
      pov = { lat: center.lat, lng: center.lng, altitude: 0.18 };
    } else {
      pov = { lat: 20, lng: 0, altitude: 2.4 };
    }
    globeInstance.pointOfView(pov, 1200);
  }

  function initGlobe(container, options) {
    options = options || {};
    var el = typeof container === 'string' ? document.querySelector(container) : container;
    if (!el) return Promise.reject(new Error('Globe container not found'));

    return loadGlobeLibrary().then(function (Globe) {
      el.innerHTML = '';
      var world = Globe()
        .globeImageUrl(EARTH_IMG)
        .bumpImageUrl(BUMP_IMG)
        .backgroundImageUrl(SKY_IMG)
        .showAtmosphere(true)
        .atmosphereColor('#168BFF')
        .atmosphereAltitude(0.15)
        .pointsData([])
        .pointAltitude(0.02)
        .pointRadius('size')
        .pointColor('color')
        .pointLabel(function (d) { return d.label || ''; })
        .arcsData([])
        .arcColor('color')
        .arcStroke('stroke')
        .arcAltitude(0.15)
        .arcDashLength(0.4)
        .arcDashGap(0.2)
        .arcDashAnimateTime(3000)
        .ringsData([])
        .ringColor(function (r) { return r.color; })
        .ringMaxRadius(function (r) { return r.maxRadius; })
        .ringPropagationSpeed(function (r) { return r.propagationSpeed; })
        .ringRepeatPeriod(function (r) { return r.repeatPeriod; })
        (el);

      globeInstance = world;
      currentView = options.initialView || 'local';

      var controls = world.controls();
      if (controls) {
        controls.autoRotate = true;
        controls.autoRotateSpeed = 0.5;
        controls.enableZoom = true;
      }

      if (options.onReady) options.onReady(world);
      return world;
    });
  }

  function buildGlowRings(cameras, priorityVehicles) {
    var rings = [];
    (cameras || []).forEach(function (cam, idx) {
      rings.push({
        lat: Number(cam.lat),
        lng: Number(cam.lng),
        color: '#168BFF',
        maxRadius: 1.2 + (idx % 4) * 0.15,
        propagationSpeed: 0.8 + ((idx % 3) * 0.2),
        repeatPeriod: 1300 + ((idx % 3) * 180)
      });
    });
    (priorityVehicles || []).forEach(function (v, idx) {
      rings.push({
        lat: Number(v.lat),
        lng: Number(v.lng),
        color: '#FF4560',
        maxRadius: 2.8 + (idx % 2) * 0.6,
        propagationSpeed: 2.2 + ((idx % 2) * 0.4),
        repeatPeriod: 900
      });
    });
    return rings;
  }

  function updateGlobeData(payload) {
    if (!globeInstance) return;
    payload = payload || {};

    var cameras = payload.cameras || [];
    var combined = payload.combined || {};
    var cameraPoints = buildCameraPoints(cameras);
    var emergencyPoints = buildEmergencyPoints(combined.priorityVehicles);
    var arcs = buildCongestionArcs(combined.congestion);
    var rings = buildGlowRings(cameras, combined.priorityVehicles);

    cameraCluster = computeClusterCenter(cameras);
    var allPoints = cameraPoints.concat(emergencyPoints);

    globeInstance
      .pointsData(allPoints)
      .arcsData(arcs)
      .ringsData(rings);

    if (currentView === 'local' && cameraCluster) {
      applyPointOfView('local', cameraCluster);
    }
  }

  function setView(mode) {
    currentView = mode === 'global' ? 'global' : 'local';
    if (currentView === 'global') {
      applyPointOfView('global');
    } else {
      applyPointOfView('local', cameraCluster);
    }
  }

  function focusCameraCluster() {
    if (cameraCluster) {
      currentView = 'local';
      applyPointOfView('local', cameraCluster);
    }
  }

  function focusPoint(lat, lng, altitude) {
    if (!globeInstance || lat == null || lng == null) return;
    currentView = 'local';
    
    // Add a temporary glowing cyan pulse ring at the focused point
    var currentRings = globeInstance.ringsData() || [];
    var newRing = {
      lat: Number(lat),
      lng: Number(lng),
      color: '#00D9FF',
      maxRadius: 3.0,
      propagationSpeed: 1.5,
      repeatPeriod: 1000
    };
    
    globeInstance.ringsData(currentRings.concat([newRing]));
    
    // Clean up the temporary ring after 6 seconds
    setTimeout(function () {
      if (globeInstance) {
        var rings = globeInstance.ringsData() || [];
        var filtered = rings.filter(function (r) {
          return !(r.lat === newRing.lat && r.lng === newRing.lng && r.color === '#00D9FF');
        });
        globeInstance.ringsData(filtered);
      }
    }, 6000);

    globeInstance.pointOfView({
      lat: Number(lat),
      lng: Number(lng),
      altitude: altitude == null ? 0.12 : altitude,
    }, 1200);
  }

  function destroyGlobe() {
    globeInstance = null;
    cameraCluster = null;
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
