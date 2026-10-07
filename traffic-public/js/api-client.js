/**
 * API client — wraps existing backend endpoints (Phase 1)
 * No new endpoints. No fabricated data.
 */
(function (global) {
  'use strict';

  var API_BASE = global.location ? global.location.origin : '';

  function request(path, options) {
    options = options || {};
    var url = path.indexOf('http') === 0 ? path : API_BASE + path;
    var init = {
      method: options.method || 'GET',
      credentials: 'include',
      headers: Object.assign({ 'Accept': 'application/json' }, options.headers || {}),
    };
    if (options.body !== undefined) {
      if (options.body instanceof FormData) {
        init.body = options.body;
      } else {
        init.headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(options.body);
      }
    }
    return fetch(url, init).then(function (res) {
      if (options.raw) return res;
      var ct = res.headers.get('content-type') || '';
      if (ct.indexOf('application/json') >= 0) {
        return res.json().then(function (data) {
          return { ok: res.ok, status: res.status, data: data };
        });
      }
      if (options.blob) {
        return res.blob().then(function (blob) {
          return { ok: res.ok, status: res.status, data: blob };
        });
      }
      return { ok: res.ok, status: res.status, data: null };
    });
  }

  var api = {
    base: API_BASE,

    health: function () { return request('/api/health'); },
    me: function () { return request('/api/me'); },
    login: function (username, password) {
      return request('/api/login', { method: 'POST', body: { username: username, password: password } });
    },
    logout: function () { return request('/api/logout', { method: 'POST' }); },

    cameras: function () { return request('/api/cameras'); },
    cameraFrame: function (id) { return request('/api/camera/' + id + '/frame', { raw: true }); },
    camerasRtsp: function () { return request('/api/cameras/rtsp'); },

    location: {
      post: function (payload) { return request('/api/location', { method: 'POST', body: payload }); },
      get: function (userId) { return request('/api/location?userId=' + encodeURIComponent(userId || 'user')); },
    },

    ai: {
      combined: function () { return request('/api/ai/combined'); },
      decisions: function () { return request('/api/ai/decisions'); },
      reasoning: function () { return request('/api/ai/reasoning'); },
      multiAgent: function () { return request('/api/ai/multi-agent'); },
      rlSignal: function () { return request('/api/ai/rl-signal'); },
      voice: function (text) { return request('/api/ai/voice', { method: 'POST', body: { text: text } }); },
      lanes: function () { return request('/api/ai/lanes'); },
      priority: function () { return request('/api/ai/priority'); },
      congestion: function () { return request('/api/ai/congestion'); },
    },

    route: {
      profile: function (profile, from, to) {
        return request('/api/route/' + profile + '?from=' + from + '&to=' + to);
      },
      multi: function (profile, waypoints) {
        return request('/api/route/multi', { method: 'POST', body: { profile: profile, waypoints: waypoints } });
      },
      optimize: function (waypoints) {
        return request('/api/route/optimize', { method: 'POST', body: { waypoints: waypoints } });
      },
    },

    city: {
      state: function () { return request('/api/city/state'); },
      status: function () { return request('/api/city/status'); },
      entity: function (id) { return request('/api/city/entities/' + encodeURIComponent(id)); },
      nearby: function (lat, lng, radius, types) {
        return request('/api/city/nearby?lat=' + lat + '&lng=' + lng + '&radius=' + (radius || 1000) + (types ? '&types=' + types.join(',') : ''));
      },
      events: function (opts) {
        opts = opts || {};
        return request('/api/city/events?' + (opts.status ? 'status=' + opts.status + '&' : '') + (opts.includeAtomic ? 'includeAtomic=1' : ''));
      },
      event: function (id) { return request('/api/city/events/' + encodeURIComponent(id)); },
      report: function (payload) { return request('/api/city/events', { method: 'POST', body: payload }); },
      resolve: function (id) { return request('/api/city/events/' + encodeURIComponent(id) + '/resolve', { method: 'POST' }); },
      congestion: function () { return request('/api/city/congestion'); },
      predict: function (id, horizons) {
        return request(id ? '/api/city/predict/' + encodeURIComponent(id) + (horizons ? '?horizons=' + horizons.join(',') : '') : '/api/city/predict');
      },
      why: function (kind, id, query) {
        if (kind === 'decision') return request('/api/city/why/decision?' + (query || 'index=' + encodeURIComponent(id || 0)));
        return request('/api/city/why/' + kind + '/' + encodeURIComponent(id));
      },
      route: function (from, to, strategy) {
        return request('/api/city/route?from=' + from.lng + ',' + from.lat + '&to=' + to.lng + ',' + to.lat + '&strategy=' + encodeURIComponent(strategy || 'fastest'));
      },
      simulate: function (scenario, baselineOverride, engine) {
        return request('/api/city/simulate', { method: 'POST', body: { scenario: scenario, baselineOverride: baselineOverride, engine: engine } });
      },
      signals: function () { return request('/api/city/signals'); },
      signalState: function (id) { return request('/api/city/signals/' + encodeURIComponent(id)); },
      proposeSignalPlan: function (id, plan) { return request('/api/city/signals/' + encodeURIComponent(id) + '/plans', { method: 'POST', body: plan }); },
      signalPlanAction: function (planId, action, body) { return request('/api/city/signal-plans/' + encodeURIComponent(planId) + '/' + action, { method: 'POST', body: body || {} }); },
      simulationEngines: function () {
        return request('/api/city/simulate/engines');
      },
      hospitals: function (lat, lng, n) {
        return request('/api/city/hospitals' + (lat != null ? '?lat=' + lat + '&lng=' + lng + '&n=' + (n || 5) : ''));
      },
      corridors: function () { return request('/api/city/corridors'); },
      corridor: function (id) { return request('/api/city/corridors/' + encodeURIComponent(id)); },
      createCorridor: function (payload) { return request('/api/city/corridors', { method: 'POST', body: payload }); },
      corridorAction: function (id, action, body) {
        return request('/api/city/corridors/' + encodeURIComponent(id) + '/' + action, { method: 'POST', body: body || {} });
      },
      search: function (q, lat, lng) {
        return request('/api/city/search?q=' + encodeURIComponent(q) + (lat != null ? '&lat=' + lat + '&lng=' + lng : ''));
      },
      ask: function (question) { return request('/api/city/knowledge/ask', { method: 'POST', body: { question: question } }); },
      lifecycle: function (id, state, note) {
        return request('/api/city/events/' + encodeURIComponent(id) + '/lifecycle', { method: 'POST', body: { state: state, note: note } });
      },
      detections: function (opts) {
        opts = opts || {};
        return request('/api/city/detections?limit=' + (opts.limit || 50) + (opts.cameraId ? '&cameraId=' + encodeURIComponent(opts.cameraId) : '') + (opts.source ? '&source=' + opts.source : ''));
      },
      metrics: function () { return request('/api/monitoring/metrics'); },
      simulationHistory: function () { return request('/api/city/simulate/history'); },
      vehiclePosition: function (id, payload) {
        return request('/api/city/vehicles/' + encodeURIComponent(id) + '/position', { method: 'POST', body: payload });
      },
      voice: function (payload) { return request('/api/city/voice', { method: 'POST', body: payload }); },
    },

    dataFreshness: function () { return request('/api/data-freshness'); },
    roadClosures: function () { return request('/api/road-closures'); },

    monitoring: {
      health: function () { return request('/api/monitoring/health'); },
      logs: function (opts) {
        opts = opts || {};
        var q = '?limit=' + encodeURIComponent(opts.limit || 100);
        if (opts.level) q += '&level=' + encodeURIComponent(opts.level);
        return request('/api/monitoring/logs' + q);
      },
      errors: function (limit) {
        return request('/api/monitoring/errors?limit=' + encodeURIComponent(limit || 50));
      },
      agents: function () { return request('/api/monitoring/agents'); },
      summary: function () { return request('/api/monitoring/summary'); },
    },

    detectJson: function (type, formData) {
      return request('/detect-json?type=' + encodeURIComponent(type), { method: 'POST', body: formData });
    },

    detectImageUrl: function (type, params) {
      var q = 'type=' + encodeURIComponent(type);
      if (params && params.rtsp_url) q += '&rtsp_url=' + encodeURIComponent(params.rtsp_url);
      return API_BASE + '/detect-image?' + q + '&_=' + Date.now();
    },
  };

  var reverseGeocodeCache = {};
  api.getPlaceName = function (lat, lng) {
    lat = Number(lat);
    lng = Number(lng);
    if (isNaN(lat) || isNaN(lng)) return Promise.resolve('Unknown Location');
    var key = lat.toFixed(4) + ',' + lng.toFixed(4);
    if (reverseGeocodeCache[key]) return Promise.resolve(reverseGeocodeCache[key]);

    var url = 'https://nominatim.openstreetmap.org/reverse?format=json&lat=' + lat + '&lon=' + lng + '&zoom=16';
    return fetch(url)
      .then(function (r) { return r.json(); })
      .then(function (data) {
        var name = '';
        if (data && data.address) {
          var addr = data.address;
          var road = addr.road || addr.suburb || addr.neighbourhood || '';
          var city = addr.city || addr.town || addr.village || addr.municipality || '';
          var state = addr.state || '';
          var parts = [road, city, state].filter(Boolean);
          name = parts.join(', ');
        }
        if (!name && data && data.display_name) {
          name = data.display_name.split(',').slice(0, 3).join(', ');
        }
        name = name || (lat.toFixed(4) + ', ' + lng.toFixed(4));
        reverseGeocodeCache[key] = name;
        return name;
      })
      .catch(function () {
        return lat.toFixed(4) + ', ' + lng.toFixed(4);
      });
  };

  global.TMSApi = api;
})(typeof window !== 'undefined' ? window : globalThis);
