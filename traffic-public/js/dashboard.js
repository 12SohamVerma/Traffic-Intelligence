/**
 * Dashboard (master design reference) — every value comes from the live API:
 *   /api/city/state        roads (geometry + congestion), cameras (status), intersections, weather, dataState
 *   /api/city/congestion   per-road vehicles by class, detector confidence, measured speed
 *   /api/city/events       incidents / events (active + last 24 h)
 *   /api/city/history      24 h trend (per-hour buckets from city_observations)
 *   /api/city/cameras/:id/frame.jpg   each camera's own last annotated frame
 *   combined_frame (Socket.IO, /api/ai/combined fallback)   coordinator recommendations, LLM summary, warnings
 * Missing data is shown as "—" / "No live data available", never filled in.
 */
(function (global) {
  'use strict';

  var LEVEL_COLOR = { free: '#00E69A', light: '#00E69A', moderate: '#FFB020', heavy: '#FF7A2F', severe: '#FF4560', unknown: '#4A5E73' };
  var LEVEL_NAME = { free: 'Free flow', light: 'Low', moderate: 'Medium', heavy: 'High', severe: 'Severe', unknown: 'No data' };
  var CLASS_COLOR = { car: '#00D9FF', motorbike: '#168BFF', motorcycle: '#168BFF', bus: '#FFB020', truck: '#9B7BFF', bicycle: '#00E69A', person: '#91A4BB' };
  var EMPTY = 'No live data available';
  var S = { state: null, segments: [], events: [], history: null, frame: null, map: null, layers: null, fitted: false };

  function $(id) { return document.getElementById(id); }
  function esc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  function levelOf(score) {
    if (score == null || !isFinite(score)) return 'unknown';
    return score < 0.2 ? 'free' : score < 0.4 ? 'light' : score < 0.6 ? 'moderate' : score < 0.8 ? 'heavy' : 'severe';
  }
  function fmtInt(n) { return n == null ? '—' : Math.round(n).toLocaleString(); }
  function ago(ts) {
    var s = Math.max(0, (Date.now() - Date.parse(ts)) / 1000);
    return s < 60 ? Math.round(s) + ' s ago' : s < 3600 ? Math.round(s / 60) + ' min ago' : s < 86400 ? Math.round(s / 3600) + ' h ago' : Math.round(s / 86400) + ' d ago';
  }
  function json(url) {
    return fetch(url, { credentials: 'same-origin' }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    });
  }
  function provBadge(p) {
    if (!p) return '';
    var map = { live: ['LIVE', 'live'], replay: ['REPLAY', 'replay'], none: ['NO DATA', 'none'] };
    var m = map[p] || [String(p).toUpperCase(), 'none'];
    return '<span class="db-prov db-prov--' + m[1] + '">' + m[0] + '</span>';
  }

  // ---------- sparkline / bars ----------
  function spark(svg, values, color) {
    if (!svg) return;
    var v = values.filter(function (x) { return x != null && isFinite(x); });
    if (v.length < 2) { svg.innerHTML = ''; return; }
    var min = Math.min.apply(null, v); var max = Math.max.apply(null, v); var span = max - min || 1;
    var pts = v.map(function (x, i) { return (i / (v.length - 1) * 100).toFixed(1) + ',' + (28 - ((x - min) / span) * 24).toFixed(1); });
    svg.innerHTML = '<polyline points="' + pts.join(' ') + '" fill="none" stroke="' + color + '" stroke-width="1.8" vector-effect="non-scaling-stroke" stroke-linejoin="round"/>';
  }
  function bars(el, items) {
    if (!el) return;
    el.innerHTML = items.map(function (it) {
      return '<i style="height:' + Math.max(12, Math.round(it.h * 100)) + '%;background:' + it.c + '" title="' + esc(it.t) + '"></i>';
    }).join('');
  }

  // ---------- header + KPIs ----------
  function renderHeader() {
    var st = S.state; if (!st) return;
    var ds = st.dataState || {};
    $('dbProv').innerHTML = provBadge(!ds.observedSegments ? 'none' : ds.live ? 'live' : 'replay');
    var place = (st.intersections || []).map(function (i) { return i.place && i.place.city; }).filter(Boolean)[0];
    if (place) { $('dbCity').hidden = false; $('dbCityName').textContent = place; }

    var w = st.weather || {};
    if (w.available) {
      $('dbTemp').textContent = Math.round(w.temperatureC) + '°C';
      $('dbCond').textContent = w.condition ? w.condition.charAt(0).toUpperCase() + w.condition.slice(1) : '';
      $('dbWeather').title = w.label || '';
    } else {
      $('dbTemp').textContent = '—';
      $('dbCond').textContent = 'Weather unavailable';
    }

    var cams = st.cameras || [];
    var reporting = cams.filter(function (c) { return c.status === 'LIVE' || c.status === 'REPLAY'; });
    $('dbCamCount').textContent = cams.length;
    $('dbJunctions').textContent = (st.intersections || []).length;
    var active = S.events.filter(function (e) { return e.status !== 'resolved'; });
    $('dbIncidentCount').textContent = active.length;

    // KPI: vehicles
    var observed = S.segments.filter(function (s) { return !s.stale && s.vehicleCount != null; });
    var total = observed.reduce(function (a, s) { return a + s.vehicleCount; }, 0);
    $('kVehicles').textContent = observed.length ? fmtInt(total) : '—';
    var hb = (S.history && S.history.buckets) || [];
    var prev = hb.length >= 2 ? hb[hb.length - 2].vehicles : null;
    var dEl = $('kVehiclesDelta');
    if (observed.length && prev) {
      var pct = Math.round(((total - prev) / prev) * 100);
      dEl.innerHTML = '<span class="' + (pct >= 0 ? 'up' : 'down') + '">' + (pct >= 0 ? '↑ ' : '↓ ') + Math.abs(pct) + '%</span> vs previous hour';
    } else {
      dEl.textContent = observed.length ? observed.length + ' road(s) observed' : EMPTY;
    }
    spark($('sVehicles'), hb.map(function (b) { return b.vehicles; }), '#00D9FF');

    // KPI: speed (only measured — calibrated cameras with tracking)
    var speeds = observed.map(function (s) { return s.speedKmh; }).filter(function (x) { return x != null; });
    if (speeds.length) {
      $('kSpeed').innerHTML = Math.round(speeds.reduce(function (a, x) { return a + x; }, 0) / speeds.length) + '<small> km/h</small>';
      $('kSpeedNote').textContent = speeds.length + ' calibrated camera(s)';
    } else {
      $('kSpeed').textContent = '—';
      $('kSpeedNote').textContent = ds.live ? 'no calibrated camera' : 'not measurable on replay frames';
    }
    spark($('sSpeed'), hb.map(function (b) { return b.speedKmh; }), '#FF4560');

    // KPI: congestion
    var scored = observed.filter(function (s) { return s.score != null; });
    var mean = scored.length ? scored.reduce(function (a, s) { return a + s.score; }, 0) / scored.length : null;
    var lvl = levelOf(mean);
    $('kCongestion').textContent = mean == null ? '—' : LEVEL_NAME[lvl];
    $('kCongestion').style.color = mean == null ? '' : LEVEL_COLOR[lvl];
    $('kCongestionNote').textContent = mean == null ? EMPTY : 'mean score ' + Math.round(mean * 100) + '% · ' + scored.length + ' road(s)';
    bars($('bCongestion'), scored.map(function (s) { return { h: s.score, c: LEVEL_COLOR[levelOf(s.score)], t: (s.roadName || s.cameraId) + ' ' + Math.round(s.score * 100) + '%' }; }));

    // KPI: cameras
    $('kCameras').innerHTML = reporting.length + '<small> / ' + cams.length + '</small>';
    var offline = cams.length - reporting.length;
    $('kCamerasNote').innerHTML = !cams.length ? 'none configured' : offline
      ? '<span class="down">● ' + offline + ' not reporting</span>' : '<span class="up">● Healthy</span>';
    bars($('bCameras'), cams.map(function (c) { var ok = c.status === 'LIVE' || c.status === 'REPLAY'; return { h: ok ? 1 : 0.25, c: ok ? '#00E69A' : '#4A5E73', t: c.name + ': ' + c.status }; }));

    // KPI: incidents in the last 24 h
    var since = Date.now() - 86400000;
    var day = S.events.filter(function (e) { return Date.parse(e.firstSeen || e.timestamp) >= since; });
    $('kIncidents').textContent = day.length;
    var fresh = day.filter(function (e) { return Date.now() - Date.parse(e.firstSeen || e.timestamp) < 3600000; }).length;
    $('kIncidentsNote').innerHTML = fresh ? '<span class="down">↑ ' + fresh + ' in the last hour</span>' : active.length + ' active';
    var perHour = []; for (var h = 23; h >= 0; h--) {
      var from = Date.now() - (h + 1) * 3600000; var to = from + 3600000;
      perHour.push(day.filter(function (e) { var t = Date.parse(e.firstSeen || e.timestamp); return t >= from && t < to; }).length);
    }
    spark($('sIncidents'), perHour, '#FF4560');
  }

  // ---------- map ----------
  function initMap() {
    if (S.map || !global.L) return;
    S.map = L.map('dbMap', { zoomControl: true, attributionControl: true, scrollWheelZoom: false });
    L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}', {
      attribution: 'Tiles &copy; Esri, &copy; OpenStreetMap contributors', maxNativeZoom: 16, maxZoom: 19,
    }).addTo(S.map);
    L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}', { maxNativeZoom: 16, maxZoom: 19 }).addTo(S.map);
    S.layers = { roads: L.layerGroup().addTo(S.map), cams: L.layerGroup().addTo(S.map), events: L.layerGroup().addTo(S.map) };
    S.map.setView([20, 78], 4);
  }

  function renderMap() {
    initMap();
    var st = S.state; if (!st || !S.map) return;
    var ds = st.dataState || {};
    $('dbMapProv').innerHTML = provBadge(!ds.observedSegments ? 'none' : ds.live ? 'live' : 'replay');
    S.layers.roads.clearLayers(); S.layers.cams.clearLayers(); S.layers.events.clearLayers();
    var bounds = [];
    (st.roads || []).forEach(function (r) {
      var lvl = r.state && !r.state.stale ? r.state.congestionLevel : 'unknown';
      var col = LEVEL_COLOR[lvl] || LEVEL_COLOR.unknown;
      var pts = (r.geometry || []).map(function (p) { return [p.lat, p.lng]; });
      if (pts.length < 2 && r.lat != null) pts = [[r.lat, r.lng]];
      pts.forEach(function (p) { bounds.push(p); });
      var tip = '<b>' + esc(r.displayName) + '</b><br>' + (r.state ? esc(LEVEL_NAME[lvl]) + ' · ' + r.state.vehicleCount + ' vehicles · ' + Math.round((r.state.congestionScore || 0) * 100) + '%' : EMPTY);
      if (pts.length >= 2) {
        L.polyline(pts, { color: col, weight: 9, opacity: 0.18 }).addTo(S.layers.roads);
        L.polyline(pts, { color: col, weight: 4, opacity: 0.95 }).bindTooltip(tip, { sticky: true, className: 'db-tip' }).addTo(S.layers.roads);
      }
    });
    (st.cameras || []).forEach(function (c) {
      if (c.lat == null) return;
      bounds.push([c.lat, c.lng]);
      var ok = c.status === 'LIVE' || c.status === 'REPLAY';
      L.marker([c.lat, c.lng], { icon: L.divIcon({ className: 'db-cam-pin' + (ok ? '' : ' is-off'), html: '<span></span>', iconSize: [22, 22] }) })
        .bindTooltip('<b>' + esc(c.name) + '</b><br>' + esc(c.status) + ' · ' + esc(c.model || ''), { className: 'db-tip' })
        .on('click', function () { global.location.href = '/traffic-digital-twin.html?focus=camera:' + encodeURIComponent(c.id); })
        .addTo(S.layers.cams);
    });
    S.events.filter(function (e) { return e.status !== 'resolved' && e.latitude != null; }).forEach(function (e) {
      L.marker([e.latitude, e.longitude], { icon: L.divIcon({ className: 'db-evt-pin db-evt-pin--' + esc(e.severity), html: '<span>!</span>', iconSize: [24, 24] }) })
        .bindTooltip('<b>' + esc(e.description || e.type) + '</b><br>' + esc(e.severity) + ' · ' + ago(e.firstSeen || e.timestamp), { className: 'db-tip' })
        .addTo(S.layers.events);
    });
    if (!S.fitted && bounds.length) { S.map.fitBounds(bounds, { padding: [24, 24], maxZoom: 15 }); S.fitted = true; }
  }

  // ---------- trend chart ----------
  function renderTrend() {
    var el = $('dbTrend');
    var h = S.history;
    var metric = $('dbTrendMetric').value;
    $('dbTrendLabel').textContent = metric === 'score' ? 'Congestion score' : 'Vehicle count';
    if (!h || !h.available || h.buckets.length < 2) {
      el.innerHTML = '<div class="tms-empty-state tms-empty-state--center">' + (h && h.buckets && h.buckets.length === 1 ? 'Collecting history — one hour recorded so far.' : EMPTY) + '</div>';
      $('dbTrendNote').textContent = '';
      return;
    }
    var b = h.buckets;
    var W = 520; var H = 220; var L = 36; var R = 36; var T = 10; var B = 26;
    var ys = b.map(function (x) { return metric === 'score' ? x.score * 100 : x.vehicles; });
    var sp = b.map(function (x) { return x.speedKmh; });
    var hasSpeed = sp.some(function (x) { return x != null; });
    var yMax = Math.max.apply(null, ys) * 1.15 || 1;
    var sMax = hasSpeed ? Math.max.apply(null, sp.filter(function (x) { return x != null; })) * 1.2 : 1;
    var t0 = Date.parse(b[0].t); var t1 = Date.parse(b[b.length - 1].t); var tSpan = t1 - t0 || 1;
    function X(t) { return L + ((Date.parse(t) - t0) / tSpan) * (W - L - R); }
    function Y(v) { return T + (1 - v / yMax) * (H - T - B); }
    function YS(v) { return T + (1 - v / sMax) * (H - T - B); }
    function path(vals, yf) {
      var d = ''; var pen = false;
      vals.forEach(function (v, i) { if (v == null) { pen = false; return; } d += (pen ? 'L' : 'M') + X(b[i].t).toFixed(1) + ',' + yf(v).toFixed(1); pen = true; });
      return d;
    }
    var grid = ''; for (var g = 0; g <= 4; g++) {
      var gv = (yMax / 4) * g; var gy = Y(gv);
      grid += '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + gy + '" y2="' + gy + '" class="db-grid"/><text x="' + (L - 6) + '" y="' + (gy + 3) + '" class="db-axis" text-anchor="end">' + Math.round(gv) + '</text>';
      if (hasSpeed) grid += '<text x="' + (W - R + 6) + '" y="' + (gy + 3) + '" class="db-axis">' + Math.round((sMax / 4) * g) + '</text>';
    }
    var ticks = ''; var step = Math.max(1, Math.ceil(b.length / 6));
    b.forEach(function (x, i) { if (i % step === 0 || i === b.length - 1) { var d = new Date(x.t); ticks += '<text x="' + X(x.t) + '" y="' + (H - 6) + '" class="db-axis" text-anchor="middle">' + String(d.getHours()).padStart(2, '0') + ':00</text>'; } });
    var main = path(ys, Y);
    var area = main + 'L' + X(b[b.length - 1].t).toFixed(1) + ',' + (H - B) + 'L' + X(b[0].t).toFixed(1) + ',' + (H - B) + 'Z';
    el.innerHTML = '<svg viewBox="0 0 ' + W + ' ' + H + '" class="db-chart" role="img" aria-label="Traffic trend, last 24 hours">' +
      '<defs><linearGradient id="dbArea" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="#00D9FF" stop-opacity=".28"/><stop offset="1" stop-color="#00D9FF" stop-opacity="0"/></linearGradient></defs>' +
      grid + ticks + '<path d="' + area + '" fill="url(#dbArea)"/><path d="' + main + '" class="db-line"/>' +
      (hasSpeed ? '<path d="' + path(sp, YS) + '" class="db-line db-line--speed"/>' : '') +
      '<line id="dbHoverLine" class="db-hover" opacity="0" y1="' + T + '" y2="' + (H - B) + '" x1="-10" x2="-10"/>' +
      '<circle id="dbHoverDot" r="4" class="db-hover-dot" cx="-10" cy="-10" opacity="0"/></svg><div class="db-tooltip" id="dbTip" hidden></div>';
    var svg = el.querySelector('svg');
    svg.addEventListener('mousemove', function (ev) {
      var rect = svg.getBoundingClientRect();
      var x = ((ev.clientX - rect.left) / rect.width) * W;
      var i = 0; var best = Infinity;
      b.forEach(function (bk, j) { var d = Math.abs(X(bk.t) - x); if (d < best) { best = d; i = j; } });
      var cx = X(b[i].t);
      $('dbHoverLine').setAttribute('x1', cx); $('dbHoverLine').setAttribute('x2', cx); $('dbHoverLine').setAttribute('opacity', 1);
      $('dbHoverDot').setAttribute('cx', cx); $('dbHoverDot').setAttribute('cy', Y(ys[i])); $('dbHoverDot').setAttribute('opacity', 1);
      var tip = $('dbTip');
      tip.hidden = false;
      tip.innerHTML = '<b>' + new Date(b[i].t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + '</b>' +
        '<span><i style="background:var(--primary)"></i>' + (metric === 'score' ? 'Congestion: ' + Math.round(ys[i]) + '%' : 'Vehicles: ' + fmtInt(ys[i])) + '</span>' +
        '<span><i style="background:var(--accent-purple)"></i>Avg speed: ' + (sp[i] == null ? 'not measured' : sp[i] + ' km/h') + '</span>' +
        '<span class="db-tooltip__sub">' + b[i].cameras + ' camera(s), ' + b[i].samples + ' samples</span>';
      var left = (cx / W) * rect.width;
      tip.style.left = Math.min(rect.width - 170, Math.max(0, left + 12)) + 'px';
    });
    svg.addEventListener('mouseleave', function () { $('dbTip').hidden = true; $('dbHoverLine').setAttribute('opacity', 0); $('dbHoverDot').setAttribute('opacity', 0); });
    $('dbTrendNote').textContent = (h.provenance || []).map(function (p) { return p.toUpperCase(); }).join(', ') + ' observations · ' +
      (hasSpeed ? 'speed from calibrated cameras' : 'speed not measured in this period') + ' · hourly buckets';
  }

  // ---------- distribution + detections ----------
  function classTotals() {
    var t = {};
    S.segments.filter(function (s) { return !s.stale; }).forEach(function (s) {
      Object.keys(s.vehiclesByClass || {}).forEach(function (k) { t[k] = (t[k] || 0) + s.vehiclesByClass[k]; });
    });
    return Object.keys(t).map(function (k) { return { cls: k, n: t[k] }; }).sort(function (a, b) { return b.n - a.n; });
  }

  function renderDistribution() {
    var list = classTotals();
    var total = list.reduce(function (a, x) { return a + x.n; }, 0);
    var el = $('dbDonut');
    if (!total) { el.innerHTML = '<div class="tms-empty-state tms-empty-state--center">' + EMPTY + '</div>'; return; }
    var R = 54; var C = 2 * Math.PI * R; var off = 0;
    var arcs = list.map(function (x) {
      var len = (x.n / total) * C;
      var seg = '<circle r="' + R + '" cx="70" cy="70" fill="none" stroke="' + (CLASS_COLOR[x.cls] || '#91A4BB') + '" stroke-width="14" stroke-dasharray="' + Math.max(0, len - 2).toFixed(2) + ' ' + (C - Math.max(0, len - 2)).toFixed(2) + '" stroke-dashoffset="' + (-off).toFixed(2) + '" transform="rotate(-90 70 70)"/>';
      off += len;
      return seg;
    }).join('');
    el.innerHTML = '<svg viewBox="0 0 140 140" class="db-donut__svg" role="img" aria-label="Vehicle distribution"><circle r="' + R + '" cx="70" cy="70" fill="none" stroke="#101C2B" stroke-width="14"/>' + arcs +
      '<text x="70" y="68" text-anchor="middle" class="db-donut__total">' + fmtInt(total) + '</text><text x="70" y="85" text-anchor="middle" class="db-donut__label">Vehicles</text></svg>' +
      '<ul class="db-donut__legend">' + list.map(function (x) {
        return '<li><i style="background:' + (CLASS_COLOR[x.cls] || '#91A4BB') + '"></i><span>' + esc(x.cls.charAt(0).toUpperCase() + x.cls.slice(1)) + '</span><b>' + Math.round((x.n / total) * 100) + '%</b></li>';
      }).join('') + '</ul>';
  }

  function renderDetections() {
    var list = classTotals();
    var total = list.reduce(function (a, x) { return a + x.n; }, 0);
    var observed = S.segments.filter(function (s) { return !s.stale; });
    var ds = (S.state && S.state.dataState) || {};
    $('dbDetProv').innerHTML = provBadge(!ds.observedSegments ? 'none' : ds.live ? 'live' : 'replay');
    $('dbDetections').innerHTML = total ? '<ul class="db-detlist">' + list.map(function (x) {
      return '<li><i style="background:' + (CLASS_COLOR[x.cls] || '#91A4BB') + '"></i><span>' + esc(x.cls.charAt(0).toUpperCase() + x.cls.slice(1)) + '</span><b>' + x.n + '</b></li>';
    }).join('') + '<li class="db-detlist__total"><span>Total</span><b>' + total + '</b></li></ul>' : '<div class="tms-empty-state">' + EMPTY + '</div>';
    var confs = observed.map(function (s) { return s.confidence; }).filter(function (c) { return c != null; });
    var conf = confs.length ? confs.reduce(function (a, c) { return a + c; }, 0) / confs.length : null;
    $('dbConf').textContent = conf == null ? '—' : conf.toFixed(2);
    $('dbConfBar').style.width = conf == null ? '0' : Math.round(conf * 100) + '%';
  }

  // ---------- feeds / incidents / insights ----------
  function renderFeeds() {
    var cams = ((S.state && S.state.cameras) || []).slice().sort(function (a, b) {
      var ra = a.status === 'LIVE' ? 0 : a.status === 'REPLAY' ? 1 : 2; var rb = b.status === 'LIVE' ? 0 : b.status === 'REPLAY' ? 1 : 2;
      return ra - rb;
    }).slice(0, 4);
    var el = $('dbFeeds');
    if (!cams.length) { el.innerHTML = '<div class="tms-empty-state">No cameras configured</div>'; return; }
    var have = {};
    el.querySelectorAll('[data-cam]').forEach(function (n) { have[n.dataset.cam] = n; });
    var html = cams.map(function (c) {
      var road = (S.state.roads || []).filter(function (r) { return (r.cameraIds || []).indexOf(c.id) >= 0; })[0];
      var st = String(c.status || 'UNKNOWN');
      var stamp = c.lastSeen ? encodeURIComponent(c.lastSeen) : '0';
      return '<a class="db-feed" data-cam="' + esc(c.id) + '" href="/traffic-digital-twin.html?focus=camera:' + encodeURIComponent(c.id) + '">' +
        '<div class="db-feed__img">' + (st === 'LIVE' || st === 'REPLAY'
          ? '<img alt="Latest annotated frame from ' + esc(c.name) + '" loading="lazy" src="/api/city/cameras/' + encodeURIComponent(c.id) + '/frame.jpg?ts=' + stamp + '" onerror="this.replaceWith(Object.assign(document.createElement(\'span\'),{className:\'db-feed__none\',textContent:\'No frame yet\'}))">'
          : '<span class="db-feed__none">' + esc(st === 'OFFLINE' ? 'Offline' : 'No frame') + '</span>') + '</div>' +
        '<div class="db-feed__meta"><div><b>' + esc(c.id.toUpperCase()) + '</b><span>' + esc(road ? road.displayName : c.name) + '</span></div>' +
        '<span class="db-feed__st db-feed__st--' + st.toLowerCase() + '">● ' + esc(st === 'LIVE' ? 'Live' : st === 'REPLAY' ? 'Replay' : st === 'OFFLINE' ? 'Offline' : 'Unknown') + '</span></div></a>';
    }).join('');
    // avoid re-downloading identical frames: only replace when the frame timestamp changed
    var sig = cams.map(function (c) { return c.id + '@' + c.lastSeen + c.status; }).join('|');
    if (el.dataset.sig !== sig) { el.innerHTML = html; el.dataset.sig = sig; }
  }

  var SEV_RANK = { critical: 0, high: 1, medium: 2, low: 3 };
  function renderIncidents() {
    var active = S.events.filter(function (e) { return e.status !== 'resolved'; })
      .sort(function (a, b) { return (SEV_RANK[a.severity] || 9) - (SEV_RANK[b.severity] || 9) || Date.parse(b.timestamp) - Date.parse(a.timestamp); });
    $('dbIncidents').innerHTML = active.length ? '<ul class="db-inc">' + active.slice(0, 5).map(function (e) {
      var sev = String(e.severity || 'low').toLowerCase();
      return '<li><span class="db-inc__ic db-inc__ic--' + esc(sev) + '">' +
        '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><path d="M12 3 2 20h20L12 3z"/><path d="M12 10v4M12 17h.01"/></svg></span>' +
        '<button type="button" class="db-inc__txt" data-why-event="' + esc(e.eventId) + '"><b>' + esc(e.description || e.type) + '</b><span>' + esc((e.sources || []).join(' + ')) + ' · ' + ago(e.firstSeen || e.timestamp) + '</span></button>' +
        '<span class="db-sev db-sev--' + esc(sev) + '">' + esc(sev.charAt(0).toUpperCase() + sev.slice(1)) + '</span></li>';
    }).join('') + '</ul>' : '<div class="tms-empty-state">No active incidents</div>';
  }

  function renderInsights(frame) {
    if (frame) S.frame = frame;
    var f = S.frame; if (!f) return;
    var items = [];
    ((f.multiAgent && f.multiAgent.recommendations) || []).slice(0, 3).forEach(function (r) {
      items.push({ tone: r.priority === 'critical' || r.priority === 'high' ? 'warn' : 'info', text: r.recommendation, sub: (r.confidencePercent != null ? r.confidencePercent : Math.round((r.confidence || 0) * 100)) + '% · ' + (r.executionMode || 'advisory') });
    });
    (f.predictiveWarnings || []).slice(0, 2).forEach(function (w) { items.push({ tone: 'danger', text: w.warning || w.name, sub: w.level || 'forecast' }); });
    var narrative = f.llm && f.llm.narrative && f.llm.narrative.summary;
    if (narrative) String(narrative).split(/\n+/).filter(Boolean).slice(0, 2).forEach(function (t) { items.push({ tone: 'ok', text: t, sub: (f.llm.provider || 'template') + ' summary' }); });
    $('dbInsights').innerHTML = items.length ? items.slice(0, 5).map(function (i) {
      return '<li class="db-insight db-insight--' + i.tone + '"><span>' + esc(i.text) + '</span><small>' + esc(i.sub) + '</small></li>';
    }).join('') : '<li class="tms-empty-state">No current insights</li>';
    $('dbSync').textContent = new Date().toLocaleTimeString();
    var live = global.TMSLive ? global.TMSLive.status() : { mode: 'polling' };
    $('dbMode').textContent = live.mode === 'push' ? 'live push (Socket.IO)' : 'polling';
  }

  // ---------- loading ----------
  function loadCity() {
    return Promise.all([
      json('/api/city/state'),
      json('/api/city/congestion').catch(function () { return { segments: [] }; }),
      json('/api/city/events').catch(function () { return { events: [] }; }),
    ]).then(function (r) {
      S.state = r[0]; S.segments = r[1].segments || []; S.events = r[2].events || [];
      renderHeader(); renderMap(); renderDistribution(); renderDetections(); renderFeeds(); renderIncidents();
      document.querySelector('main.db').setAttribute('aria-busy', 'false');
      $('dbSyncDot').className = 'db-sync__dot is-ok';
    }).catch(function (err) {
      $('dbSyncDot').className = 'db-sync__dot is-err';
      $('dbMode').textContent = (global.navigator && global.navigator.onLine === false) ? 'offline' : 'backend unavailable (' + err.message + ')';
    });
  }

  function loadHistory() {
    return json('/api/city/history?hours=24&bucket=60').then(function (h) { S.history = h; renderTrend(); renderHeader(); })
      .catch(function () { S.history = null; renderTrend(); });
  }

  function init() {
    $('dbTrendMetric').addEventListener('change', renderTrend);
    loadCity();
    loadHistory();
    setInterval(loadHistory, 5 * 60 * 1000);
    if (global.TMSLive) {
      global.TMSLive.frames(renderInsights, { fallbackMs: 10000 });
      global.TMSLive.refreshOn(loadCity, { events: ['city_observation', 'city_event', 'camera_status', 'corridor_update'], minIntervalMs: 5000, fallbackMs: 10000 });
    } else {
      global.TMSApi.ai.combined().then(function (res) { if (res.ok) renderInsights(res.data); });
      setInterval(loadCity, 10000);
    }
    global.addEventListener('resize', function () { if (S.map) S.map.invalidateSize(); });
  }

  global.TMSDashboard = { init: init };
})(typeof window !== 'undefined' ? window : globalThis);
