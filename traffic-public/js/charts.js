/**
 * Lightweight canvas charts for Command Center (Phase 2)
 * Plots real polled API history only — no fabricated values.
 */
(function (global) {
  'use strict';

  function createHistoryBuffer(maxLen) {
    return {
      maxLen: maxLen || 30,
      entries: [],
      push: function (snapshot) {
        this.entries.push({
          t: Date.now(),
          vehicleCount: snapshot.vehicleCount,
          avgCongestion: snapshot.avgCongestion,
          emergency: snapshot.emergency,
          agentCount: snapshot.agentCount,
        });
        if (this.entries.length > this.maxLen) {
          this.entries.shift();
        }
      },
    };
  }

  function drawSparkline(canvas, values, color) {
    if (!canvas) return;
    var ctx = canvas.getContext('2d');
    var w = canvas.width = canvas.clientWidth || 200;
    var h = canvas.height = canvas.clientHeight || 48;
    ctx.clearRect(0, 0, w, h);

    var valid = values.filter(function (v) { return v != null && !isNaN(v); });
    if (valid.length < 2) {
      ctx.fillStyle = '#91A4BB';
      ctx.font = '11px Inter, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('No live data available', w / 2, h / 2 + 4);
      return;
    }

    var min = Math.min.apply(null, valid);
    var max = Math.max.apply(null, valid);
    var range = max - min || 1;
    var pad = 4;

    ctx.beginPath();
    ctx.strokeStyle = color || '#0F72D9';
    ctx.lineWidth = 2;
    valid.forEach(function (v, i) {
      var x = pad + (i / (valid.length - 1)) * (w - pad * 2);
      var y = h - pad - ((v - min) / range) * (h - pad * 2);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
  }

  function drawBarChart(canvas, items) {
    if (!canvas) return;
    var ctx = canvas.getContext('2d');
    var w = canvas.width = canvas.clientWidth || 300;
    var h = canvas.height = canvas.clientHeight || 100;
    ctx.clearRect(0, 0, w, h);

    if (!items || !items.length) {
      ctx.fillStyle = '#91A4BB';
      ctx.font = '11px Inter, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('No live data available', w / 2, h / 2 + 4);
      return;
    }

    var barW = Math.max(12, (w - 20) / items.length - 8);
    var maxVal = Math.max.apply(null, items.map(function (i) { return i.value || 0; }).concat([0.01]));

    items.forEach(function (item, idx) {
      var val = Number(item.value) || 0;
      var barH = (val / maxVal) * (h - 30);
      var x = 10 + idx * (barW + 8);
      var y = h - 10 - barH;
      ctx.fillStyle = item.color || '#0F72D9';
      ctx.fillRect(x, y, barW, barH);
      ctx.fillStyle = '#6B8299';
      ctx.font = '9px Inter, sans-serif';
      ctx.textAlign = 'center';
      var label = (item.label || '').slice(0, 8);
      ctx.fillText(label, x + barW / 2, h - 2);
    });
  }

  function drawHealthRing(canvas, status) {
    if (!canvas) return;
    var ctx = canvas.getContext('2d');
    var w = canvas.width = canvas.clientWidth || 80;
    var h = canvas.height = canvas.clientHeight || 80;
    var cx = w / 2;
    var cy = h / 2;
    var r = Math.min(w, h) / 2 - 6;
    ctx.clearRect(0, 0, w, h);

    var ok = status === 'ok';
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.strokeStyle = '#DDE7F2';
    ctx.lineWidth = 6;
    ctx.stroke();

    if (ok) {
      ctx.beginPath();
      ctx.arc(cx, cy, r, -Math.PI / 2, Math.PI * 2 - Math.PI / 2);
      ctx.strokeStyle = '#00E69A';
      ctx.stroke();
    }

    ctx.fillStyle = ok ? '#00E69A' : '#91A4BB';
    ctx.font = 'bold 11px Inter, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(ok ? 'OK' : '—', cx, cy + 4);
  }

  global.TMSCharts = {
    createHistoryBuffer: createHistoryBuffer,
    drawSparkline: drawSparkline,
    drawBarChart: drawBarChart,
    drawHealthRing: drawHealthRing,
  };
})(typeof window !== 'undefined' ? window : globalThis);
