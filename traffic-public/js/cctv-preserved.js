/**
 * CCTV preserved module (Phase 4)
 * Verbatim logic from index.cctv-baseline.html — do not alter behavior.
 */
(function (global) {
  'use strict';

  var FEED_SLOT_MAP = {
    cctv: ['cctv-feed-1', 'cctv-feed-4'],
    lane: ['cctv-feed-2', 'cctv-feed-5'],
    satellite: ['cctv-feed-3', 'cctv-feed-6'],
  };

  function buildCctvGrid(cameras, API_BASE) {
    var grid = document.getElementById('cctvGrid');
    if (!grid) return;
    grid.innerHTML = (cameras || []).map(function (cam) {
      var feedId = 'cctv-feed-' + (parseInt(String(cam.id || '').replace(/[^0-9]/g, ''), 10) || 1);
      return '<div class="cctv-card" data-camera-id="' + cam.id + '"><h4>' + cam.name + ' ' + (cam.angle || '') + '</h4><div class="feed"><span class="live-badge tms-badge tms-badge--live">LIVE</span><img id="' + feedId + '" alt="' + cam.name + '" style="width:100%; height:180px; object-fit:cover;" /></div></div>';
    }).join('');
    loadCCTVFeed(API_BASE);
  }

  function loadCCTVFeed(API_BASE) {
    var base = API_BASE || (global.location && global.location.origin) || '';
    ['cctv', 'lane', 'satellite'].forEach(function (feedType) {
      var src = base + '/detect-image?type=' + feedType + '&t=' + Date.now();
      (FEED_SLOT_MAP[feedType] || []).forEach(function (id) {
        var img = document.getElementById(id);
        if (img) img.src = src;
      });
    });
  }

  function flashCameraCard(camId) {
    var card = document.querySelector('[data-camera-id="' + camId + '"]');
    if (card) {
      card.classList.add('alert-flash');
      setTimeout(function () { card.classList.remove('alert-flash'); }, 1200);
    }
  }

  function startFeedRefresh(API_BASE, intervalMs) {
    loadCCTVFeed(API_BASE);
    return setInterval(function () { loadCCTVFeed(API_BASE); }, intervalMs || 2000);
  }

  function bindSocket(socket, handlers) {
    handlers = handlers || {};
    if (!socket) return;
    socket.on('connect', function () {
      if (handlers.onCameras) socket.on('cameras', handlers.onCameras);
      if (handlers.onAnimalAlert) socket.on('animal_alert', handlers.onAnimalAlert);
      if (handlers.onCombinedFrame) socket.on('combined_frame', handlers.onCombinedFrame);
    });
  }

  global.TMSCctv = {
    FEED_SLOT_MAP: FEED_SLOT_MAP,
    buildCctvGrid: buildCctvGrid,
    loadCCTVFeed: loadCCTVFeed,
    flashCameraCard: flashCameraCard,
    startFeedRefresh: startFeedRefresh,
    bindSocket: bindSocket,
  };
})(typeof window !== 'undefined' ? window : globalThis);
