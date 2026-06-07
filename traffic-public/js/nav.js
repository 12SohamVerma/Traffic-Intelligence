/**
 * Unified command navigation (Phase 4)
 */
(function (global) {
  'use strict';

  var NAV_ITEMS = [
    { href: '/traffic-dashboard.html',    label: 'Dashboard',           id: 'dashboard' },
    { href: '/ai-command-center.html',    label: 'AI Command Center',   id: 'command-center' },
    { href: '/traffic-digital-twin.html', label: 'Traffic Digital Twin', id: 'digital-twin', primary: true },
    { href: '/index.html',                label: 'CCTV',                id: 'cctv' },
    { href: '/ai-dashboard.html',         label: 'AI Dashboard',        id: 'ai-dashboard' },
    { href: '/logs-dashboard.html',       label: 'Logs',                id: 'logs' },
  ];

  function getActiveId() {
    var path = (global.location.pathname || '').replace(/^\//, '');
    var map = {
      'traffic-dashboard.html': 'dashboard',
      'ai-command-center.html': 'command-center',
      'traffic-digital-twin.html': 'digital-twin',
      'index.html': 'cctv',
      'ai-dashboard.html': 'ai-dashboard',
      'logs-dashboard.html': 'logs',
      'traffic-management.html': 'dashboard',
    };
    return map[path] || null;
  }

  function renderNav(container, options) {
    options = options || {};
    var activeId = options.activeId || getActiveId();
    var showLogout = options.showLogout !== false;
    var brandHref = options.brandHref || '/traffic-digital-twin.html';
    var brandLabel = options.brandLabel || 'Traffic AI Platform';

    var html = '<header class="tms-nav" role="banner">';
    html += '<a class="tms-nav__brand" href="' + brandHref + '">';
    html += '<span class="tms-nav__brand-icon" aria-hidden="true">🚦</span>';
    html += '<span>' + brandLabel + '</span>';
    html += '</a>';
    html += '<nav class="tms-nav__links" aria-label="Command navigation">';

    NAV_ITEMS.forEach(function (item) {
      var cls = 'tms-nav__link';
      if (item.id === activeId) cls += ' tms-nav__link--active';
      if (item.primary) cls += ' tms-nav__link--primary';
      html += '<a class="' + cls + '" href="' + item.href + '" data-nav-id="' + item.id + '">' + item.label + '</a>';
    });

    html += '</nav>';

    if (showLogout) {
      html += '<div class="tms-nav__actions">';
      html += '<button type="button" class="tms-btn tms-btn--ghost" id="tmsNavLogout" aria-label="Logout">Logout</button>';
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
    return container;
  }

  function mountNav(selector, options) {
    var el = document.querySelector(selector);
    if (!el) return null;
    return renderNav(el, options);
  }

  global.TMSNav = {
    NAV_ITEMS: NAV_ITEMS,
    getActiveId: getActiveId,
    renderNav: renderNav,
    mountNav: mountNav,
  };
})(typeof window !== 'undefined' ? window : globalThis);
