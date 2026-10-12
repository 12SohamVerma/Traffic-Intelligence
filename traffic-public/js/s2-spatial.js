/**
 * S2 Spatial Intelligence (Phase 3)
 * Lazy-loaded s2-geometry — no backend dependency.
 */
(function (global) {
  'use strict';

  var S2_MODULE = null;
  var loadPromise = null;
  var DEFAULT_LEVEL = 14;

  function loadS2Library() {
    if (S2_MODULE) return Promise.resolve(S2_MODULE);
    if (loadPromise) return loadPromise;

    loadPromise = import('https://esm.sh/s2-geometry@1.2.10')
      .then(function (mod) {
        S2_MODULE = mod.S2 || (mod.default && mod.default.S2) || mod.default;
        if (!S2_MODULE || !S2_MODULE.latLngToKey) {
          throw new Error('S2 library failed to initialize');
        }
        return S2_MODULE;
      })
      .catch(function (err) {
        loadPromise = null;
        throw err;
      });
    return loadPromise;
  }

  function latLngToCellId(lat, lng, level) {
    level = level == null ? DEFAULT_LEVEL : level;
    if (!S2_MODULE) return null;
    try {
      return S2_MODULE.latLngToKey(Number(lat), Number(lng), level);
    } catch (_) {
      return null;
    }
  }

  function cellIdToCorners(cellId) {
    if (!S2_MODULE || !cellId) return [];
    try {
      var pts = S2_MODULE.keyToCornerPoints(cellId) || [];
      return pts.map(function (p) {
        return [Number(p.lat), Number(p.lng)];
      });
    } catch (_) {
      return [];
    }
  }

  function cellIdToCenter(cellId) {
    if (!S2_MODULE || !cellId) return null;
    try {
      var c = S2_MODULE.keyToLatLng(cellId);
      return c ? { lat: Number(c.lat), lng: Number(c.lng) } : null;
    } catch (_) {
      return null;
    }
  }

  function finalizeCell(c) {
    var maxLevel = c.congestionLevels.length
      ? Math.max.apply(null, c.congestionLevels)
      : null;
    var label = maxLevel == null ? 'unknown' : maxLevel >= 0.7 ? 'high' : maxLevel >= 0.45 ? 'medium' : 'low';
    var population = (c.cameraCount || 0) + (c.emergencyCount || 0);
    return {
      cellId: c.cellId,
      corners: c.corners,
      center: c.center,
      cameraCount: c.cameraCount,
      cameraIds: c.cameraIds,
      emergencyCount: c.emergencyCount || 0,
      cellPopulation: population,
      congestionLevel: maxLevel,
      congestionLabel: label,
      congestionDensity: maxLevel != null ? Math.round(maxLevel * 100) : null,
    };
  }

  /**
   * Build S2 cell aggregates from cameras + congestion + optional emergencies.
   * Only aggregates supplied entities — never generates a global grid.
   */
  function buildCellOverlay(cameras, congestionSegments, level, emergencies) {
    return loadS2Library().then(function () {
      var cellMap = Object.create(null);

      function ensureCell(cellId) {
        if (!cellId) return null;
        if (!cellMap[cellId]) {
          cellMap[cellId] = {
            cellId: cellId,
            corners: cellIdToCorners(cellId),
            center: cellIdToCenter(cellId),
            cameraCount: 0,
            cameraIds: [],
            emergencyCount: 0,
            congestionLevels: [],
          };
        }
        return cellMap[cellId];
      }

      (cameras || []).forEach(function (cam) {
        if (cam.lat == null || cam.lng == null) return;
        var cell = ensureCell(latLngToCellId(cam.lat, cam.lng, level));
        if (!cell) return;
        cell.cameraCount++;
        cell.cameraIds.push(cam.id);
      });

      (congestionSegments || []).forEach(function (seg) {
        if (seg.lat1 == null || seg.lng1 == null) return;
        var midLat = (Number(seg.lat1) + Number(seg.lat2 || seg.lat1)) / 2;
        var midLng = (Number(seg.lng1) + Number(seg.lng2 || seg.lng1)) / 2;
        var cell = ensureCell(latLngToCellId(midLat, midLng, level));
        if (!cell) return;
        cell.congestionLevels.push(Number(seg.level) || 0);
      });

      (emergencies || []).forEach(function (v) {
        if (v.lat == null) return;
        var cell = ensureCell(latLngToCellId(v.lat, v.lng, level));
        if (!cell) return;
        cell.emergencyCount++;
      });

      return Object.keys(cellMap).map(function (id) {
        return finalizeCell(cellMap[id]);
      });
    });
  }

  function congestionColor(level) {
    if (level == null) return '#91A4BB';
    if (level >= 0.7) return '#FF4560';
    if (level >= 0.45) return '#FFB020';
    return '#00E69A';
  }

  global.TMSS2 = {
    loadS2Library: loadS2Library,
    latLngToCellId: function (lat, lng, level) {
      return loadS2Library().then(function () {
        return latLngToCellId(lat, lng, level);
      });
    },
    cellIdToCorners: cellIdToCorners,
    buildCellOverlay: buildCellOverlay,
    congestionColor: congestionColor,
    DEFAULT_LEVEL: DEFAULT_LEVEL,
  };
})(typeof window !== 'undefined' ? window : globalThis);
