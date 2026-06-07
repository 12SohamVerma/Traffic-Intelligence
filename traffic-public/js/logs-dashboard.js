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

  function renderLogs(logs) {
    var el = document.getElementById('logsStream');
    if (!el) return;
    if (!logs || !logs.length) {
      el.innerHTML = '<div class="tms-empty-state">No live data available</div>';
      return;
    }
    el.innerHTML = logs.map(function (l) {
      return '<div class="tms-ma-trace"><div class="tms-ma-trace-row"><span>' + esc(l.level) + ' · ' + esc(l.source) + '</span>' +
        '<span class="tms-mono">' + esc(l.timestamp) + '</span></div>' +
        '<div>' + esc(l.message) + '</div></div>';
    }).join('');
  }

  function renderErrors(errors) {
    var el = document.getElementById('errorStream');
    if (!el) return;
    if (!errors || !errors.length) {
      el.innerHTML = '<div class="tms-empty-state">No errors recorded</div>';
      return;
    }
    el.innerHTML = errors.map(function (e) {
      return '<div class="tms-ma-trace"><div class="tms-ma-trace-rec" style="color:var(--danger);">' + esc(e.message) + '</div>' +
        '<div class="tms-ma-trace-time tms-mono">' + esc(e.source) + ' · ' + esc(e.timestamp) + '</div></div>';
    }).join('');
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
      TMSApi.monitoring.logs({ limit: 50 }),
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
    refresh();
    setInterval(refresh, 8000);
    return { refresh: refresh };
  }

  global.TMSLogsDashboard = { init: init, refresh: refresh };
})(typeof window !== 'undefined' ? window : globalThis);
