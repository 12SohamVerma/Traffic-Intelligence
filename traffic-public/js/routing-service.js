/**
 * Shared GPS routing service (routing restore)
 * OSRM via backend /api/route/:profile — no fabricated coordinates or paths.
 */
(function (global) {
  'use strict';

  var OSRM_PUBLIC = 'https://router.project-osrm.org/route/v1/driving';

  function parseCoords(str) {
    var nums = String(str || '').split(/[\s,]+/).map(Number).filter(function (n) { return !isNaN(n); });
    return nums.length >= 2 ? { lat: nums[0], lng: nums[1] } : null;
  }

  function formatCoordPair(point) {
    if (!point || point.lat == null) return '';
    return point.lat.toFixed(5) + ', ' + point.lng.toFixed(5);
  }

  function acquireGps(options) {
    if (global.TMSGeo && TMSGeo.getGpsPosition) {
      return TMSGeo.getGpsPosition(options).then(function (pos) {
        return { lat: pos.lat, lng: pos.lng, accuracy: pos.accuracy };
      });
    }
    return new Promise(function (resolve, reject) {
      if (!navigator.geolocation) {
        reject(new Error('GPS not supported by this browser.'));
        return;
      }
      navigator.geolocation.getCurrentPosition(
        function (pos) {
          resolve({
            lat: pos.coords.latitude,
            lng: pos.coords.longitude,
            accuracy: pos.coords.accuracy,
          });
        },
        function (err) { reject(err); },
        { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 }
      );
    });
  }

  function userMarkerIcon() {
    return L.divIcon({
      className: 'tms-route-user-marker',
      html: '<div class="tms-route-user-dot"></div>',
      iconSize: [20, 20],
      iconAnchor: [10, 10],
    });
  }

  function placeUserMarker(map, userMarkerRef, latlng) {
    if (!map || !latlng) return null;
    var lat = Array.isArray(latlng) ? latlng[0] : latlng.lat;
    var lng = Array.isArray(latlng) ? latlng[1] : latlng.lng;
    var marker;
    if (userMarkerRef && userMarkerRef.setLatLng) {
      marker = userMarkerRef;
      marker.setLatLng([lat, lng]);
    } else {
      marker = L.marker([lat, lng], { icon: userMarkerIcon() }).addTo(map);
    }
    return marker;
  }

  function ensureRouteLayer(map, routeLayerRef) {
    if (routeLayerRef && routeLayerRef.clearLayers) return routeLayerRef;
    if (!map) return null;
    return L.layerGroup().addTo(map);
  }

  function coordsFromGeometry(geometry) {
    if (!geometry || !geometry.coordinates) return [];
    return geometry.coordinates.map(function (c) { return [c[1], c[0]]; });
  }

  function fetchRoute(from, to, profile) {
    profile = profile || 'driving';
    if (!from || !to || from.lat == null || to.lat == null) {
      return Promise.reject(new Error('Valid from/to coordinates required.'));
    }

    if (global.TMSApi && TMSApi.route && TMSApi.route.profile) {
      var fromQ = from.lng + ',' + from.lat;
      var toQ = to.lng + ',' + to.lat;
      return TMSApi.route.profile(profile, fromQ, toQ).then(function (res) {
        if (res.ok && res.data && res.data.geometry) {
          return {
            geometry: res.data.geometry,
            distanceKm: Number(res.data.distance_km),
            durationMin: Number(res.data.duration_min),
            profile: res.data.profile || profile,
            source: 'api',
          };
        }
        return fetchOsrmDirect(from, to);
      }).catch(function () {
        return fetchOsrmDirect(from, to);
      });
    }
    return fetchOsrmDirect(from, to);
  }

  function fetchOsrmDirect(from, to) {
    var url = OSRM_PUBLIC + '/' + from.lng + ',' + from.lat + ';' + to.lng + ',' + to.lat +
      '?overview=full&geometries=geojson';
    return fetch(url).then(function (r) { return r.json(); }).then(function (data) {
      if (data.code !== 'Ok' || !data.routes || !data.routes[0]) {
        throw new Error('Route not found or routing service unavailable.');
      }
      var route = data.routes[0];
      return {
        geometry: route.geometry,
        distanceKm: route.distance / 1000,
        durationMin: Math.round(route.duration / 60),
        profile: 'driving',
        source: 'osrm',
      };
    });
  }

  function drawRoute(map, routeLayer, routeResult, options) {
    options = options || {};
    if (!map || !routeLayer || !routeResult) return null;
    routeLayer.clearLayers();
    var coords = coordsFromGeometry(routeResult.geometry);
    if (!coords.length) return null;
    var line = L.polyline(coords, {
      color: options.color || '#00E69A',
      weight: options.weight || 5,
      opacity: options.opacity || 0.9,
    });
    routeLayer.addLayer(line);
    if (options.fitBounds !== false) {
      map.fitBounds(line.getBounds(), { padding: [30, 30] });
    }
    return line;
  }

  function clearRoute(routeLayer) {
    if (routeLayer && routeLayer.clearLayers) routeLayer.clearLayers();
  }

  function formatSummary(routeResult) {
    if (!routeResult) return '';
    var km = routeResult.distanceKm != null ? Number(routeResult.distanceKm).toFixed(1) : '—';
    var min = routeResult.durationMin != null ? routeResult.durationMin : '—';
    return km + ' km · ~' + min + ' min';
  }

  function routeBetween(map, routeLayer, from, to, options) {
    return fetchRoute(from, to, options && options.profile).then(function (result) {
      drawRoute(map, routeLayer, result, options);
      return result;
    });
  }

  function routeFromGps(map, routeLayer, userMarkerRef, to, options) {
    return acquireGps(options).then(function (gps) {
      var marker = placeUserMarker(map, userMarkerRef, gps);
      return routeBetween(map, routeLayer, gps, to, options).then(function (result) {
        return { route: result, gps: gps, userMarker: marker };
      });
    });
  }

  global.TMSRouting = {
    parseCoords: parseCoords,
    formatCoordPair: formatCoordPair,
    acquireGps: acquireGps,
    placeUserMarker: placeUserMarker,
    userMarkerIcon: userMarkerIcon,
    ensureRouteLayer: ensureRouteLayer,
    fetchRoute: fetchRoute,
    drawRoute: drawRoute,
    clearRoute: clearRoute,
    formatSummary: formatSummary,
    routeBetween: routeBetween,
    routeFromGps: routeFromGps,
    coordsFromGeometry: coordsFromGeometry,
  };
})(typeof window !== 'undefined' ? window : globalThis);
