/**
 * Observability status widget (Phase 4)
 * Probes existing endpoints only — no backend changes.
 */
(function (global) {
  'use strict';

  function probeHealth() {
    var state = { api: null, flask: null, yolo: null };
    if (!global.TMSApi) return Promise.resolve(state);

    return TMSApi.health().then(function (res) {
      state.api = res.ok && res.data && res.data.status === 'ok';
      return fetch(TMSApi.detectImageUrl('cctv'), { cache: 'no-store' })
        .then(function (r) {
          state.flask = r.ok;
          state.yolo = r.ok;
          return state;
        })
        .catch(function () {
          state.flask = false;
          state.yolo = false;
          return state;
        });
    }).catch(function () {
      state.api = false;
      return fetch(TMSApi.detectImageUrl('cctv'), { cache: 'no-store' })
        .then(function (r) {
          state.flask = r.ok;
          state.yolo = r.ok;
          return state;
        })
        .catch(function () {
          state.flask = false;
          state.yolo = false;
          return state;
        });
    });
  }

  function statusDot(ok) {
    if (ok === true) return 'tms-obs-dot tms-obs-dot--ok';
    if (ok === false) return 'tms-obs-dot tms-obs-dot--err';
    return 'tms-obs-dot tms-obs-dot--pending';
  }

  function statusLabel(ok) {
    if (ok === true) return 'Online';
    if (ok === false) return 'Offline';
    return 'Checking…';
  }

  function renderBar(container, state) {
    var el = typeof container === 'string' ? document.querySelector(container) : container;
    if (!el) return;
    el.innerHTML =
      '<div class="tms-obs-bar" role="status" aria-live="polite">' +
      '<span class="tms-obs-item"><span class="' + statusDot(state.api) + '"></span> API: ' + statusLabel(state.api) + '</span>' +
      '<span class="tms-obs-item"><span class="' + statusDot(state.flask) + '"></span> Flask: ' + statusLabel(state.flask) + '</span>' +
      '<span class="tms-obs-item"><span class="' + statusDot(state.yolo) + '"></span> YOLO: ' + statusLabel(state.yolo) + '</span>' +
      '</div>';
  }

  function mount(container, options) {
    options = options || {};
    var el = typeof container === 'string' ? document.querySelector(container) : container;
    if (!el) return { refresh: function () {} };
    // The application shell (nav.js) shows measured service health in the top bar; avoid a duplicate strip
    // (and the YOLO inference this probe would run every 20 s just to show a status).
    if (document.getElementById('tmsSidebar') && !options.force) { el.innerHTML = ''; return { refresh: function () {}, destroy: function () {} }; }

    renderBar(el, { api: null, flask: null, yolo: null });

    function refresh() {
      return probeHealth().then(function (state) {
        renderBar(el, state);
        return state;
      });
    }

    refresh();
    var interval = setInterval(refresh, options.intervalMs || 20000);
    return {
      refresh: refresh,
      destroy: function () { clearInterval(interval); },
    };
  }

  global.TMSObservability = { mount: mount, probeHealth: probeHealth };
})(typeof window !== 'undefined' ? window : globalThis);
