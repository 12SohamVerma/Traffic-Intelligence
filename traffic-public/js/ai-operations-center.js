/**
/**
 * AI Operations Center — unified AI monitor (Phase 9)
 * Enhanced with premium canvas-based visualizations
 */
(function (global) {
  'use strict';

  var timeline = [];
  var MAX_TIMELINE = 40;
  var activeAgentsList = [];
  // agent graph id -> proposals submitted in the latest coordination round (drives link animation)
  var proposingAgents = {};
  var coordinatorHasDecision = false;
  var AGENT_GRAPH_ID = {
    traffic_control: 'traffic', emergency_response: 'emergency', routing: 'routing', congestion_prediction: 'prediction',
    cctv_monitoring: 'cctv', infrastructure_health: 'infrastructure', incident_detection: 'incident', policy_compliance: 'policy', llm_agent: 'llm',
  };

  /* ── Agent Graph state ── */
  var agentGraphRAF = null;
  var particles = [];
  var coordinatorPulse = 0;
  var graphTime = 0;

  /* ── LangChain flow animation ── */
  var flowRAF = null;
  var flowTime = 0;

  function esc(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;');
  }

  function pushTimeline(entry) {
    timeline.unshift(entry);
    if (timeline.length > MAX_TIMELINE) timeline.length = MAX_TIMELINE;
  }

  /* ═══════════════════════════════════════════════════
     1. AGENT COMMUNICATION NETWORK CANVAS
     ═══════════════════════════════════════════════════ */

  function initParticles(agents, cx, cy, r) {
    particles = [];
    agents.forEach(function (ag, idx) {
      var angle = (idx * (360 / agents.length) - 90) * Math.PI / 180;
      var ax = cx + r * Math.cos(angle);
      var ay = cy + r * Math.sin(angle);
      // 3 particles per line, staggered
      for (var p = 0; p < 3; p++) {
        particles.push({
          agentIdx: idx,
          slot: p,
          progress: p / 3,
          speed: 0.004,
          ax: ax, ay: ay
        });
      }
    });
  }

  function initAgentGraph() {
    var canvas = document.getElementById('agentGraphCanvas');
    if (!canvas) return;
    var ctx = canvas.getContext('2d');

    var agents = [
      { id: 'traffic',        name: 'Traffic' },
      { id: 'emergency',      name: 'Emergency' },
      { id: 'routing',        name: 'Routing' },
      { id: 'prediction',     name: 'Prediction' },
      { id: 'cctv',           name: 'CCTV' },
      { id: 'infrastructure', name: 'Infras.' },
      { id: 'incident',       name: 'Incident' },
      { id: 'policy',         name: 'Policy' },
      { id: 'llm',            name: 'LLM' }
    ];

    var lastW = 0, lastH = 0;

    function frame() {
      agentGraphRAF = requestAnimationFrame(frame);
      if (!document.getElementById('agentGraphCanvas')) {
        cancelAnimationFrame(agentGraphRAF);
        return;
      }

      var w = canvas.offsetWidth;
      var h = canvas.offsetHeight;
      if (w === 0 || h === 0) return;

      var dpr = window.devicePixelRatio || 1;
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      }

      var cx = w / 2;
      var cy = h / 2;
      var radius = Math.min(w, h) * 0.36;

      // Re-init particles on resize
      if (w !== lastW || h !== lastH) {
        initParticles(agents, cx, cy, radius);
        lastW = w;
        lastH = h;
      }

      graphTime += 0.016;
      if (coordinatorHasDecision) coordinatorPulse = (coordinatorPulse + 0.02) % (Math.PI * 2);

      // Clear with dark background
      ctx.fillStyle = '#040914';
      ctx.fillRect(0, 0, w, h);

      // ── Subtle grid ──
      ctx.strokeStyle = 'rgba(59,130,246,0.04)';
      ctx.lineWidth = 0.5;
      for (var gx = 0; gx < w; gx += 30) {
        ctx.beginPath(); ctx.moveTo(gx, 0); ctx.lineTo(gx, h); ctx.stroke();
      }
      for (var gy = 0; gy < h; gy += 30) {
        ctx.beginPath(); ctx.moveTo(0, gy); ctx.lineTo(w, gy); ctx.stroke();
      }

      // ── Connection lines ──
      agents.forEach(function (ag, idx) {
        var angle = (idx * (360 / agents.length) - 90) * Math.PI / 180;
        var ax = cx + radius * Math.cos(angle);
        var ay = cy + radius * Math.sin(angle);
        var isActive = (proposingAgents[ag.id] || 0) > 0;

        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.lineTo(ax, ay);
        ctx.lineWidth = isActive ? 1.6 : 0.9;
        ctx.setLineDash(isActive ? [6, 12] : []);
        ctx.lineDashOffset = graphTime * (isActive ? -8 : 0);
        ctx.strokeStyle = isActive ? 'rgba(59,130,246,0.35)' : 'rgba(71,85,105,0.12)';
        ctx.stroke();
        ctx.setLineDash([]);
      });

      // ── Flowing particles ──
      ctx.save();
      particles.forEach(function (p) {
        var ag = agents[p.agentIdx];
        var proposals = proposingAgents[ag.id] || 0;
        var isActive = proposals > 0;
        if (!isActive) return; // no proposals → no communication shown
        if ((p.slot || 0) >= Math.min(3, proposals)) return;

        // Update position
        p.progress += p.speed * 1.8;
        if (p.progress > 1) p.progress -= 1;

        var angle = (p.agentIdx * (360 / agents.length) - 90) * Math.PI / 180;
        var ax = cx + radius * Math.cos(angle);
        var ay = cy + radius * Math.sin(angle);
        var px = ax + (cx - ax) * p.progress;
        var py = ay + (cy - ay) * p.progress;

        // Fade particles near endpoints
        var edgeFade = Math.min(p.progress, 1 - p.progress) * 5;
        edgeFade = Math.min(edgeFade, 1);

        var size = isActive ? 2.2 : 1.2;
        var alpha = (isActive ? 0.9 : 0.25) * edgeFade;

        ctx.beginPath();
        ctx.arc(px, py, size, 0, Math.PI * 2);
        ctx.fillStyle = isActive
          ? 'rgba(6,182,212,' + alpha + ')'
          : 'rgba(148,163,184,' + alpha * 0.5 + ')';

        if (isActive) {
          ctx.shadowBlur = 8;
          ctx.shadowColor = 'rgba(6,182,212,0.6)';
        } else {
          ctx.shadowBlur = 0;
        }
        ctx.fill();
      });
      ctx.restore();

      // ── Coordinator node (center) ──
      var coordPulseR = 28 + Math.sin(coordinatorPulse) * 4;

      // Outer glow ring
      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, coordPulseR + 8, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(6,182,212,' + (0.04 + Math.sin(coordinatorPulse) * 0.03) + ')';
      ctx.fill();
      ctx.restore();

      // Coordinator circle
      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, coordPulseR, 0, Math.PI * 2);
      var coordGrad = ctx.createRadialGradient(cx, cy, 0, cx, cy, coordPulseR);
      coordGrad.addColorStop(0, 'rgba(6,182,212,0.2)');
      coordGrad.addColorStop(1, 'rgba(6,182,212,0.05)');
      ctx.fillStyle = coordGrad;
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#06B6D4';
      ctx.shadowBlur = 14;
      ctx.shadowColor = 'rgba(6,182,212,0.5)';
      ctx.stroke();
      ctx.restore();

      // Coordinator label
      ctx.fillStyle = '#e2e8f0';
      ctx.font = 'bold 9px Inter, system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('COORDINATOR', cx, cy);

      // ── Agent nodes ──
      agents.forEach(function (ag, idx) {
        var angle = (idx * (360 / agents.length) - 90) * Math.PI / 180;
        var ax = cx + radius * Math.cos(angle);
        var ay = cy + radius * Math.sin(angle);
        var isActive = activeAgentsList.indexOf(ag.id) >= 0;

        var nodeR = 20;

        ctx.save();
        if (isActive) {
          // Active outer glow
          ctx.beginPath();
          ctx.arc(ax, ay, nodeR + 6, 0, Math.PI * 2);
          ctx.fillStyle = 'rgba(59,130,246,0.08)';
          ctx.fill();

          // Active node fill
          ctx.beginPath();
          ctx.arc(ax, ay, nodeR, 0, Math.PI * 2);
          var agGrad = ctx.createRadialGradient(ax, ay, 0, ax, ay, nodeR);
          agGrad.addColorStop(0, 'rgba(59,130,246,0.18)');
          agGrad.addColorStop(1, 'rgba(59,130,246,0.04)');
          ctx.fillStyle = agGrad;
          ctx.fill();
          ctx.lineWidth = 2;
          ctx.strokeStyle = '#3B82F6';
          ctx.shadowBlur = 12;
          ctx.shadowColor = 'rgba(59,130,246,0.5)';
          ctx.stroke();
        } else {
          // Inactive node
          ctx.beginPath();
          ctx.arc(ax, ay, nodeR, 0, Math.PI * 2);
          ctx.fillStyle = 'rgba(15,23,42,0.8)';
          ctx.fill();
          ctx.lineWidth = 1.2;
          ctx.strokeStyle = 'rgba(71,85,105,0.4)';
          ctx.stroke();
        }
        ctx.restore();

        // Node label
        ctx.fillStyle = isActive ? '#e2e8f0' : '#64748b';
        ctx.font = (isActive ? 'bold ' : '') + '7.5px Inter, system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(ag.name, ax, ay);

        // Status dot below node
        ctx.beginPath();
        ctx.arc(ax, ay + nodeR + 6, 2.5, 0, Math.PI * 2);
        ctx.fillStyle = isActive ? '#10b981' : '#475569';
        if (isActive) {
          ctx.shadowBlur = 4;
          ctx.shadowColor = '#10b981';
        }
        ctx.fill();
        ctx.shadowBlur = 0;
      });
    }

    frame();
  }

  /* ═══════════════════════════════════════════════════
     2. CONFIDENCE RADAR CHART
     ═══════════════════════════════════════════════════ */

  function initRadarChart(activeAgents, recs) {
    var canvas = document.getElementById('radarChartCanvas');
    if (!canvas) return;
    var ctx = canvas.getContext('2d');

    var dpr = window.devicePixelRatio || 1;
    var w = canvas.offsetWidth;
    var h = canvas.offsetHeight;
    if (w === 0 || h === 0) return;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // Clear
    ctx.fillStyle = '#040914';
    ctx.fillRect(0, 0, w, h);

    var cx = w / 2;
    var cy = h / 2 + 2;
    var r = Math.min(w, h) * 0.30;

    var axes = [
      { id: 'traffic',        name: 'Detection' },
      { id: 'routing',        name: 'Routing' },
      { id: 'prediction',     name: 'Prediction' },
      { id: 'emergency',      name: 'Emergency' },
      { id: 'cctv',           name: 'Congestion' },
      { id: 'infrastructure', name: 'Infras.' }
    ];
    var n = axes.length;

    // ── Grid rings at 25%, 50%, 75%, 100% ──
    [0.25, 0.50, 0.75, 1.0].forEach(function (pct) {
      var ringR = r * pct;
      ctx.beginPath();
      for (var i = 0; i < n; i++) {
        var angle = i * (2 * Math.PI / n) - Math.PI / 2;
        var x = cx + ringR * Math.cos(angle);
        var y = cy + ringR * Math.sin(angle);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.closePath();
      ctx.strokeStyle = 'rgba(71,85,105,0.18)';
      ctx.lineWidth = 0.8;
      ctx.stroke();

      // Ring percentage label
      ctx.fillStyle = 'rgba(100,116,139,0.5)';
      ctx.font = '6px Inter, system-ui, sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'bottom';
      ctx.fillText(Math.round(pct * 100) + '%', cx + 3, cy - ringR - 1);
    });

    // ── Axes and labels ──
    axes.forEach(function (ax, i) {
      var angle = i * (2 * Math.PI / n) - Math.PI / 2;
      var endX = cx + r * Math.cos(angle);
      var endY = cy + r * Math.sin(angle);

      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(endX, endY);
      ctx.strokeStyle = 'rgba(71,85,105,0.25)';
      ctx.lineWidth = 0.7;
      ctx.stroke();

      // Label positioning
      var labelR = r + 16;
      var lx = cx + labelR * Math.cos(angle);
      var ly = cy + labelR * Math.sin(angle);

      ctx.fillStyle = '#94a3b8';
      ctx.font = '7px Inter, system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';

      // Adjust alignment for side labels
      if (Math.cos(angle) < -0.3) ctx.textAlign = 'right';
      else if (Math.cos(angle) > 0.3) ctx.textAlign = 'left';
      ctx.fillText(ax.name, lx, ly);
    });

    // ── Compute scores ──
    var activeList = activeAgents || [];
    var scores = axes.map(function (ax) {
      var isActive = activeList.indexOf(ax.id) >= 0;
      if (isActive) {
        var rec = (recs || []).find(function (re) {
          var names = (re.contributorNames || re.contributors || []).map(function (nm) { return String(nm).toLowerCase(); });
          return names.some(function (nm) { return nm.indexOf(ax.id) >= 0; });
        });
        if (rec) {
          var pct = rec.confidencePercent != null ? rec.confidencePercent : Math.round((rec.confidence || 0) * 100);
          return pct / 100;
        }
        return 0.85;
      }
      return 0.20;
    });

    // ── Draw filled polygon ──
    ctx.beginPath();
    axes.forEach(function (ax, i) {
      var angle = i * (2 * Math.PI / n) - Math.PI / 2;
      var sr = r * scores[i];
      var x = cx + sr * Math.cos(angle);
      var y = cy + sr * Math.sin(angle);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.closePath();

    // Translucent fill
    ctx.fillStyle = 'rgba(59,130,246,0.15)';
    ctx.fill();

    // Glowing border
    ctx.save();
    ctx.strokeStyle = '#3B82F6';
    ctx.lineWidth = 1.8;
    ctx.shadowBlur = 10;
    ctx.shadowColor = 'rgba(59,130,246,0.5)';
    ctx.stroke();
    ctx.restore();

    // ── Score dots ──
    axes.forEach(function (ax, i) {
      var angle = i * (2 * Math.PI / n) - Math.PI / 2;
      var sr = r * scores[i];
      var x = cx + sr * Math.cos(angle);
      var y = cy + sr * Math.sin(angle);

      ctx.save();
      ctx.beginPath();
      ctx.arc(x, y, 3, 0, Math.PI * 2);
      ctx.fillStyle = activeList.indexOf(ax.id) >= 0 ? '#3B82F6' : '#475569';
      if (activeList.indexOf(ax.id) >= 0) {
        ctx.shadowBlur = 6;
        ctx.shadowColor = '#3B82F6';
      }
      ctx.fill();
      ctx.restore();
    });
  }

  /* ═══════════════════════════════════════════════════
     3. LANGCHAIN WORKFLOW FLOW ANIMATION
     ═══════════════════════════════════════════════════ */

  function initFlowAnimation() {
    if (flowRAF) cancelAnimationFrame(flowRAF);

    function tick() {
      flowRAF = requestAnimationFrame(tick);
      flowTime += 0.016;

      var steps = document.querySelectorAll('.tms-flow-step');
      steps.forEach(function (step, i) {
        var dot = step.querySelector('.tms-flow-dot');
        if (!dot) return;
        var isActive = step.classList.contains('active');
        if (isActive) {
          var pulse = 0.3 + Math.sin(flowTime * 2 + i * 0.8) * 0.3;
          dot.style.boxShadow = '0 0 ' + (8 + pulse * 8) + 'px rgba(59,130,246,' + (0.3 + pulse * 0.2) + ')';
        } else {
          dot.style.boxShadow = 'none';
        }
      });

      // Animate connecting lines
      var lines = document.querySelectorAll('.tms-flow-step:not(:last-child)');
      lines.forEach(function (step, i) {
        var isActive = step.classList.contains('active');
        var before = step.style;
        // We use a CSS variable approach for the shimmer
        if (isActive) {
          step.style.setProperty('--flow-line-opacity', String(0.4 + Math.sin(flowTime * 3 + i) * 0.3));
        }
      });
    }
    tick();
  }

  /* ═══════════════════════════════════════════════════
     EXISTING RENDER FUNCTIONS (preserved)
     ═══════════════════════════════════════════════════ */

  function renderLangchain(combined) {
    var step1 = document.getElementById('step1');
    var step2 = document.getElementById('step2');
    var step3 = document.getElementById('step3');
    var step4 = document.getElementById('step4');
    if (!step1 || !step2 || !step3 || !step4) return;

    var ingestionActive = combined && combined.agent && combined.agent.vehicleCount != null;
    var analysisActive = combined && combined.multiAgent && combined.multiAgent.agentHealth && combined.multiAgent.agentHealth.length;
    var llmActive = combined && combined.llm && combined.llm.reasoning;
    var actionReady = combined && combined.multiAgent && combined.multiAgent.recommendations && combined.multiAgent.recommendations.length;

    function updateStep(step, active, title, desc) {
      if (!step) return;
      step.classList.toggle('active', active);
      var titleEl = step.querySelector('.tms-flow-title');
      var descEl = step.querySelector('.tms-flow-desc');
      if (titleEl) titleEl.textContent = title;
      if (descEl) descEl.textContent = desc;
    }

    updateStep(step1, ingestionActive,
      'CCTV YOLO Intake',
      ingestionActive ? 'Frame ingestion confirmed: ' + (combined.agent.vehicleCount || 0) + ' vehicles detected.' : 'Waiting for YOLO frame input.');

    updateStep(step2, analysisActive,
      'Agent Analysis',
      analysisActive ? 'Multi-agent evaluation active (' + (combined.multiAgent.agentHealth.length || 0) + ' agents online).' : 'Awaiting live agent status.');

    updateStep(step3, llmActive,
      'LLM Review',
      llmActive ? 'Grounded reasoning in progress.' : 'LLM reasoning pending.');

    updateStep(step4, actionReady,
      'Final Action',
      actionReady ? 'Coordinator publishing decisions to routing and control systems.' : 'Awaiting finalized recommendations.');
  }

  function renderLlm(llm) {
    var el = document.getElementById('opsLlmReasoning');
    var meta = document.getElementById('opsLlmMeta');
    if (!el) return;
    if (!llm || !llm.reasoning) {
      el.innerHTML = '<div class="tms-empty-state">No live data available</div>';
      if (meta) meta.textContent = '';
      return;
    }
    el.textContent = llm.reasoning;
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
    el.innerHTML = timeline.slice(0, 8).map(function (t) {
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
    el.innerHTML = recs.slice(0, 6).map(function (r) {
      var pct = r.confidencePercent != null ? r.confidencePercent : Math.round((r.confidence || 0) * 100);
      return '<div class="tms-ma-rec-card"><div class="tms-ma-rec-head"><span>' + esc(r.recommendation) + '</span>' +
        '<span class="tms-ma-conf">' + pct + '%</span></div></div>';
    }).join('');
  }

  function renderRecommendations(recs) {
    var el = document.getElementById('opsRecommendations');
    if (!el) return;
    if (!recs || !recs.length) {
      el.innerHTML = '<div class="tms-empty-state">No coordinated recommendations published</div>';
      return;
    }
    el.innerHTML = recs.slice(0, 6).map(function (r) {
      var pct = r.confidencePercent != null ? r.confidencePercent : Math.round((r.confidence || 0) * 100);
      return '<div class="tms-ma-trace" style="margin-bottom:0.5rem;">' +
        '<strong>' + esc(r.recommendation) + '</strong>' +
        '<div style="font-size:0.75rem; color:var(--text-secondary); margin-top:0.25rem;">' +
          'Confidence: ' + pct + '% · Contributors: ' + esc((r.contributorNames || r.contributors || []).join(', ')) +
        '</div>' +
        (r.reasoning ? '<div style="font-size:0.72rem; color:var(--text-muted); margin-top:0.15rem; font-style:italic;">' + esc(r.reasoning) + '</div>' : '') +
        '<div style="margin-top:0.3rem; display:flex; gap:0.4rem; align-items:center; font-size:0.68rem; color:var(--text-muted);">' +
          'evidence ' + esc(r.evidenceStrength || 'n/a') + (r.executionMode === 'recommendation' ? ' · recommendation only' : '') +
          ' <button type="button" class="cb-btn cb-btn--why" data-why-decision="' + esc('action=' + encodeURIComponent(r.action) + (r.target ? '&target=' + encodeURIComponent(r.target) : '')) + '">WHY?</button></div>' +
        '</div>';
    }).join('');
  }

  function highlightWorkflow(d) {
    document.querySelectorAll('.tms-flow-step').forEach(function (s) { s.classList.remove('active'); });
    if (d.agent && d.agent.vehicleCount != null) {
      var s1 = document.getElementById('step1');
      if (s1) s1.classList.add('active');
    }
    if (d.multiAgent && d.multiAgent.agentHealth && d.multiAgent.agentHealth.length) {
      var s2 = document.getElementById('step2');
      if (s2) s2.classList.add('active');
    }
    if (d.llm && d.llm.reasoning) {
      var s3 = document.getElementById('step3');
      if (s3) s3.classList.add('active');
    }
    if (d.multiAgent && d.multiAgent.recommendations && d.multiAgent.recommendations.length) {
      var s4 = document.getElementById('step4');
      if (s4) s4.classList.add('active');
    }
  }

  function renderSatelliteSummary() {
    var el = document.getElementById('satSummaryPanel');
    if (!el) return;
    var cached = localStorage.getItem('tms_last_satellite_prediction');
    if (!cached) {
      el.innerHTML = '<div class="tms-empty-state">No upload prediction data yet.</div>';
      return;
    }
    try {
      var data = JSON.parse(cached);
      el.innerHTML =
        '<div style="display:flex; justify-content:space-between; border-bottom:1px solid var(--border-light); padding:0.2rem 0;">' +
          '<span>Last Upload:</span><strong class="tms-mono">' + esc(data.timestamp) + '</strong>' +
        '</div>' +
        '<div style="display:flex; justify-content:space-between; border-bottom:1px solid var(--border-light); padding:0.2rem 0;">' +
          '<span>Vehicles Detected:</span><strong style="color:var(--primary);">' + data.vehicleCount + '</strong>' +
        '</div>' +
        '<div style="display:flex; justify-content:space-between; border-bottom:1px solid var(--border-light); padding:0.2rem 0;">' +
          '<span>Density:</span><strong>' + data.density + '%</strong>' +
        '</div>' +
        '<div style="display:flex; justify-content:space-between; border-bottom:1px solid var(--border-light); padding:0.2rem 0;">' +
          '<span>Congestion:</span><strong>' + data.congestionScore + '%</strong>' +
        '</div>' +
        '<div style="display:flex; justify-content:space-between; padding:0.2rem 0;">' +
          '<span>Classification:</span><span class="tms-badge ' +
            (data.classification === 'HIGH' ? 'tms-badge--live' : (data.classification === 'MEDIUM' ? 'tms-badge--warning' : 'tms-badge--success')) + '">' +
            esc(data.classification) + '</span>' +
        '</div>' +
        '<p style="font-size:0.72rem; color:var(--text-muted); line-height:1.4; margin-top:0.5rem; font-style:italic;">' + esc(data.summary) + '</p>';
      
      // Update Registry model inference time
      var satTime = document.querySelector('.font-time-sat');
      if (satTime) satTime.textContent = data.timestamp;
    } catch (_) {
      el.innerHTML = '<div class="tms-empty-state">No upload prediction data yet.</div>';
    }
  }

  function renderStats(d) {
    var ma = d.multiAgent || {};
    var health = ma.agentHealth || [];
    
    activeAgentsList = [];
    
    // Reset agent monitor pills
    document.querySelectorAll('.tms-agent-pill').forEach(function (pill) {
      pill.className = 'tms-agent-pill offline';
      var statusEl = pill.querySelector('.status');
      if (statusEl) statusEl.textContent = 'Offline';
    });

    proposingAgents = {};
    health.forEach(function (h) {
      var gid = AGENT_GRAPH_ID[h.agentId];
      if (gid) proposingAgents[gid] = h.proposalCount || 0;
    });
    coordinatorHasDecision = ((ma.recommendations || []).length > 0);

    health.forEach(function (h) {
      var name = String(h.agentId || h.agentName || '').toLowerCase()
        .replace(/_agent/g, '')
        .replace(/_control/g, '')
        .replace(/_response/g, '')
        .replace(/_detection/g, '')
        .replace(/_prediction/g, '');
      
      if (h.status === 'active' || h.status === 'ok') {
        activeAgentsList.push(name);
      }

      var pill = document.querySelector('[data-agent="' + name + '"]');
      if (pill) {
        pill.className = 'tms-agent-pill active';
        var statusEl = pill.querySelector('.status');
        if (statusEl) {
          statusEl.textContent = h.status.replace(/_/g, ' ');
          if (h.status === 'error' || h.status === 'degraded') {
            pill.className = 'tms-agent-pill degraded';
          }
        }
      }
    });

    var countEl = document.getElementById('opsActiveAgentsCount');
    if (countEl) {
      countEl.textContent = activeAgentsList.length + '/9 Active';
    }

    var yoloBadge = document.getElementById('badgeYoloState');
    if (yoloBadge) {
      if (d.agent && d.agent.vehicleCount != null) {
        yoloBadge.textContent = 'YOLO ONLINE';
        yoloBadge.className = 'tms-badge tms-badge--success';
      } else {
        yoloBadge.textContent = 'YOLO STALE';
        yoloBadge.className = 'tms-badge tms-badge--live';
      }
    }

    var agentBadge = document.getElementById('badgeAgentState');
    if (agentBadge) {
      if (activeAgentsList.length > 0) {
        agentBadge.textContent = 'AI ACTIVE';
        agentBadge.className = 'tms-badge tms-badge--primary';
      } else {
        agentBadge.textContent = 'AI IDLE';
        agentBadge.className = 'tms-badge tms-badge--secondary';
      }
    }

    // Update Model registry last execution times
    var timeStr = new Date().toLocaleTimeString();
    if (d.agent && d.agent.vehicleCount != null) {
      var cctvTime = document.querySelector('.font-time-cctv');
      if (cctvTime) cctvTime.textContent = timeStr;
    }
    if (d.lanes && d.lanes.length) {
      var laneTime = document.querySelector('.font-time-lane');
      if (laneTime) laneTime.textContent = timeStr;
    }
  }

  function render(d) {
    if (!d) return;
    renderStats(d);
    renderLlm(d.llm);
    renderConfidence((d.multiAgent && d.multiAgent.recommendations) || []);
    renderRecommendations((d.multiAgent && d.multiAgent.recommendations) || []);
    renderLangchain(d);
    highlightWorkflow(d);
    renderSatelliteSummary();
    initRadarChart(activeAgentsList, (d.multiAgent && d.multiAgent.recommendations) || []);

    var ts = d.timestamp ? new Date(d.timestamp).toLocaleTimeString() : new Date().toLocaleTimeString();
    (d.multiAgent && d.multiAgent.recommendations || []).slice(0, 2).forEach(function (r) {
      pushTimeline({ label: r.recommendation, time: ts });
    });
    if (d.llm && d.llm.narrative && d.llm.narrative.lines && d.llm.narrative.lines[0]) {
      pushTimeline({ label: 'Narrative: ' + d.llm.narrative.lines[0], time: ts });
    }
    renderTimeline();
  }

  function init() {
    initAgentGraph();
    initFlowAnimation();
    
    function load() {
      return TMSApi.ai.combined().then(function (res) {
        if (res.ok) render(res.data);
      });
    }
    load();
    setInterval(load, 5000);
    return { refresh: load };
  }

  global.TMSAIOps = { init: init, render: render };
})(typeof window !== 'undefined' ? window : globalThis);
