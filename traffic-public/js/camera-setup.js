/**
 * Camera onboarding + lane calibration workflow (admin).
 * Every value comes from /api/city/cameras*; saving writes the registry / calibration (audited).
 */
(function (global) {
  'use strict';
  var esc = global.TMSCityUI.esc;
  var S = { cams: [], sel: null, lanes: [], current: [], ground: [], world: [], guide: [], role: null };

  function req(method, url, body) {
    return fetch(url, { method: method, credentials: 'include', headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (d) { return { ok: r.ok, data: d }; }); });
  }

  function loadCams() {
    return req('GET', '/api/city/cameras').then(function (res) {
      S.cams = (res.data && res.data.cameras) || [];
      document.getElementById('csList').innerHTML = S.cams.map(function (c) {
        return '<div class="cs-cam' + (S.sel === c.id ? ' is-sel' : '') + '" tabindex="0" role="option" data-cam="' + esc(c.id) + '">' +
          '<b>' + esc(c.name) + ' <span class="cb-note">' + esc(c.id) + '</span></b><span class="cs-status cs-status--' + c.status + '">' + c.status + '</span>' +
          '<span class="cb-note">' + esc(c.sourceType) + ' · ' + esc(c.model) + (c.calibrationId ? ' · calib ' + esc(c.calibrationId) : ' · uncalibrated') + '</span>' +
          '<span class="cb-note">' + (c.lastSeen ? new Date(c.lastSeen).toLocaleTimeString() : 'never seen') + '</span>' +
          (c.health.lastError ? '<span class="cb-note cb-note--warn" style="grid-column:1/-1">' + esc(c.health.lastError) + '</span>' : '') + '</div>';
      }).join('') || '<div class="tms-empty-state">No cameras</div>';
    });
  }

  function fillForm(c) {
    var f = document.getElementById('csForm');
    f.id.value = c ? c.id : '';
    f.name.value = c ? c.name : '';
    f.lat.value = c ? c.lat : '';
    f.lng.value = c ? c.lng : '';
    f.sourceType.value = c ? c.sourceType : 'REPLAY';
    f.model.value = c ? c.model : 'CCTVLAST.pt';
    f.streamUrl.value = '';
    f.streamUrl.placeholder = c && c.streamUrl ? c.streamUrl + ' (leave empty to keep)' : 'rtsp://… · http(s)://snapshot · file in MEDIA_DIR';
    f.enabled.checked = !c || c.enabled;
  }

  function select(id) {
    S.sel = id;
    var c = S.cams.filter(function (x) { return x.id === id; })[0];
    fillForm(c);
    loadCams();
    document.getElementById('csFrame').src = '/api/city/cameras/' + encodeURIComponent(id) + '/frame.jpg?t=' + Date.now();
    req('GET', '/api/city/cameras/' + encodeURIComponent(id) + '/calibration').then(function (res) {
      var d = res.data || {};
      S.guide = d.vehiclePositions || [];
      var cal = d.calibration;
      S.lanes = cal ? cal.lanes.map(function (l) { return { laneId: l.laneId, direction: l.direction, polygon: l.polygon }; }) : [];
      S.ground = cal && cal.groundPlane ? cal.groundPlane.imagePoints.slice() : [];
      S.world = cal && cal.groundPlane ? cal.groundPlane.worldPoints.slice() : [];
      S.current = [];
      document.getElementById('csCalStatus').innerHTML = cal
        ? '<span class="cb-badge cb-badge--live">CALIBRATED v' + cal.version + '</span>' + (cal.metric ? ' <span class="cb-note">metric · visible ' + cal.visibleLengthM + ' m</span>' : ' <span class="cb-note">no ground plane</span>')
        : '<span class="cb-badge cb-badge--none">UNCALIBRATED</span>';
      renderAll();
    });
    req('GET', '/api/city/cameras/' + encodeURIComponent(id) + '/speed').then(function (res) {
      var s = res.data || {};
      document.getElementById('csSpeed').textContent = s.status === 'ESTIMATED'
        ? s.estimatedSpeedKmh + ' km/h · confidence ' + Math.round(s.speedConfidence * 100) + '% · ' + s.tracksUsed + ' track(s) · ' + (s.source || '')
        : 'UNKNOWN — ' + (s.reason || 'no estimate');
    });
  }

  // ---------- canvas ----------
  function renderAll() {
    var cv = document.getElementById('csCanvas');
    var g = cv.getContext('2d');
    g.clearRect(0, 0, 640, 640);
    g.fillStyle = 'rgba(0, 217, 255, 0.55)';
    S.guide.forEach(function (p) { g.beginPath(); g.arc(p[0] * 640, p[1] * 640, 2.2, 0, Math.PI * 2); g.fill(); });
    var colors = ['#22C55E', '#FFB020', '#168BFF', '#EC4899', '#A855F7', '#14B8A6'];
    S.lanes.forEach(function (l, i) { drawPoly(g, l.polygon, colors[i % colors.length], l.laneId + ' ' + l.direction, true); });
    if (S.current.length) drawPoly(g, S.current, '#FFFFFF', 'drawing…', false);
    S.ground.forEach(function (p, i) {
      g.fillStyle = '#FF4560'; g.beginPath(); g.arc(p[0] * 640, p[1] * 640, 5, 0, Math.PI * 2); g.fill();
      g.fillStyle = '#fff'; g.font = '700 12px monospace'; g.fillText('G' + (i + 1), p[0] * 640 + 7, p[1] * 640 - 7);
    });
    document.getElementById('csLanes').innerHTML = S.lanes.length ? S.lanes.map(function (l, i) {
      return '<div class="cb-row">' + esc(l.laneId) + ' · ' + esc(l.direction) + ' · ' + l.polygon.length + ' pts <button type="button" class="cb-btn" data-del-lane="' + i + '">Remove</button></div>';
    }).join('') : 'No lanes drawn';
    var tb = document.querySelector('#csGp tbody');
    tb.innerHTML = S.ground.map(function (p, i) {
      var w = S.world[i] || ['', ''];
      return '<tr><td>G' + (i + 1) + '</td><td>' + p[0].toFixed(3) + ', ' + p[1].toFixed(3) + '</td><td><input type="number" step="any" data-w="' + i + ',0" value="' + w[0] + '" aria-label="east metres G' + (i + 1) + '"></td><td><input type="number" step="any" data-w="' + i + ',1" value="' + w[1] + '" aria-label="north metres G' + (i + 1) + '"></td></tr>';
    }).join('');
  }

  function drawPoly(g, pts, color, label, closed) {
    g.strokeStyle = color; g.lineWidth = 2; g.fillStyle = color + '33';
    g.beginPath();
    pts.forEach(function (p, i) { var x = p[0] * 640; var y = p[1] * 640; if (i) g.lineTo(x, y); else g.moveTo(x, y); });
    if (closed) { g.closePath(); g.fill(); }
    g.stroke();
    if (pts[0]) { g.fillStyle = '#fff'; g.font = '700 11px monospace'; g.fillText(label, pts[0][0] * 640 + 4, pts[0][1] * 640 + 14); }
  }

  function canvasPoint(e) {
    var r = e.target.getBoundingClientRect();
    return [Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)), Math.max(0, Math.min(1, (e.clientY - r.top) / r.height))];
  }

  function msg(id, text, warn) { var el = document.getElementById(id); el.textContent = text; el.className = 'cb-note' + (warn ? ' cb-note--warn' : '') + (id === 'csMsg' ? ' wide' : ''); }

  function bind() {
    document.getElementById('csList').addEventListener('click', function (e) { var t = e.target.closest('[data-cam]'); if (t) select(t.dataset.cam); });
    document.getElementById('csList').addEventListener('keydown', function (e) { var t = e.target.closest('[data-cam]'); if (t && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); select(t.dataset.cam); } });
    document.getElementById('csForm').addEventListener('submit', function (e) {
      e.preventDefault();
      var f = e.target;
      var cur = S.cams.filter(function (x) { return x.id === f.id.value; })[0];
      var body = { id: f.id.value.trim(), name: f.name.value.trim(), lat: Number(f.lat.value), lng: Number(f.lng.value), sourceType: f.sourceType.value, model: f.model.value, enabled: f.enabled.checked };
      if (f.streamUrl.value.trim()) body.streamUrl = f.streamUrl.value.trim();
      else if (cur && cur.sourceType === body.sourceType && body.sourceType !== 'REPLAY') { msg('csMsg', 'Re-enter the stream URL to save (stored credentials are never sent to the browser).', true); return; }
      req('POST', '/api/city/cameras', body).then(function (res) {
        msg('csMsg', res.ok ? 'Saved ' + body.id + ' — status ' + res.data.camera.status + ' until a frame is read.' : (res.data.error || res.data.message || 'Failed'), !res.ok);
        S.sel = body.id; loadCams();
      });
    });
    document.getElementById('csTest').addEventListener('click', function () {
      if (!S.sel) return;
      msg('csMsg', 'Testing ' + S.sel + '…');
      req('POST', '/api/city/cameras/' + encodeURIComponent(S.sel) + '/test').then(function (res) {
        var d = res.data || {};
        msg('csMsg', res.ok && d.ok ? 'Connected: ' + d.status + ' · ' + d.detections + ' detections · ' + d.latencyMs + ' ms' : 'Failed: ' + (d.error || d.message || 'not permitted') + (d.status ? ' → ' + d.status : ''), !(res.ok && d.ok));
        loadCams();
      });
    });
    document.getElementById('csRemove').addEventListener('click', function () {
      if (!S.sel || !global.confirm('Disable/remove camera ' + S.sel + '?')) return;
      req('DELETE', '/api/city/cameras/' + encodeURIComponent(S.sel)).then(function (res) { msg('csMsg', res.ok ? 'Done' : (res.data.error || 'Failed'), !res.ok); loadCams(); });
    });
    var cv = document.getElementById('csCanvas');
    cv.addEventListener('click', function (e) {
      var p = canvasPoint(e);
      if (document.getElementById('csMode').value === 'ground') {
        if (S.ground.length >= 4) { msg('csCalMsg', 'Already 4 ground points — Clear to restart.', true); return; }
        S.ground.push(p); S.world.push(['', '']);
      } else {
        S.current.push(p);
      }
      renderAll();
    });
    document.getElementById('csFinish').addEventListener('click', function () {
      if (S.current.length < 3) { msg('csCalMsg', 'A lane needs at least 3 points.', true); return; }
      var id = document.getElementById('csLaneId').value.trim();
      S.lanes.push({ laneId: id, direction: document.getElementById('csDir').value, polygon: S.current.map(function (p) { return [Math.round(p[0] * 1000) / 1000, Math.round(p[1] * 1000) / 1000]; }) });
      S.current = [];
      var m = id.match(/^(.*?)(\d+)$/);
      document.getElementById('csLaneId').value = m ? m[1] + (Number(m[2]) + 1) : id + '2';
      renderAll();
    });
    document.getElementById('csUndo').addEventListener('click', function () {
      if (document.getElementById('csMode').value === 'ground') { S.ground.pop(); S.world.pop(); } else S.current.pop();
      renderAll();
    });
    document.getElementById('csClear').addEventListener('click', function () { S.current = []; S.lanes = []; S.ground = []; S.world = []; renderAll(); });
    document.getElementById('csLanes').addEventListener('click', function (e) { var t = e.target.closest('[data-del-lane]'); if (t) { S.lanes.splice(Number(t.dataset.delLane), 1); renderAll(); } });
    document.getElementById('csGp').addEventListener('input', function (e) {
      var k = e.target.dataset.w; if (!k) return;
      var ij = k.split(','); S.world[Number(ij[0])][Number(ij[1])] = e.target.value === '' ? '' : Number(e.target.value);
    });
    document.getElementById('csSaveCal').addEventListener('click', function () {
      if (!S.sel) return;
      var body = { lanes: S.lanes };
      if (S.ground.length) {
        if (S.ground.length !== 4 || S.world.some(function (w) { return w[0] === '' || w[1] === ''; })) { msg('csCalMsg', 'Ground plane needs 4 points with east/north metres (or none).', true); return; }
        body.groundPlane = { imagePoints: S.ground.map(function (p) { return [Math.round(p[0] * 1000) / 1000, Math.round(p[1] * 1000) / 1000]; }), worldPoints: S.world };
      }
      req('PUT', '/api/city/cameras/' + encodeURIComponent(S.sel) + '/calibration', body).then(function (res) {
        msg('csCalMsg', res.ok ? 'Saved calibration v' + res.data.calibration.version + (res.data.calibration.metric ? ' (metric, visible ' + res.data.calibration.visibleLengthM + ' m)' : ' (no ground plane — speed stays UNKNOWN)') : (res.data.error || res.data.message || 'Failed'), !res.ok);
        if (res.ok) select(S.sel);
      });
    });
    document.getElementById('csDelCal').addEventListener('click', function () {
      if (!S.sel || !global.confirm('Delete calibration for ' + S.sel + '?')) return;
      req('DELETE', '/api/city/cameras/' + encodeURIComponent(S.sel) + '/calibration').then(function () { select(S.sel); });
    });
  }

  function init() {
    bind();
    global.TMSApi.me().then(function (res) {
      S.role = res.ok && res.data ? res.data.role : null;
      document.getElementById('csRole').textContent = S.role === 'admin' ? '' : '(read-only: admin role required to change)';
    });
    loadCams().then(function () { if (S.cams[0]) select(S.cams[0].id); });
    // camera status is pushed (camera_status); slow poll as a fallback
    if (global.TMSLive) global.TMSLive.refreshOn(loadCams, { events: ['camera_status'], minIntervalMs: 1000, fallbackMs: 15000 });
    else setInterval(loadCams, 15000);
  }

  global.TMSCameraSetup = { init: init };
})(typeof window !== 'undefined' ? window : globalThis);
