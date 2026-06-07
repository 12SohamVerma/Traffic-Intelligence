/**
 * Shared authentication helpers (Phase 1)
 * Preserves existing cookie-session auth flow.
 */
(function (global) {
  'use strict';

  var API_BASE = global.location ? global.location.origin : '';

  function requireAuth(options) {
    options = options || {};
    var loginPath = options.loginPath || '/login.html';
    var skipPaths = options.skipPaths || ['/login.html', '/'];

    var path = global.location.pathname || '';
    if (skipPaths.some(function (p) { return path === p || path.endsWith(p); })) {
      return Promise.resolve(null);
    }

    return fetch(API_BASE + '/api/me', { credentials: 'include' })
      .then(function (res) {
        if (res.status === 401) {
          global.location.href = loginPath;
          return null;
        }
        return res.json().catch(function () { return null; });
      })
      .catch(function () {
        global.location.href = loginPath;
        return null;
      });
  }

  function logout(options) {
    options = options || {};
    var loginPath = options.loginPath || '/login.html';
    return fetch(API_BASE + '/api/logout', { method: 'POST', credentials: 'include' })
      .then(function () {
        global.location.href = loginPath;
      })
      .catch(function () {
        global.location.href = loginPath;
      });
  }

  function bindLogoutButton(selector, options) {
    var el = typeof selector === 'string' ? document.querySelector(selector) : selector;
    if (!el) return;
    el.addEventListener('click', function () {
      logout(options);
    });
  }

  function initAuth(options) {
    options = options || {};
    return requireAuth(options).then(function (session) {
      if (options.logoutSelector) {
        bindLogoutButton(options.logoutSelector, options);
      }
      return session;
    });
  }

  global.TMSAuth = {
    requireAuth: requireAuth,
    logout: logout,
    bindLogoutButton: bindLogoutButton,
    initAuth: initAuth,
  };
})(typeof window !== 'undefined' ? window : globalThis);
