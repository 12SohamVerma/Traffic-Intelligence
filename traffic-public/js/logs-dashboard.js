/**
 * Logs & monitoring dashboard (Phase 7)
 */
(function (global) {
  'use strict';

  function esc(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;');
  }

  function statusClass(status) {
    if (status === 'ok') return 'tms-ma-status--ok';
    if (status === 'degraded' || status === 'warning') return 'tms-ma-status--warn';
    return 'tms-ma-status--err';
  }

  function renderServices(health) {
    var el = document.getElementById('monServices');
    if (!el || !health || !health.services) {
      if (el) el.innerHTML = '<div class="tms-empty-state">No live data available</div>';
      return;
    }
    el.innerHTML = Object.keys(health.services).map(function (key) {
      var s = health.services[key];
      return '<div class="tms-ma-agent-row"><div class="tms-ma-agent-name">' + esc(key) + '</div>' +
        '<span class="tms-ma-status ' + statusClass(s.status) + '">' + esc(s.status) + '</span></div>';
    }).join('');
  }

  function renderAgentHealth(agents) {
    var el = document.getElementById('monAgentHealth');
    if (!el) return;
    var snap = agents && agents.snapshot;
    if (!snap || !snap.agentHealth || !snap.agentHealth.length) {
      el.innerHTML = '<div class="tms-empty-state">No live data available</div>';
      return;
    }
    el.innerHTML = snap.agentHealth.map(function (h) {
      return '<div class="tms-ma-agent-row"><div class="tms-ma-agent-name">' + esc(h.agentName || h.agentId) + '</div>' +
        '<span class="tms-ma-status ' + statusClass(h.status) + '">' + esc(h.status) + '</span>' +
        '<div class="tms-ma-agent-meta">' + (h.proposalCount || 0) + ' proposal(s)</div></div>';
    }).join('');
  }

  var lastLogs = [];

  function timeOf(ts) {
    var d = new Date(ts);
    if (isNaN(d)) return esc(ts);
    return d.toLocaleTimeString([], { hour12: false }) + '.' + String(d.getMilliseconds()).padStart(3, '0');
  }

  function line(time, level, source, message) {
    var lv = String(level || 'info').toLowerCase();
    return '<div class="lg-line"><span class="lg-t">' + time + '</span><span class="lg-lv lg-lv--' + esc(lv) + '">' + esc(lv) + '</span>' +
      '<span class="lg-src" title="' + esc(source) + '">' + esc(source) + '</span><span>' + esc(message) + '</span></div>';
  }

  // Terminal-style stream with client-side search / severity / source filters
  function renderLogs(logs) {
    var el = document.getElementById('logsStream');
    if (!el) return;
    if (logs) lastLogs = logs;
    var src = document.getElementById('lgSource');
    if (src) {
      var sources = Array.from(new Set(lastLogs.map(function (l) { return l.source; }).filter(Boolean))).sort();
      var cur = src.value;
      src.innerHTML = '<option value="">All sources</option>' + sources.map(function (s) { return '<option>' + esc(s) + '</option>'; }).join('');
      src.value = sources.indexOf(cur) >= 0 ? cur : '';
    }
    var q = ((document.getElementById('lgSearch') || {}).value || '').toLowerCase();
    var lv = (document.getElementById('lgLevel') || {}).value || '';
    var sv = (src || {}).value || '';
    var shown = lastLogs.filter(function (l) {
      return (!lv || String(l.level).toLowerCase().indexOf(lv) === 0) && (!sv || l.source === sv) &&
        (!q || String(l.message).toLowerCase().indexOf(q) >= 0 || String(l.source).toLowerCase().indexOf(q) >= 0);
    });
    var count = document.getElementById('lgCount');
    if (count) count.textContent = shown.length + ' / ' + lastLogs.length + ' entries';
    if (!lastLogs.length) { el.innerHTML = '<div class="tms-empty-state">No live data available</div>'; return; }
    el.innerHTML = shown.length ? shown.map(function (l) { return line(timeOf(l.timestamp), l.level, l.source, l.message); }).join('')
      : '<div class="tms-empty-state">No entries match the filters</div>';
  }

  function renderErrors(errors) {
    var el = document.getElementById('errorStream');
    if (!el) return;
    if (!errors || !errors.length) {
      el.innerHTML = '<div class="tms-empty-state">No errors recorded</div>';
      return;
    }
    el.innerHTML = errors.map(function (e) { return line(timeOf(e.timestamp), 'error', e.source, e.message); }).join('');
  }

  function renderSummary(summary) {
    var health = summary.health || {};
    TMSData.renderMetric(document.getElementById('monPlatform'), health.status || '—');
    var flask = health.services && health.services.flask;
    TMSData.renderMetric(document.getElementById('monFlask'), flask ? flask.status : '—');
    var agents = summary.agents;
    TMSData.renderMetric(document.getElementById('monAgents'), agents && agents.activeAgentCount != null ? agents.activeAgentCount : '—');
    TMSData.renderMetric(document.getElementById('monErrors'), summary.errors ? summary.errors.total : 0);
    renderServices(health);
    renderAgentHealth({ snapshot: agents });
    renderLogs((summary.logs && summary.logs.recent) || []);
  }

  function refresh() {
    return Promise.all([
      TMSApi.monitoring.summary(),
      TMSApi.monitoring.logs({ limit: 200 }),
      TMSApi.monitoring.errors(20),
    ]).then(function (results) {
      var summaryRes = results[0];
      var logsRes = results[1];
      var errRes = results[2];
      if (summaryRes.ok) renderSummary(summaryRes.data);
      if (logsRes.ok && logsRes.data && logsRes.data.logs) renderLogs(logsRes.data.logs);
      if (errRes.ok && errRes.data) renderErrors(errRes.data.errors);
    });
  }

  function init() {
    ['lgSearch', 'lgLevel', 'lgSource'].forEach(function (id) {
      var el = document.getElementById(id);
      if (el) el.addEventListener(id === 'lgSearch' ? 'input' : 'change', function () { renderLogs(); });
    });
    refresh();
    setInterval(refresh, 8000);
    return { refresh: refresh };
  }

  global.TMSLogsDashboard = { init: init, refresh: refresh };
})(typeof window !== 'undefined' ? window : globalThis);
