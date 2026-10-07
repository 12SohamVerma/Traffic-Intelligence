/**
 * TMSLive — Socket.IO push with polling fallback (Stage 13).
 *
 *   TMSLive.frames(render, { fallbackMs })        render(frame) on every pushed `combined_frame`
 *                                                 (same payload as GET /api/ai/combined); polls that
 *                                                 endpoint every fallbackMs while the socket is down/silent
 *   TMSLive.refreshOn(loader, { events, minIntervalMs, fallbackMs })
 *                                                 run an existing loader when any of `events` arrives
 *                                                 (throttled to minIntervalMs); poll every fallbackMs while
 *                                                 disconnected, and every slowMs (default 60 s) while connected
 *   TMSLive.status()                              { connected, transport, lastMessageAt }
 *
 * One socket per page; the client library is loaded on demand from /socket.io/socket.io.js.
 */
(function (global) {
  var socket = null;
  var loading = null;
  var lastMessageAt = 0;
  var listeners = [];
  var STALE_MS = 10000;

  function loadClient() {
    if (global.io) return Promise.resolve(global.io);
    if (loading) return loading;
    loading = new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = '/socket.io/socket.io.js';
      s.onload = function () { resolve(global.io); };
      s.onerror = function () { reject(new Error('socket.io client unavailable')); };
      document.head.appendChild(s);
    });
    return loading;
  }

  function ensureSocket() {
    if (socket) return Promise.resolve(socket);
    return loadClient().then(function (io) {
      if (socket) return socket;
      socket = io({ transports: ['websocket', 'polling'] });
      socket.onAny(function (event) {
        lastMessageAt = Date.now();
        var args = Array.prototype.slice.call(arguments, 1);
        listeners.forEach(function (l) { if (l.events.indexOf(event) >= 0) l.fn.apply(null, [event].concat(args)); });
      });
      socket.on('connect', function () { document.documentElement.setAttribute('data-live', 'push'); });
      socket.on('disconnect', function () { document.documentElement.setAttribute('data-live', 'polling'); });
      return socket;
    });
  }

  function live() {
    return !!(socket && socket.connected && Date.now() - lastMessageAt < STALE_MS);
  }

  function status() {
    return {
      connected: !!(socket && socket.connected),
      transport: socket && socket.io && socket.io.engine ? socket.io.engine.transport.name : null,
      lastMessageAt: lastMessageAt ? new Date(lastMessageAt).toISOString() : null,
      mode: live() ? 'push' : 'polling',
    };
  }

  function subscribe(events, fn) {
    listeners.push({ events: events, fn: fn });
    ensureSocket().catch(function () { /* polling fallback keeps working */ });
  }

  function frames(render, opts) {
    opts = opts || {};
    var fallbackMs = opts.fallbackMs || 5000;
    var poll = function () {
      return global.TMSApi.ai.combined().then(function (res) { if (res.ok && res.data) render(res.data); });
    };
    poll();
    subscribe(['combined_frame'], function (_e, frame) { if (frame) render(frame); });
    setInterval(function () { if (!live()) poll(); }, fallbackMs);
    return { refresh: poll };
  }

  function refreshOn(loader, opts) {
    opts = opts || {};
    var minMs = opts.minIntervalMs || 2000;
    var fallbackMs = opts.fallbackMs || 5000;
    var slowMs = opts.slowMs || 60000;
    var last = 0;
    var pending = null;
    var lastRun = Date.now();
    var run = function () {
      pending = null;
      last = Date.now();
      lastRun = last;
      try { loader(); } catch (e) { /* loader handles its own errors */ }
    };
    var trigger = function () {
      if (pending) return;
      var wait = Math.max(0, minMs - (Date.now() - last));
      pending = setTimeout(run, wait);
    };
    subscribe(opts.events || ['combined_frame'], trigger);
    setInterval(function () {
      var since = Date.now() - lastRun;
      if (!live() ? since >= fallbackMs - 50 : since >= slowMs) run();
    }, Math.min(fallbackMs, 5000));
    return { refresh: run };
  }

  global.TMSLive = { frames: frames, refreshOn: refreshOn, status: status, subscribe: subscribe };
})(typeof window !== 'undefined' ? window : globalThis);
