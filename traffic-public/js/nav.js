/**
 * Unified command navigation (Phase 10 — Enterprise Command Center)
 * Premium nav with gradient branding, role badges, and status indicators
 */
(function (global) {
  'use strict';

  var NAV_ITEMS = [
    { href: '/city-command.html',           label: 'City Command',         id: 'city-command',          icon: '◉', primary: true },
    { href: '/traffic-dashboard.html',      label: 'Dashboard',            id: 'dashboard',             icon: '📊' },
    { href: '/traffic-management.html',     label: 'City Map',             id: 'city-map',              icon: '🗺️' },
    { href: '/index.html',                  label: 'Public Control',       id: 'public-control',        icon: '🎛️' },
    { href: '/ai-dashboard.html',           label: 'AI Dashboard',         id: 'ai-dashboard',          icon: '🤖' },
    { href: '/ai-command-center.html',      label: 'AI Command Center',    id: 'command-center',        icon: '🌐', primary: true },
    { href: '/traffic-digital-twin.html',   label: 'Digital Twin',         id: 'digital-twin',          icon: '🏙️', primary: true },
    { href: '/satellite-prediction.html',   label: 'Satellite AI',         id: 'satellite-prediction',  icon: '🛰️' },
    { href: '/ai-operations-center.html',   label: 'AI Ops Center',        id: 'ai-operations',         icon: '⚡' },
    { href: '/logs-dashboard.html',         label: 'Logs',                 id: 'logs',                  icon: '📋' },
    { href: '/camera-setup.html',           label: 'Cameras',              id: 'camera-setup',          icon: '⚙' },
  ];

  var PATH_MAP = {
    'city-command.html': 'city-command',
    'camera-setup.html': 'camera-setup',
    'traffic-dashboard.html': 'dashboard',
    'traffic-management.html': 'city-map',
    'index.html': 'public-control',
    'ai-dashboard.html': 'ai-dashboard',
    'ai-command-center.html': 'command-center',
    'traffic-digital-twin.html': 'digital-twin',
    'satellite-prediction.html': 'satellite-prediction',
    'ai-operations-center.html': 'ai-operations',
    'ai-view.html': 'ai-operations',
    'logs-dashboard.html': 'logs',
  };

  function getActiveId() {
    var path = (global.location.pathname || '').replace(/^\//, '');
    return PATH_MAP[path] || null;
  }

  function getTimestamp() {
    var now = new Date();
    var h = String(now.getUTCHours()).padStart(2, '0');
    var m = String(now.getUTCMinutes()).padStart(2, '0');
    return h + ':' + m + ' UTC';
  }

  function renderNav(container, options) {
    options = options || {};
    var activeId = options.activeId || getActiveId();
    var showLogout = options.showLogout !== false;
    var brandHref = options.brandHref || '/ai-command-center.html';
    var brandLabel = options.brandLabel || 'Traffic Intelligence';

    var html = '<header class="tms-nav" role="banner">';

    // Brand with gradient text
    html += '<a class="tms-nav__brand" href="' + brandHref + '">';
    html += '<span class="tms-nav__brand-icon" aria-hidden="true">◆</span>';
    html += '<span>' + brandLabel + '</span>';
    html += '</a>';

    // System status indicator
    html += '<div class="tms-nav__status" style="display:flex;align-items:center;gap:0.4rem;margin-right:0.5rem;">';
    html += '<span class="tms-status-dot" id="navSysDot" title="System health: checking…" style="width:6px;height:6px;background:#64748B;"></span>';
    html += '<span style="font-size:0.65rem;color:#64748B;font-family:\'JetBrains Mono\',monospace;letter-spacing:0.04em;" id="navSysClock">' + getTimestamp() + '</span>';
    html += '</div>';

    // Navigation links
    html += '<nav class="tms-nav__links" aria-label="Command navigation">';
    NAV_ITEMS.forEach(function (item) {
      var cls = 'tms-nav__link';
      if (item.id === activeId) cls += ' tms-nav__link--active';
      if (item.primary) cls += ' tms-nav__link--primary';
      html += '<a class="' + cls + '" href="' + item.href + '" data-nav-id="' + item.id + '" title="' + item.label + '">';
      html += '<span class="tms-nav__link-icon" style="font-size:0.72rem;">' + item.icon + '</span>';
      html += '<span class="tms-nav__link-text">' + item.label + '</span>';
      html += '</a>';
    });
    html += '</nav>';

    // Actions
    if (showLogout) {
      html += '<div class="tms-nav__actions">';
      html += '<button type="button" class="tms-btn tms-btn--ghost" id="tmsNavLogout" aria-label="Logout" style="font-size:0.78rem;">Logout</button>';
      html += '</div>';
    }

    html += '</header>';

    if (typeof container === 'string') {
      container = document.querySelector(container);
    }
    if (container) {
      container.innerHTML = html;
      if (showLogout && global.TMSAuth) {
        global.TMSAuth.bindLogoutButton('#tmsNavLogout', options);
      }
    }

    // Update clock every minute
    setInterval(function () {
      var el = document.getElementById('navSysClock');
      if (el) el.textContent = getTimestamp();
    }, 30000);

    // Status dot reflects measured system health (/api/monitoring/metrics), never a constant
    function refreshHealth() {
      fetch('/api/monitoring/metrics', { credentials: 'include' }).then(function (r) { return r.json(); }).then(function (m) {
        var dot = document.getElementById('navSysDot');
        if (!dot) return;
        var color = m.overall === 'HEALTHY' ? '#10B981' : m.overall === 'DEGRADED' ? '#F59E0B' : '#64748B';
        dot.style.background = color;
        dot.title = 'System health: ' + (m.overall || 'UNKNOWN');
      }).catch(function () {
        var dot = document.getElementById('navSysDot');
        if (dot) { dot.style.background = '#EF4444'; dot.title = 'System health: OFFLINE'; }
      });
    }
    refreshHealth();
    setInterval(refreshHealth, 60000);

    return container;
  }

  function mountNav(selector, options) {
    var el = document.querySelector(selector);
    if (!el) return null;
    return renderNav(el, options);
  }

  global.TMSNav = {
    NAV_ITEMS: NAV_ITEMS,
    PATH_MAP: PATH_MAP,
    getActiveId: getActiveId,
    renderNav: renderNav,
    mountNav: mountNav,
  };
})(typeof window !== 'undefined' ? window : globalThis);
