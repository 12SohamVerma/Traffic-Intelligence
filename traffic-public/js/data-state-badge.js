/**
 * Honest data-state badges: [data-city-datastate] shows LIVE / REPLAY / NO DATA from the
 * City Brain; [data-city-datastate-camera="camX"] shows that camera's own feed provenance.
 */
(function (global) {
  'use strict';
  var LABEL = { live: 'LIVE', replay: 'REPLAY', none: 'NO DATA' };
  var CLS = { live: 'tms-badge--live', replay: 'tms-badge--cyan', none: '' };

  function set(el, kind, title) {
    el.textContent = LABEL[kind];
    el.classList.remove('tms-badge--live', 'tms-badge--cyan');
    if (CLS[kind]) el.classList.add(CLS[kind]);
    el.title = title;
  }

  function refresh() {
    var global_ = document.querySelectorAll('[data-city-datastate]');
    var cams = document.querySelectorAll('[data-city-datastate-camera]');
    if (!global_.length && !cams.length) return;
    fetch('/api/city/state', { credentials: 'include' }).then(function (r) { return r.json(); }).then(function (s) {
      var ds = s.dataState || {};
      var kind = !ds.observedSegments ? 'none' : ds.live ? 'live' : 'replay';
      var title = kind === 'replay'
        ? 'YOLO on recorded dataset frames — not a live camera stream'
        : kind === 'live' ? 'Live camera streams' : 'No live data available';
      global_.forEach(function (el) { set(el, kind, title); });
      var byId = {};
      (s.cameras || []).forEach(function (c) { byId[c.id] = c.feed; });
      cams.forEach(function (el) {
        var f = byId[el.getAttribute('data-city-datastate-camera')];
        var k = !f || f.status === 'no-data' ? 'none' : f.provenance === 'live' ? 'live' : 'replay';
        set(el, k, f && f.lastFrameAt ? 'Last observation ' + new Date(f.lastFrameAt).toLocaleTimeString() : 'No live data available');
      });
    }).catch(function () {
      global_.forEach(function (el) { set(el, 'none', 'City state unavailable'); });
    });
  }

  if (global.document) {
    document.addEventListener('DOMContentLoaded', refresh);
    setInterval(refresh, 15000);
    global.TMSDataStateBadge = { refresh: refresh };
  }
})(typeof window !== 'undefined' ? window : globalThis);
