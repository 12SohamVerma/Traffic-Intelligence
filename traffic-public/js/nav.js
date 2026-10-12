/**
 * Application shell: top bar + left sidebar (Stage 13 UI — master Dashboard theme).
 *
 * Every page calls TMSNav.mountNav('#tmsNavRoot', { activeId }). That renders the top bar into the root,
 * injects the sidebar once, and adds `tms-shell` to <body> so content is offset by the sidebar.
 *
 * Everything shown is measured or real: service status from /api/monitoring/metrics, user from /api/me,
 * bell count = active city events (/api/city/events), search = /api/city/search. Nothing is hardcoded.
 */
(function (global) {
  'use strict';

  // Line icons (24×24, stroke = currentColor) — one consistent style across the app.
  var ICON = {
    'city-command': '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3"/>',
    dashboard: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
    'city-map': '<path d="M9 4 3 6v14l6-2 6 2 6-2V4l-6 2-6-2z"/><path d="M9 4v14M15 6v14"/>',
    'public-control': '<rect x="8" y="2.5" width="8" height="19" rx="2"/><circle cx="12" cy="7" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="12" cy="17" r="1.6"/>',
    'ai-dashboard': '<rect x="5" y="7" width="14" height="12" rx="3"/><path d="M12 3v4M9 12h.01M15 12h.01M9.5 16h5"/>',
    'command-center': '<circle cx="12" cy="5" r="2.2"/><circle cx="5" cy="18" r="2.2"/><circle cx="19" cy="18" r="2.2"/><path d="M12 7.2v4.3M12 11.5 6.5 16.4M12 11.5l5.5 4.9"/>',
    'digital-twin': '<path d="M3 21h18M5 21V10l5-3v14M10 21V4l9 4v13"/><path d="M13 9h3M13 12h3M13 15h3"/>',
    'satellite-prediction': '<path d="m13 7 4 4-6 6-4-4z"/><path d="m7 13-3 3M17 7l3-3M9 5l-2-2-3 3 2 2M19 15l2 2-3 3-2-2"/>',
    'ai-operations': '<path d="M12 3a9 9 0 1 0 9 9"/><path d="M12 7v5l3 3"/><path d="M17 3h4v4"/>',
    logs: '<path d="M8 6h12M8 12h12M8 18h12"/><path d="M4 6h.01M4 12h.01M4 18h.01"/>',
    'camera-setup': '<rect x="3" y="7" width="13" height="10" rx="2"/><path d="m16 11 5-3v8l-5-3"/>',
  };

  var NAV_ITEMS = [
    { href: '/traffic-dashboard.html',      label: 'Dashboard',          id: 'dashboard' },
    { href: '/city-command.html',           label: 'City Command',       id: 'city-command' },
    { href: '/traffic-management.html',     label: 'City Map',           id: 'city-map' },
    { href: '/index.html',                  label: 'Public Control',     id: 'public-control' },
    { href: '/ai-dashboard.html',           label: 'AI Dashboard',       id: 'ai-dashboard' },
    { href: '/ai-command-center.html',      label: 'AI Command Center',  id: 'command-center' },
    { href: '/traffic-digital-twin.html',   label: 'Digital Twin',       id: 'digital-twin' },
    { href: '/satellite-prediction.html',   label: 'Satellite AI',       id: 'satellite-prediction' },
    { href: '/ai-operations-center.html',   label: 'AI Ops Center',      id: 'ai-operations' },
    { href: '/logs-dashboard.html',         label: 'Logs',               id: 'logs' },
    { href: '/camera-setup.html',           label: 'Cameras',            id: 'camera-setup' },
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

  var SERVICES = [
    { key: 'node', label: 'API' },
    { key: 'python', label: 'Flask' },
    { key: 'yolo', label: 'YOLO' },
  ];

  function esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function icon(id, size) {
    return '<svg class="tms-ico" width="' + (size || 18) + '" height="' + (size || 18) + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (ICON[id] || ICON.dashboard) + '</svg>';
  }

  function getActiveId() {
    var path = (global.location.pathname || '').replace(/^\//, '');
    return PATH_MAP[path] || null;
  }

  function stateText(s) {
    if (s === 'HEALTHY') return 'Online';
    if (s === 'DEGRADED') return 'Degraded';
    if (s === 'UNHEALTHY' || s === 'DOWN' || s === 'OFFLINE') return 'Offline';
    return 'Unknown';
  }
  function stateCls(s) {
    return s === 'HEALTHY' ? 'ok' : s === 'DEGRADED' ? 'warn' : s ? 'bad' : 'unknown';
  }

  function renderSidebar(activeId) {
    var old = document.getElementById('tmsSidebar');
    if (old) old.remove();
    var aside = document.createElement('aside');
    aside.className = 'tms-sidebar';
    aside.id = 'tmsSidebar';
    aside.setAttribute('aria-label', 'Main navigation');
    aside.innerHTML =
      '<nav class="tms-sidebar__nav">' + NAV_ITEMS.map(function (item) {
        var active = item.id === activeId;
        return '<a class="tms-sidebar__link' + (active ? ' is-active' : '') + '" href="' + item.href + '" data-nav-id="' + item.id + '"' + (active ? ' aria-current="page"' : '') + '>' +
          icon(item.id, 18) + '<span>' + esc(item.label) + '</span></a>';
      }).join('') + '</nav>' +
      '<div class="tms-sidebar__status" id="tmsSysStatus">' +
        '<span class="tms-sidebar__status-dot" data-state="unknown"></span>' +
        '<div><div class="tms-sidebar__status-label">System Status</div><div class="tms-sidebar__status-text">Checking…</div></div>' +
      '</div>' +
      '<div class="tms-sidebar__foot">Traffic Intelligence</div>';
    document.body.insertBefore(aside, document.body.firstChild);
    var backdrop = document.getElementById('tmsSidebarBackdrop');
    if (!backdrop) {
      backdrop = document.createElement('div');
      backdrop.id = 'tmsSidebarBackdrop';
      backdrop.className = 'tms-sidebar-backdrop';
      backdrop.addEventListener('click', function () { document.body.classList.remove('tms-sidebar-open'); });
      document.body.appendChild(backdrop);
    }
  }

  function renderNav(container, options) {
    options = options || {};
    var activeId = options.activeId || getActiveId();
    var showLogout = options.showLogout !== false;
    var brandHref = options.brandHref || '/traffic-dashboard.html';

    var html = '<header class="tms-nav tms-topbar" role="banner">' +
      '<button type="button" class="tms-topbar__menu" id="tmsMenuBtn" aria-label="Open navigation" aria-controls="tmsSidebar">' +
        '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 6h16M4 12h16M4 18h16"/></svg></button>' +
      '<a class="tms-topbar__brand" href="' + brandHref + '">' +
        '<span class="tms-topbar__logo" aria-hidden="true"><svg width="30" height="30" viewBox="0 0 32 32" fill="none"><path d="M16 4 4 10l12 6 12-6-12-6z" fill="url(#tmsLg)" opacity=".95"/><path d="m4 16 12 6 12-6" stroke="#00D9FF" stroke-width="1.8" stroke-linejoin="round"/><path d="m4 22 12 6 12-6" stroke="#168BFF" stroke-width="1.8" stroke-linejoin="round"/><defs><linearGradient id="tmsLg" x1="4" y1="4" x2="28" y2="16"><stop stop-color="#00D9FF"/><stop offset="1" stop-color="#168BFF"/></linearGradient></defs></svg></span>' +
        '<span class="tms-topbar__brandtext"><span class="tms-topbar__title">Traffic <b>Intelligence</b></span><span class="tms-topbar__subtitle">AI Powered Smart City Management</span></span>' +
      '</a>' +
      '<div class="tms-topbar__services" id="tmsServices">' + SERVICES.map(function (s) {
        return '<div class="tms-svc" data-svc="' + s.key + '"><span class="tms-svc__dot" data-state="unknown"></span><div><div class="tms-svc__name">' + s.label + '</div><div class="tms-svc__state">…</div></div></div>';
      }).join('') + '</div>' +
      '<div class="tms-topbar__search" role="search">' +
        '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>' +
        '<input id="tmsGlobalSearch" type="search" autocomplete="off" placeholder="Search cameras, roads, events…" aria-label="Search the city">' +
        '<kbd>Ctrl K</kbd>' +
        '<div class="tms-topbar__results" id="tmsSearchResults" role="listbox" hidden></div>' +
      '</div>' +
      '<a class="tms-topbar__bell" id="tmsBell" href="/city-command.html" title="Active city events">' +
        '<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M6 8a6 6 0 1 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/></svg>' +
        '<span class="tms-topbar__badge" id="tmsBellCount" hidden></span></a>' +
      '<div class="tms-topbar__user" id="tmsUser">' +
        '<button type="button" class="tms-topbar__userbtn" id="tmsUserBtn" aria-haspopup="menu" aria-expanded="false">' +
          '<span class="tms-topbar__avatar" id="tmsAvatar">?</span>' +
          '<span class="tms-topbar__who"><span id="tmsUserName">…</span><span id="tmsUserRole"></span></span>' +
          '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m6 9 6 6 6-6"/></svg>' +
        '</button>' +
        '<div class="tms-topbar__menu-pop" id="tmsUserMenu" role="menu" hidden>' +
          '<button type="button" role="menuitem" id="tmsChangePwd">Change password</button>' +
          (showLogout ? '<button type="button" role="menuitem" id="tmsNavLogout" class="is-danger">Logout</button>' : '') +
        '</div>' +
      '</div>' +
      '<div class="tms-topbar__clock"><span id="tmsClockTime">--:--:--</span><span id="tmsClockDate"></span></div>' +
      '</header>';

    if (typeof container === 'string') container = document.querySelector(container);
    if (!container) return null;
    container.innerHTML = html;
    document.body.classList.add('tms-shell');
    if (!document.body.classList.contains('tms-app')) document.body.classList.add('tms-app');
    renderSidebar(activeId);

    if (showLogout && global.TMSAuth) global.TMSAuth.bindLogoutButton('#tmsNavLogout', options);
    bindTopbar();
    startClock();
    refreshHealth();
    refreshUser();
    refreshBell();
    setInterval(refreshHealth, 30000);
    setInterval(refreshBell, 30000);
    return container;
  }

  // ---------- behaviour ----------
  function bindTopbar() {
    var menuBtn = document.getElementById('tmsMenuBtn');
    menuBtn.addEventListener('click', function () { document.body.classList.toggle('tms-sidebar-open'); });

    var userBtn = document.getElementById('tmsUserBtn');
    var menu = document.getElementById('tmsUserMenu');
    userBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      menu.hidden = !menu.hidden;
      userBtn.setAttribute('aria-expanded', String(!menu.hidden));
    });
    document.addEventListener('click', function (e) {
      if (!menu.hidden && !menu.contains(e.target)) { menu.hidden = true; userBtn.setAttribute('aria-expanded', 'false'); }
    });
    document.getElementById('tmsChangePwd').addEventListener('click', function () { menu.hidden = true; openPasswordDialog(); });

    var input = document.getElementById('tmsGlobalSearch');
    var results = document.getElementById('tmsSearchResults');
    var timer = null;
    input.addEventListener('input', function () {
      clearTimeout(timer);
      var q = input.value.trim();
      if (q.length < 2) { results.hidden = true; return; }
      timer = setTimeout(function () {
        fetch('/api/city/search?q=' + encodeURIComponent(q), { credentials: 'same-origin' })
          .then(function (r) { return r.ok ? r.json() : { results: [] }; })
          .then(function (d) {
            var list = (d.results || []).slice(0, 8);
            results.innerHTML = list.length ? list.map(function (x) {
              var body = '<span class="tms-sr__type">' + esc(x.type) + '</span><span class="tms-sr__label">' + esc(x.label) + '</span>' + (x.sublabel ? '<span class="tms-sr__sub">' + esc(x.sublabel) + '</span>' : '');
              return x.url ? '<a class="tms-sr" role="option" href="' + esc(x.url) + '">' + body + '</a>' : '<div class="tms-sr" role="option">' + body + '</div>';
            }).join('') : '<div class="tms-sr tms-sr--empty">No matches</div>';
            results.hidden = false;
          })
          .catch(function () { results.innerHTML = '<div class="tms-sr tms-sr--empty">Search unavailable</div>'; results.hidden = false; });
      }, 220);
    });
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { results.hidden = true; input.blur(); }
      if (e.key === 'Enter') { var first = results.querySelector('a.tms-sr'); if (first) global.location.href = first.getAttribute('href'); }
    });
    document.addEventListener('click', function (e) { if (!results.contains(e.target) && e.target !== input) results.hidden = true; });
    document.addEventListener('keydown', function (e) {
      // Ctrl/Cmd+K focuses global search unless the page owns its own search box
      if ((e.ctrlKey || e.metaKey) && (e.key === 'k' || e.key === 'K') && !document.getElementById('ccSearch')) { e.preventDefault(); input.focus(); }
    });
  }

  function startClock() {
    function tick() {
      var now = new Date();
      var t = document.getElementById('tmsClockTime');
      var d = document.getElementById('tmsClockDate');
      if (!t) return;
      t.textContent = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
      d.textContent = now.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
    }
    tick();
    setInterval(tick, 1000);
  }

  // Service chips + sidebar status reflect /api/monitoring/metrics — never a constant
  function refreshHealth() {
    fetch('/api/monitoring/metrics', { credentials: 'include' }).then(function (r) { return r.json(); }).then(function (m) {
      var comps = m.components || {};
      SERVICES.forEach(function (s) {
        var el = document.querySelector('.tms-svc[data-svc="' + s.key + '"]');
        if (!el) return;
        var st = comps[s.key] && comps[s.key].state;
        el.querySelector('.tms-svc__dot').setAttribute('data-state', stateCls(st));
        el.querySelector('.tms-svc__state').textContent = stateText(st);
        el.title = s.label + ': ' + (st || 'UNKNOWN');
      });
      var box = document.getElementById('tmsSysStatus');
      if (box) {
        var bad = Object.keys(comps).filter(function (k) { return comps[k] && comps[k].state && comps[k].state !== 'HEALTHY'; });
        box.querySelector('.tms-sidebar__status-dot').setAttribute('data-state', stateCls(m.overall));
        box.querySelector('.tms-sidebar__status-text').textContent = m.overall === 'HEALTHY' ? 'All systems operational'
          : bad.length ? 'Attention: ' + bad.slice(0, 3).join(', ') : (m.overall || 'Unknown');
      }
    }).catch(function () {
      SERVICES.forEach(function (s) {
        var el = document.querySelector('.tms-svc[data-svc="' + s.key + '"]');
        if (!el) return;
        el.querySelector('.tms-svc__dot').setAttribute('data-state', s.key === 'node' ? 'bad' : 'unknown');
        el.querySelector('.tms-svc__state').textContent = s.key === 'node' ? 'Offline' : 'Unknown';
      });
      var box = document.getElementById('tmsSysStatus');
      if (box) {
        box.querySelector('.tms-sidebar__status-dot').setAttribute('data-state', 'bad');
        box.querySelector('.tms-sidebar__status-text').textContent = 'Backend unreachable';
      }
    });
  }

  function refreshUser() {
    fetch('/api/me', { credentials: 'include' }).then(function (r) { return r.ok ? r.json() : null; }).then(function (u) {
      if (!u) return;
      document.getElementById('tmsUserName').textContent = u.username;
      document.getElementById('tmsUserRole').textContent = u.role ? u.role.charAt(0).toUpperCase() + u.role.slice(1) : '';
      document.getElementById('tmsAvatar').textContent = String(u.username || '?').charAt(0).toUpperCase();
    }).catch(function () {});
  }

  function refreshBell() {
    fetch('/api/city/events', { credentials: 'include' }).then(function (r) { return r.ok ? r.json() : null; }).then(function (d) {
      if (!d) return;
      var active = (d.events || []).filter(function (e) { return e.status !== 'resolved'; });
      var badge = document.getElementById('tmsBellCount');
      var bell = document.getElementById('tmsBell');
      if (!badge) return;
      badge.hidden = !active.length;
      badge.textContent = active.length > 9 ? '9+' : String(active.length);
      bell.title = active.length ? active.length + ' active city event(s)' : 'No active city events';
    }).catch(function () {});
  }

  function openPasswordDialog() {
    var dlg = document.getElementById('tmsPwdDialog');
    if (!dlg) {
      dlg = document.createElement('dialog');
      dlg.id = 'tmsPwdDialog';
      dlg.className = 'tms-dialog';
      dlg.innerHTML = '<form method="dialog" class="tms-dialog__body">' +
        '<h2>Change password</h2>' +
        '<label class="tms-label" for="tmsPwdCur">Current password</label><input class="tms-input" id="tmsPwdCur" type="password" autocomplete="current-password" required>' +
        '<label class="tms-label" for="tmsPwdNew">New password</label><input class="tms-input" id="tmsPwdNew" type="password" autocomplete="new-password" minlength="12" required>' +
        '<p class="tms-dialog__hint">At least 12 characters with letters and digits.</p>' +
        '<div class="tms-dialog__msg" id="tmsPwdMsg" role="status"></div>' +
        '<div class="tms-dialog__actions"><button type="button" class="tms-btn tms-btn--ghost" id="tmsPwdCancel">Cancel</button><button type="submit" class="tms-btn tms-btn--primary" id="tmsPwdSave">Update password</button></div>' +
        '</form>';
      document.body.appendChild(dlg);
      dlg.querySelector('#tmsPwdCancel').addEventListener('click', function () { dlg.close(); });
      dlg.querySelector('form').addEventListener('submit', function (e) {
        e.preventDefault();
        var msg = dlg.querySelector('#tmsPwdMsg');
        msg.textContent = 'Saving…';
        msg.className = 'tms-dialog__msg';
        fetch('/api/account/password', {
          method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ currentPassword: dlg.querySelector('#tmsPwdCur').value, newPassword: dlg.querySelector('#tmsPwdNew').value }),
        }).then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); }).then(function (res) {
          msg.textContent = res.ok ? 'Password updated.' : (res.d.message || 'Update failed');
          msg.className = 'tms-dialog__msg ' + (res.ok ? 'is-ok' : 'is-err');
          if (res.ok) setTimeout(function () { dlg.close(); }, 900);
        }).catch(function () { msg.textContent = 'Network error'; msg.className = 'tms-dialog__msg is-err'; });
      });
    }
    dlg.querySelector('#tmsPwdCur').value = '';
    dlg.querySelector('#tmsPwdNew').value = '';
    dlg.querySelector('#tmsPwdMsg').textContent = '';
    dlg.showModal();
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
    icon: icon,
  };
})(typeof window !== 'undefined' ? window : globalThis);
