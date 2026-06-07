/**
 * AI Operations Center — unified AI monitor (Phase 7 nav restore)
 */
(function (global) {
  'use strict';

  var timeline = [];
  var MAX_TIMELINE = 40;

  function esc(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;');
  }

  function pushTimeline(entry) {
    timeline.unshift(entry);
    if (timeline.length > MAX_TIMELINE) timeline.length = MAX_TIMELINE;
  }

  function renderLangchain(lc) {
    var el = document.getElementById('opsLangchain');
    if (!el) return;
    if (!lc || !lc.steps || !lc.steps.length) {
      el.innerHTML = '<div class="tms-empty-state">No live data available</div>';
      return;
    }
    el.innerHTML =
      '<div class="tms-mono" style="font-size:0.75rem;margin-bottom:0.5rem;">Engine: ' + esc(lc.engine || '—') +
        ' · Workflow: ' + esc(lc.workflow || '—') + '</div>' +
      lc.steps.map(function (s) {
        return '<div class="tms-ma-legacy-line"><strong>Step ' + s.step + ':</strong> ' + esc(s.tool) +
          ' — ' + esc(s.output) + '</div>';
      }).join('') +
      '<div style="margin-top:0.5rem;font-weight:600;">Conclusion: ' + esc(lc.conclusion || '—') + '</div>';
  }

  function renderLlm(llm) {
    var el = document.getElementById('opsLlmReasoning');
    var meta = document.getElementById('opsLlmMeta');
    if (!el) return;
    if (!llm || !llm.reasoning) {
      TMSData.renderHtmlOrEmpty(el, '');
      if (meta) meta.textContent = '';
      return;
    }
    el.textContent = llm.reasoning;
    el.classList.remove('tms-empty-state');
    if (meta) {
      meta.textContent = 'Provider: ' + (llm.provider || 'template') +
        (llm.grounded ? ' · Grounded' : '') +
        (llm.narrative && llm.narrative.lines && llm.narrative.lines.length
          ? ' · Narrative: ' + llm.narrative.lines.length + ' line(s)' : '');
    }
  }

  function renderTimeline() {
    var el = document.getElementById('opsTimeline');
    if (!el) return;
    if (!timeline.length) {
      el.innerHTML = '<div class="tms-empty-state">No live data available</div>';
      return;
    }
    el.innerHTML = timeline.slice(0, 12).map(function (t) {
      return '<div class="tms-ma-trace"><div class="tms-ma-trace-rec">' + esc(t.label) + '</div>' +
        '<div class="tms-ma-trace-time tms-mono">' + esc(t.time) + '</div></div>';
    }).join('');
  }

  function renderConfidence(recs) {
    var el = document.getElementById('opsConfidence');
    if (!el) return;
    if (!recs || !recs.length) {
      el.innerHTML = '<div class="tms-empty-state">No live data available</div>';
      return;
    }
    el.innerHTML = recs.slice(0, 8).map(function (r) {
      var pct = r.confidencePercent != null ? r.confidencePercent : Math.round((r.confidence || 0) * 100);
      return '<div class="tms-ma-rec-card"><div class="tms-ma-rec-head"><span>' + esc(r.recommendation) + '</span>' +
        '<span class="tms-ma-conf">' + pct + '%</span></div></div>';
    }).join('');
  }

  function renderStats(d) {
    var ma = d.multiAgent || {};
    TMSData.renderMetric(document.getElementById('opsActiveAgents'), ma.activeAgentCount);
    TMSData.renderMetric(document.getElementById('opsCoordStatus'), ma.coordinationStatus || '—');
    var top = (ma.recommendations || [])[0];
    var pct = top ? (top.confidencePercent != null ? top.confidencePercent + '%' : Math.round((top.confidence || 0) * 100) + '%') : null;
    TMSData.renderMetric(document.getElementById('opsTopConf'), pct);
    TMSData.renderMetric(document.getElementById('opsLlmProvider'), d.llm && d.llm.provider ? d.llm.provider : 'template');
  }

  function render(d, maUi) {
    if (!d) return;
    renderStats(d);
    if (maUi && global.TMSMultiAgent) TMSMultiAgent.renderAll(maUi.containers, d);
    renderLangchain(d.langchain);
    renderLlm(d.llm);
    renderConfidence((d.multiAgent && d.multiAgent.recommendations) || []);

    var ts = d.timestamp ? new Date(d.timestamp).toLocaleTimeString() : new Date().toLocaleTimeString();
    (d.multiAgent && d.multiAgent.recommendations || []).slice(0, 2).forEach(function (r) {
      pushTimeline({ label: r.recommendation, time: ts });
    });
    if (d.llm && d.llm.narrative && d.llm.narrative.lines && d.llm.narrative.lines[0]) {
      pushTimeline({ label: 'Narrative: ' + d.llm.narrative.lines[0], time: ts });
    }
    renderTimeline();
  }

  function init(options) {
    options = options || {};
    function load() {
      return TMSApi.ai.combined().then(function (res) {
        if (res.ok) render(res.data, options.multiAgentUi);
      });
    }
    load();
    setInterval(load, 5000);
    return { refresh: load };
  }

  global.TMSAIOps = { init: init, render: render };
})(typeof window !== 'undefined' ? window : globalThis);
