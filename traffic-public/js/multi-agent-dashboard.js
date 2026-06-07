/**
 * Multi-Agent Dashboard UI (Phase 6A)
 * Renders coordinated recommendations, agent health, and decision traceability.
 */
(function (global) {
  'use strict';

  var EMPTY = 'No live data available';

  function esc(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function statusClass(status) {
    if (status === 'ok' || status === 'active') return 'tms-ma-status--ok';
    if (status === 'warning' || status === 'active_with_warnings') return 'tms-ma-status--warn';
    if (status === 'error' || status === 'degraded') return 'tms-ma-status--err';
    if (status === 'conflict_resolved') return 'tms-ma-status--info';
    return '';
  }

  function formatTime(iso) {
    if (!iso) return '—';
    try {
      return new Date(iso).toLocaleTimeString();
    } catch (_) {
      return iso;
    }
  }

  function renderCoordinationStatus(el, multi) {
    if (!el) return;
    var status = (multi && multi.coordinationStatus) || 'unknown';
    var active = multi && multi.activeAgentCount != null ? multi.activeAgentCount : '—';
    var conflicts = multi && multi.conflictsResolved ? multi.conflictsResolved : 0;
    el.innerHTML =
      '<div class="tms-ma-coord">' +
        '<span class="tms-ma-status ' + statusClass(status) + '">' + esc(status.replace(/_/g, ' ')) + '</span>' +
        '<span class="tms-ma-coord-meta">' + esc(String(active)) + ' agents active' +
          (conflicts ? ' · ' + conflicts + ' conflict(s) resolved' : '') + '</span>' +
      '</div>';
  }

  function renderAgentHealth(el, multi) {
    if (!el) return;
    var health = (multi && multi.agentHealth) || [];
    if (!health.length) {
      el.innerHTML = '<div class="tms-empty-state">' + EMPTY + '</div>';
      return;
    }
    el.innerHTML = health.map(function (h) {
      var warns = (h.warnings || []).length;
      var errs = (h.errors || []).length;
      return '<div class="tms-ma-agent-row">' +
        '<div class="tms-ma-agent-name">' + esc(h.agentName || h.agentId) + '</div>' +
        '<span class="tms-ma-status ' + statusClass(h.status) + '">' + esc(h.status || '—') + '</span>' +
        '<span class="tms-ma-agent-meta">' + formatTime(h.lastExecutionTime) +
          ' · ' + (h.proposalCount || 0) + ' proposal(s)' +
          (warns ? ' · ' + warns + ' warn' : '') +
          (errs ? ' · ' + errs + ' err' : '') +
        '</span></div>';
    }).join('');
  }

  function renderRecommendations(el, multi) {
    if (!el) return;
    var recs = (multi && multi.recommendations) || [];
    if (!recs.length) {
      el.innerHTML = '<div class="tms-empty-state">' + EMPTY + '</div>';
      return;
    }
    el.innerHTML = recs.slice(0, 8).map(function (r) {
      var pct = r.confidencePercent != null ? r.confidencePercent : Math.round((r.confidence || 0) * 100);
      return '<div class="tms-ma-rec-card">' +
        '<div class="tms-ma-rec-head">' +
          '<strong>' + esc(r.recommendation) + '</strong>' +
          '<span class="tms-ma-conf">' + pct + '%</span>' +
        '</div>' +
        '<div class="tms-ma-rec-reason">' + esc(r.reasoning) + '</div>' +
        '<div class="tms-ma-rec-contrib">Contributors: ' + esc((r.contributorNames || r.contributors || []).join(', ')) + '</div>' +
        '<div class="tms-ma-rec-time tms-mono">' + esc(r.timestamp || '') + '</div>' +
      '</div>';
    }).join('');
  }

  function renderTraceability(el, multi) {
    if (!el) return;
    var traces = (multi && multi.traceability) || [];
    if (!traces.length) {
      el.innerHTML = '<div class="tms-empty-state">' + EMPTY + '</div>';
      return;
    }
    el.innerHTML = traces.slice(0, 6).map(function (t) {
      var chain = (t.sourceChain || []).map(function (s) {
        return esc(s.agentName || s.agentId) + ' (' + Math.round((s.confidence || 0) * 100) + '%)';
      }).join(' → ');
      return '<div class="tms-ma-trace">' +
        '<div class="tms-ma-trace-rec"><strong>' + esc(t.recommendation) + '</strong></div>' +
        '<div class="tms-ma-trace-row"><span>Contributors</span><span>' + esc((t.contributors || []).join(', ')) + '</span></div>' +
        '<div class="tms-ma-trace-row"><span>Reason</span><span>' + esc(t.reasoning) + '</span></div>' +
        '<div class="tms-ma-trace-row"><span>Confidence</span><span>' + (t.confidencePercent != null ? t.confidencePercent : Math.round((t.confidence || 0) * 100)) + '%</span></div>' +
        '<div class="tms-ma-trace-row"><span>Chain</span><span class="tms-mono">' + (chain || '—') + '</span></div>' +
        '<div class="tms-ma-trace-time tms-mono">' + esc(t.timestamp) + '</div>' +
      '</div>';
    }).join('');
  }

  function renderNarrative(el, combined) {
    if (!el) return;
    var narrative = (combined && combined.llm && combined.llm.narrative) ||
      (combined && combined.multiAgent && combined.multiAgent.narrative);
    if (!narrative || !narrative.lines || !narrative.lines.length) {
      el.innerHTML = '<div class="tms-empty-state">' + EMPTY + '</div>';
      return;
    }
    el.innerHTML =
      '<div class="tms-ma-narrative">' +
        narrative.lines.map(function (line) {
          return '<p class="tms-ma-narrative-line">' + esc(line) + '</p>';
        }).join('') +
        (narrative.grounded ? '<span class="tms-ma-narrative-badge">Grounded in live data</span>' : '') +
      '</div>';
  }

  function renderExplanations(el, combined) {
    if (!el) return;
    var explanations = (combined && combined.llm && combined.llm.explanations) ||
      (combined && combined.multiAgent && combined.multiAgent.explanations) || [];
    if (!explanations.length) {
      el.innerHTML = '<div class="tms-empty-state">' + EMPTY + '</div>';
      return;
    }
    el.innerHTML = explanations.slice(0, 5).map(function (ex) {
      var pct = ex.coordinatorConfidence != null ? ex.coordinatorConfidence + '%' : '';
      return '<div class="tms-ma-explain">' +
        '<div class="tms-ma-explain-text">' + esc(ex.explanation) + '</div>' +
        '<div class="tms-ma-explain-meta">' + esc(ex.agentName || ex.agentId || 'LLM Agent') +
          (pct ? ' · Coordinator ' + pct : '') + '</div></div>';
    }).join('');
  }

  function renderAgentCounts(el, multi) {
    if (!el || !multi || !multi.agents) return;
    var agents = multi.agents;
    var keys = Object.keys(agents).filter(function (k) {
      return !['traffic', 'emergency', 'prediction', 'cctv'].includes(k) || agents[k] > 0;
    });
    var display = [
      ['Traffic Control', agents.traffic_control || agents.traffic],
      ['Emergency', agents.emergency_response || agents.emergency],
      ['Routing', agents.routing],
      ['Prediction', agents.congestion_prediction || agents.prediction],
      ['CCTV', agents.cctv_monitoring || agents.cctv],
      ['Infrastructure', agents.infrastructure_health],
      ['Incident', agents.incident_detection],
      ['Policy', agents.policy_compliance],
      ['LLM Reasoning', agents.llm_agent || agents.llm],
    ];
    el.innerHTML = display.map(function (pair) {
      return '<div class="tms-ma-count"><span>' + esc(pair[0]) + '</span><strong>' + (pair[1] != null ? pair[1] : '0') + '</strong></div>';
    }).join('');
  }

  function renderAll(containers, combined) {
    if (!combined) return;
    var multi = combined.multiAgent || {};
    renderCoordinationStatus(containers.status, multi);
    renderNarrative(containers.narrative, combined);
    renderExplanations(containers.explanations, combined);
    renderAgentCounts(containers.counts, multi);
    renderAgentHealth(containers.health, multi);
    renderRecommendations(containers.recommendations, multi);
    renderTraceability(containers.traceability, multi);
    if (containers.legacyList && multi.panel) {
      global.TMSData.renderList(containers.legacyList, multi.panel, function (t) {
        return '<div class="tms-ma-legacy-line">' + esc(t) + '</div>';
      });
    }
  }

  function mountSection(rootSelector) {
    var root = document.querySelector(rootSelector);
    if (!root) return null;
    root.innerHTML =
      '<div class="tms-ma-dashboard">' +
        '<div class="tms-card tms-ma-card tms-ma-narrative-card"><h3>Traffic Summary</h3><div id="maNarrative"></div></div>' +
        '<div class="tms-ma-grid" style="margin-top:1rem;">' +
          '<div class="tms-card tms-ma-card"><h3>Coordination Status</h3><div id="maCoordStatus"></div></div>' +
          '<div class="tms-card tms-ma-card"><h3>Active Agent Proposals</h3><div id="maAgentCounts" class="tms-ma-counts"></div></div>' +
        '</div>' +
        '<div class="tms-card tms-ma-card" style="margin-top:1rem;"><h3>LLM Explanations</h3><div id="maExplanations"></div></div>' +
        '<div class="tms-card tms-ma-card" style="margin-top:1rem;"><h3>Coordinated Recommendations</h3><div id="maRecommendations"></div></div>' +
        '<div class="tms-grid tms-grid--2" style="margin-top:1rem;">' +
          '<div class="tms-card tms-ma-card"><h3>Agent Health</h3><div id="maAgentHealth"></div></div>' +
          '<div class="tms-card tms-ma-card"><h3>Decision Traceability</h3><div id="maTraceability"></div></div>' +
        '</div>' +
        '<div class="tms-card tms-ma-card" style="margin-top:1rem;"><h3>Coordination Panel</h3><div id="maLegacyPanel"></div></div>' +
      '</div>';

    return {
      root: root,
      containers: {
        narrative: document.getElementById('maNarrative'),
        explanations: document.getElementById('maExplanations'),
        status: document.getElementById('maCoordStatus'),
        counts: document.getElementById('maAgentCounts'),
        health: document.getElementById('maAgentHealth'),
        recommendations: document.getElementById('maRecommendations'),
        traceability: document.getElementById('maTraceability'),
        legacyList: document.getElementById('maLegacyPanel'),
      },
    };
  }

  global.TMSMultiAgent = {
    renderAll: renderAll,
    mountSection: mountSection,
    renderNarrative: renderNarrative,
    renderExplanations: renderExplanations,
    renderRecommendations: renderRecommendations,
    renderAgentHealth: renderAgentHealth,
    renderTraceability: renderTraceability,
  };
})(typeof window !== 'undefined' ? window : globalThis);
