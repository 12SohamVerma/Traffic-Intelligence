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
      return '<div class="cctv-card tms-glass-card" data-camera-id="' + cam.id + '" style="margin-bottom: 1rem; position: relative;">' +
        '<div style="display:flex; justify-content:space-between; align-items:center; margin-bottom: 0.5rem;">' +
          '<h4 style="margin:0; font-size:0.9rem; font-weight:600; color:var(--text);">' + cam.name + ' ' + (cam.angle || '') + '</h4>' +
          '<div class="tms-cam-badges" style="display:flex; gap:0.25rem;">' +
            '<span class="tms-badge badge-status" style="font-size:0.65rem;">CHECKING</span>' +
            '<span class="tms-badge badge-yolo" style="font-size:0.65rem; display:none;">YOLO ACTIVE</span>' +
          '</div>' +
        '</div>' +
        '<div class="feed" style="position:relative; aspect-ratio:16/10; background:#05080d; border-radius:var(--radius-sm); overflow:hidden; border:1px solid var(--border);">' +
          '<span class="live-badge tms-badge" data-city-datastate-camera="' + cam.id + '" style="position:absolute; top:8px; left:8px; z-index:5;">…</span>' +
          '<img id="' + feedId + '" alt="' + cam.name + '" style="width:100%; height:100%; object-fit:cover;" />' +
        '</div>' +
        '<div style="display:flex; justify-content:space-between; align-items:center; margin-top:0.5rem; font-size:0.7rem; color:var(--text-secondary);">' +
          '<span class="tms-mono font-location" style="cursor:help;">' + cam.lat.toFixed(4) + ', ' + cam.lng.toFixed(4) + '</span>' +
          '<span class="tms-mono font-time">Last frame: —</span>' +
        '</div>' +
        '<div style="display:flex; justify-content:space-between; align-items:center; margin-top:0.3rem; font-size:0.7rem; color:var(--text-secondary);">' +
          '<span class="tms-mono" data-city-count-camera="' + cam.id + '">—</span>' +
          '<a href="/traffic-digital-twin.html?focus=camera:' + encodeURIComponent(cam.id) + '" style="color:var(--accent-cyan);">Locate on twin →</a>' +
        '</div>' +
      '</div>';
    }).join('');
    if (global.TMSDataStateBadge) global.TMSDataStateBadge.refresh();

    (cameras || []).forEach(function (cam) {
      var card = grid.querySelector('[data-camera-id="' + cam.id + '"]');
      if (card) {
        var locEl = card.querySelector('.font-location');
        if (locEl && global.TMSApi && TMSApi.getPlaceName) {
          TMSApi.getPlaceName(cam.lat, cam.lng).then(function (name) {
            locEl.textContent = name.split(', ')[0] + ' (' + name.split(', ').slice(1,3).join(', ') + ')';
            locEl.title = name + ' [' + cam.lat + ', ' + cam.lng + ']';
          });
        }
      }
    });

    loadCCTVFeed(API_BASE);
  }

  // Camera search: filters the wall by camera name, id, place label or road text on the card.
  if (global.document) {
    global.document.addEventListener('input', function (e) {
      if (!e.target || e.target.id !== 'cctvSearch') return;
      var q = String(e.target.value || '').trim().toLowerCase();
      global.document.querySelectorAll('.cctv-card[data-camera-id]').forEach(function (card) {
        var hay = (card.getAttribute('data-camera-id') + ' ' + card.textContent + ' ' + ((card.querySelector('.font-location') || {}).title || '')).toLowerCase();
        card.style.display = !q || hay.indexOf(q) >= 0 ? '' : 'none';
      });
    });
  }

  // Each card shows its own camera's last observed (annotated) frame; the legacy per-feed-type
  // mapping below remains the fallback when a camera has no observation yet.
  function loadCameraFrames(base) {
    document.querySelectorAll('.cctv-card[data-camera-id]').forEach(function (card) {
      var id = card.getAttribute('data-camera-id');
      var img = card.querySelector('img');
      if (!img || img.dataset.legacy === '1') return;
      img.onerror = function () { img.dataset.legacy = '1'; };
      img.src = base + '/api/city/cameras/' + encodeURIComponent(id) + '/frame.jpg?t=' + Date.now();
    });
  }

  function loadCCTVFeed(API_BASE) {
    var base = API_BASE || (global.location && global.location.origin) || '';
    loadCameraFrames(base);
    ['cctv', 'lane', 'satellite'].forEach(function (feedType) {
      var src = base + '/detect-image?type=' + feedType + '&t=' + Date.now();
      (FEED_SLOT_MAP[feedType] || []).forEach(function (id) {
        var img = document.getElementById(id);
        if (img && img.dataset.legacy !== '1') return; // camera has its own frames
        if (img) {
          img.onload = function () {
            var card = img.closest('.cctv-card');
            if (card) {
              var statusBadge = card.querySelector('.badge-status');
              if (statusBadge) {
                statusBadge.textContent = 'ONLINE';
                statusBadge.className = 'tms-badge tms-badge--success badge-status';
              }
              var yoloBadge = card.querySelector('.badge-yolo');
              if (yoloBadge) {
                yoloBadge.style.display = 'inline-flex';
                yoloBadge.className = 'tms-badge tms-badge--primary badge-yolo';
              }
              var timeBadge = card.querySelector('.font-time');
              if (timeBadge) {
                timeBadge.textContent = 'Last frame: ' + new Date().toLocaleTimeString();
              }
            }
          };
          img.onerror = function () {
            var card = img.closest('.cctv-card');
            if (card) {
              var statusBadge = card.querySelector('.badge-status');
              if (statusBadge) {
                statusBadge.textContent = 'OFFLINE';
                statusBadge.className = 'tms-badge tms-badge--live badge-status';
              }
              var yoloBadge = card.querySelector('.badge-yolo');
              if (yoloBadge) {
                yoloBadge.style.display = 'none';
              }
            }
          };
          img.src = src;
        }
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
    
    if (handlers.onCameras) socket.on('cameras', handlers.onCameras);
    if (handlers.onAnimalAlert) socket.on('animal_alert', handlers.onAnimalAlert);
    if (handlers.onCombinedFrame) socket.on('combined_frame', handlers.onCombinedFrame);

    socket.on('connect', function () {
      if (handlers.onCameras) {
        socket.off('cameras', handlers.onCameras);
        socket.on('cameras', handlers.onCameras);
      }
      if (handlers.onAnimalAlert) {
        socket.off('animal_alert', handlers.onAnimalAlert);
        socket.on('animal_alert', handlers.onAnimalAlert);
      }
      if (handlers.onCombinedFrame) {
        socket.off('combined_frame', handlers.onCombinedFrame);
        socket.on('combined_frame', handlers.onCombinedFrame);
      }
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
