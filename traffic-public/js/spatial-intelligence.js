/**
 * Shared Spatial Intelligence Service (Phase 5)
 * Single source for Command Center + Digital Twin + Voice Ops.
 */
(function (global) {
  'use strict';

  var state = {
    cameras: [],
    combined: null,
    cameraHealth: {},
    gps: null,
    lastRefresh: null,
  };

  function haversineKm(lat1, lng1, lat2, lng2) {
    var R = 6371;
    var dLat = (lat2 - lat1) * Math.PI / 180;
    var dLng = (lng2 - lng1) * Math.PI / 180;
    var a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
      Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function segMidpoint(seg) {
    return {
      lat: (Number(seg.lat1) + Number(seg.lat2 || seg.lat1)) / 2,
      lng: (Number(seg.lng1) + Number(seg.lng2 || seg.lng1)) / 2,
    };
  }

  function junctionPoint(junctionId) {
    var cam = state.cameras.find(function (c) { return c.id === junctionId; });
    if (cam) return { lat: Number(cam.lat), lng: Number(cam.lng), id: junctionId, name: cam.name };
    return null;
  }

  function inBounds(lat, lng, bounds) {
    if (!bounds) return true;
    return lat >= bounds.south && lat <= bounds.north && lng >= bounds.west && lng <= bounds.east;
  }

  function refresh(options) {
    options = options || {};
    return Promise.all([
      global.TMSApi.cameras(),
      global.TMSApi.ai.combined(),
    ]).then(function (results) {
      var camRes = results[0];
      var combRes = results[1];
      if (camRes.ok && camRes.data) state.cameras = camRes.data.cameras || [];
      if (combRes.ok && combRes.data) state.combined = combRes.data;
      state.lastRefresh = Date.now();
      if (options.probeHealth !== false && global.TMSObservability) {
        return global.TMSObservability.probeHealth().then(function (h) {
          var types = { cctv: h.flask, lane: h.flask, satellite: h.flask };
          var FEED = { cam1: 'cctv', cam2: 'lane', cam3: 'satellite', cam4: 'cctv', cam5: 'lane', cam6: 'satellite' };
          state.cameras.forEach(function (cam) {
            var ft = FEED[cam.id] || 'cctv';
            state.cameraHealth[cam.id] = types[ft] ? 'online' : 'offline';
          });
          return getState();
        });
      }
      return getState();
    });
  }

  function setGps(pos) {
    if (!pos || pos.lat == null) { state.gps = null; return null; }
    state.gps = { lat: Number(pos.lat), lng: Number(pos.lng), accuracy: pos.accuracy };
    return state.gps;
  }

  function acquireGps(options) {
    if (!global.TMSGeo) return Promise.reject(new Error('Geolocation unavailable'));
    return global.TMSGeo.getGpsPosition(options).then(function (pos) {
      return setGps(pos);
    });
  }

  function getState() {
    return {
      cameras: state.cameras.slice(),
      combined: state.combined,
      cameraHealth: Object.assign({}, state.cameraHealth),
      gps: state.gps,
      lastRefresh: state.lastRefresh,
    };
  }

  function rankByDistance(origin, items, getPoint) {
    if (!origin || origin.lat == null) return [];
    return items.map(function (item) {
      var p = getPoint(item);
      if (!p || p.lat == null) return null;
      return {
        item: item,
        lat: p.lat,
        lng: p.lng,
        distanceKm: haversineKm(origin.lat, origin.lng, p.lat, p.lng),
        label: p.label || p.name || p.id || '',
        id: p.id || item.id,
      };
    }).filter(Boolean).sort(function (a, b) { return a.distanceKm - b.distanceKm; });
  }

  function getNearestCamera(origin, maxKm) {
    var ranked = rankByDistance(origin || state.gps, state.cameras, function (c) {
      return { lat: Number(c.lat), lng: Number(c.lng), name: c.name, id: c.id };
    });
    if (maxKm != null) ranked = ranked.filter(function (r) { return r.distanceKm <= maxKm; });
    return ranked[0] || null;
  }

  function getCamerasNear(origin, limit, maxKm) {
    limit = limit || 5;
    maxKm = maxKm == null ? 50 : maxKm;
    return rankByDistance(origin || state.gps, state.cameras, function (c) {
      return { lat: Number(c.lat), lng: Number(c.lng), name: c.name, id: c.id };
    }).filter(function (r) { return r.distanceKm <= maxKm; }).slice(0, limit);
  }

  function getCongestionSegments(bounds) {
    var segs = (state.combined && state.combined.congestion) || [];
    return segs.filter(function (s) {
      if (s.lat1 == null) return false;
      var mid = segMidpoint(s);
      return inBounds(mid.lat, mid.lng, bounds);
    });
  }

  function getNearestCongestion(origin, maxKm) {
    var ranked = rankByDistance(origin || state.gps, getCongestionSegments(null), function (s) {
      var mid = segMidpoint(s);
      return { lat: mid.lat, lng: mid.lng, name: s.name || s.id, id: s.id, level: s.level };
    });
    if (maxKm != null) ranked = ranked.filter(function (r) { return r.distanceKm <= maxKm; });
    return ranked[0] || null;
  }

  function getCongestionNear(origin, limit, maxKm) {
    return rankByDistance(origin || state.gps, getCongestionSegments(null), function (s) {
      var mid = segMidpoint(s);
      return { lat: mid.lat, lng: mid.lng, name: s.name || s.id, id: s.id, level: s.level };
    }).filter(function (r) { return r.distanceKm <= (maxKm || 50); }).slice(0, limit || 5);
  }

  function getEmergencies(bounds) {
    var list = (state.combined && state.combined.priorityVehicles) || [];
    return list.filter(function (v) {
      if (v.lat == null) return false;
      return inBounds(Number(v.lat), Number(v.lng), bounds);
    });
  }

  function getNearestEmergency(origin, maxKm) {
    var ranked = rankByDistance(origin || state.gps, getEmergencies(null), function (v) {
      return { lat: Number(v.lat), lng: Number(v.lng), name: v.type, id: v.id };
    });
    if (maxKm != null) ranked = ranked.filter(function (r) { return r.distanceKm <= maxKm; });
    return ranked[0] || null;
  }

  function getEmergenciesNear(origin, limit, maxKm) {
    return rankByDistance(origin || state.gps, getEmergencies(null), function (v) {
      return { lat: Number(v.lat), lng: Number(v.lng), name: v.type, id: v.id };
    }).filter(function (r) { return r.distanceKm <= (maxKm || 50); }).slice(0, limit || 5);
  }

  function getNearestJunction(origin, maxKm) {
    var ranked = rankByDistance(origin || state.gps, (state.combined && state.combined.lanes) || [], function (j) {
      var p = junctionPoint(j.junctionId);
      if (!p) return null;
      return { lat: p.lat, lng: p.lng, name: j.name || j.junctionId, id: j.junctionId };
    });
    if (maxKm != null) ranked = ranked.filter(function (r) { return r.distanceKm <= maxKm; });
    return ranked[0] || null;
  }

  function getNearbyIntelligence(origin) {
    origin = origin || state.gps;
    if (!origin) return null;
    return {
      gps: origin,
      nearestCamera: getNearestCamera(origin),
      nearestCongestion: getNearestCongestion(origin),
      nearestEmergency: getNearestEmergency(origin),
      nearestJunction: getNearestJunction(origin),
    };
  }

  function boundsFromLeaflet(map) {
    if (!map || !map.getBounds) return null;
    var b = map.getBounds();
    return { north: b.getNorth(), south: b.getSouth(), east: b.getEast(), west: b.getWest() };
  }

  /** Only entities inside visible bounds — no global S2 grid */
  function buildVisibleRegionCells(bounds, level) {
    if (!bounds || !global.TMSS2) return Promise.resolve([]);
    level = level == null ? global.TMSS2.DEFAULT_LEVEL : level;
    var cams = state.cameras.filter(function (c) {
      return inBounds(Number(c.lat), Number(c.lng), bounds);
    });
    var segs = getCongestionSegments(bounds);
    var emergencies = getEmergencies(bounds);
    return global.TMSS2.buildCellOverlay(cams, segs, level, emergencies);
  }

  function boundsAroundPoint(lat, lng, radiusKm) {
    radiusKm = radiusKm || 5;
    var latDelta = radiusKm / 111;
    var lngDelta = radiusKm / (111 * Math.cos(lat * Math.PI / 180) || 1);
    return {
      north: lat + latDelta,
      south: lat - latDelta,
      east: lng + lngDelta,
      west: lng - lngDelta,
    };
  }

  function buildClusters(bounds) {
    return {
      cameras: state.cameras.filter(function (c) {
        return inBounds(Number(c.lat), Number(c.lng), bounds);
      }),
      congestion: getCongestionSegments(bounds),
      emergencies: getEmergencies(bounds),
    };
  }

  function entityFromCamera(cam) {
    return {
      type: 'camera',
      id: cam.id || (cam.item && cam.item.id),
      lat: cam.lat,
      lng: cam.lng,
      label: cam.label || (cam.item && cam.item.name) || cam.name,
      distanceKm: cam.distanceKm,
    };
  }

  function entityFromCongestion(r) {
    return {
      type: 'congestion',
      id: r.id || (r.item && r.item.id),
      lat: r.lat,
      lng: r.lng,
      label: r.label || r.name,
      distanceKm: r.distanceKm,
      level: r.level || (r.item && r.item.level),
    };
  }

  function entityFromEmergency(r) {
    return {
      type: 'emergency',
      id: r.id || (r.item && r.item.id),
      lat: r.lat,
      lng: r.lng,
      label: r.label || r.name,
      distanceKm: r.distanceKm,
    };
  }

  function entityFromJunction(r) {
    return {
      type: 'junction',
      id: r.id,
      lat: r.lat,
      lng: r.lng,
      label: r.label,
      distanceKm: r.distanceKm,
    };
  }

  global.TMSSpatial = {
    refresh: refresh,
    setGps: setGps,
    acquireGps: acquireGps,
    getState: getState,
    haversineKm: haversineKm,
    getNearestCamera: getNearestCamera,
    getCamerasNear: getCamerasNear,
    getNearestCongestion: getNearestCongestion,
    getCongestionNear: getCongestionNear,
    getNearestEmergency: getNearestEmergency,
    getEmergenciesNear: getEmergenciesNear,
    getNearestJunction: getNearestJunction,
    getNearbyIntelligence: getNearbyIntelligence,
    buildVisibleRegionCells: buildVisibleRegionCells,
    buildClusters: buildClusters,
    boundsAroundPoint: boundsAroundPoint,
    boundsFromLeaflet: boundsFromLeaflet,
    inBounds: inBounds,
    entityFromCamera: entityFromCamera,
    entityFromCongestion: entityFromCongestion,
    entityFromEmergency: entityFromEmergency,
    entityFromJunction: entityFromJunction,
    segMidpoint: segMidpoint,
  };
})(typeof window !== 'undefined' ? window : globalThis);
