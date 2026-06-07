/**
 * Dynamic location configuration (Phase 1)
 * No hardcoded city names or coordinates.
 *
 * Priority:
 *   1. city-config.json (deploy-time override)
 *   2. Centroid of /api/cameras
 *   3. navigator.geolocation (user GPS)
 *   4. null — caller shows empty state
 */
(function (global) {
  'use strict';

  var CONFIG_PATH = '/public/config/city-config.json';
  var cachedConfig = null;
  var cachedCenter = null;
  var cachedLabel = null;

  function loadConfig() {
    if (cachedConfig !== null) {
      return Promise.resolve(cachedConfig);
    }
    return fetch(CONFIG_PATH, { cache: 'no-store' })
      .then(function (res) {
        if (!res.ok) return {};
        return res.json();
      })
      .catch(function () { return {}; })
      .then(function (cfg) {
        cachedConfig = cfg || {};
        return cachedConfig;
      });
  }

  function computeCentroid(cameras) {
    if (!cameras || !cameras.length) return null;
    var sumLat = 0;
    var sumLng = 0;
    var count = 0;
    cameras.forEach(function (cam) {
      if (cam.lat != null && cam.lng != null) {
        sumLat += Number(cam.lat);
        sumLng += Number(cam.lng);
        count++;
      }
    });
    if (!count) return null;
    return { lat: sumLat / count, lng: sumLng / count, source: 'cameras' };
  }

  function getGpsPosition(options) {
    options = options || {};
    return new Promise(function (resolve, reject) {
      if (!navigator.geolocation) {
        reject(new Error('Geolocation is not supported by this browser.'));
        return;
      }
      navigator.geolocation.getCurrentPosition(
        function (pos) {
          resolve({
            lat: pos.coords.latitude,
            lng: pos.coords.longitude,
            accuracy: pos.coords.accuracy,
            source: 'gps',
          });
        },
        function (err) {
          reject(err);
        },
        {
          enableHighAccuracy: options.highAccuracy !== false,
          timeout: options.timeout || 10000,
          maximumAge: options.maximumAge || 60000,
        }
      );
    });
  }

  /**
   * Resolve map/globe center without hardcoded fallbacks.
   * @returns {Promise<{lat,lng,source,label}|null>}
   */
  function resolveCenter(options) {
    options = options || {};
    if (cachedCenter && !options.forceRefresh) {
      return Promise.resolve({
        lat: cachedCenter.lat,
        lng: cachedCenter.lng,
        source: cachedCenter.source,
        label: cachedLabel,
      });
    }

    return loadConfig().then(function (cfg) {
      if (cfg.center && cfg.center.lat != null && cfg.center.lng != null) {
        cachedCenter = { lat: cfg.center.lat, lng: cfg.center.lng, source: 'config' };
        cachedLabel = cfg.label || null;
        return { lat: cachedCenter.lat, lng: cachedCenter.lng, source: 'config', label: cachedLabel };
      }

      var api = global.TMSApi;
      if (!api || !api.cameras) return tryGpsOrNull(options);

      return api.cameras().then(function (res) {
        var cameras = (res.data && res.data.cameras) || [];
        var centroid = computeCentroid(cameras);
        if (centroid) {
          cachedCenter = centroid;
          cachedLabel = cfg.label || null;
          return { lat: centroid.lat, lng: centroid.lng, source: 'cameras', label: cachedLabel };
        }
        return tryGpsOrNull(options);
      }).catch(function () {
        return tryGpsOrNull(options);
      });
    });
  }

  function tryGpsOrNull(options) {
    if (options.skipGps) return Promise.resolve(null);
    return getGpsPosition(options)
      .then(function (pos) {
        cachedCenter = pos;
        return { lat: pos.lat, lng: pos.lng, source: 'gps', label: cachedLabel, accuracy: pos.accuracy };
      })
      .catch(function () {
        return null;
      });
  }

  function getLabel() {
    return cachedLabel || null;
  }

  function clearCache() {
    cachedConfig = null;
    cachedCenter = null;
    cachedLabel = null;
  }

  /** Globe views: global vs local city operations scale */
  var GLOBE_VIEWS = {
    global: { lat: 20, lng: 0, altitude: 2.5 },
    local:  { altitude: 0.15, /* lat/lng set from resolveCenter */ },
  };

  function getGlobeView(mode, center) {
    if (mode === 'global') {
      return { lat: GLOBE_VIEWS.global.lat, lng: GLOBE_VIEWS.global.lng, altitude: GLOBE_VIEWS.global.altitude };
    }
    if (center && center.lat != null && center.lng != null) {
      return { lat: center.lat, lng: center.lng, altitude: GLOBE_VIEWS.local.altitude };
    }
    return null;
  }

  global.TMSGeo = {
    loadConfig: loadConfig,
    resolveCenter: resolveCenter,
    getGpsPosition: getGpsPosition,
    computeCentroid: computeCentroid,
    getLabel: getLabel,
    clearCache: clearCache,
    getGlobeView: getGlobeView,
    GLOBE_VIEWS: GLOBE_VIEWS,
  };
})(typeof window !== 'undefined' ? window : globalThis);
