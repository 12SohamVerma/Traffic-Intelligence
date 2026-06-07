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

  /**
   * Build S2 cell aggregates from cameras + congestion segments.
   * @returns {Promise<Array<{cellId,corners,center,cameraCount,cameraIds,congestionLevel,congestionLabel}>>}
   */
  function buildCellOverlay(cameras, congestionSegments, level) {
    return loadS2Library().then(function () {
      var cellMap = Object.create(null);

      (cameras || []).forEach(function (cam) {
        if (cam.lat == null || cam.lng == null) return;
        var cellId = latLngToCellId(cam.lat, cam.lng, level);
        if (!cellId) return;
        if (!cellMap[cellId]) {
          cellMap[cellId] = {
            cellId: cellId,
            corners: cellIdToCorners(cellId),
            center: cellIdToCenter(cellId),
            cameraCount: 0,
            cameraIds: [],
            congestionLevels: [],
          };
        }
        cellMap[cellId].cameraCount++;
        cellMap[cellId].cameraIds.push(cam.id);
      });

      (congestionSegments || []).forEach(function (seg) {
        if (seg.lat1 == null || seg.lng1 == null) return;
        var midLat = (Number(seg.lat1) + Number(seg.lat2 || seg.lat1)) / 2;
        var midLng = (Number(seg.lng1) + Number(seg.lng2 || seg.lng1)) / 2;
        var cellId = latLngToCellId(midLat, midLng, level);
        if (!cellId || !cellMap[cellId]) return;
        cellMap[cellId].congestionLevels.push(Number(seg.level) || 0);
      });

      return Object.keys(cellMap).map(function (id) {
        var c = cellMap[id];
        var maxLevel = c.congestionLevels.length
          ? Math.max.apply(null, c.congestionLevels)
          : null;
        var label = maxLevel == null ? 'unknown' : maxLevel >= 0.7 ? 'high' : maxLevel >= 0.45 ? 'medium' : 'low';
        return {
          cellId: c.cellId,
          corners: c.corners,
          center: c.center,
          cameraCount: c.cameraCount,
          cameraIds: c.cameraIds,
          congestionLevel: maxLevel,
          congestionLabel: label,
        };
      });
    });
  }

  function congestionColor(level) {
    if (level == null) return '#94A3B8';
    if (level >= 0.7) return '#EF4444';
    if (level >= 0.45) return '#F59E0B';
    return '#10B981';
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
