/**
 * WHY panel — reusable evidence drawer for roads, incidents, routes, emergencies and AI decisions.
 *   TMSWhy.open('road', 'cam2')         // GET /api/city/why/road/cam2
 *   TMSWhy.open('event', eventId)
 *   TMSWhy.open('corridor', corridorId)
 *   TMSWhy.open('decision', 0)          // coordinator recommendation index
 *   TMSWhy.show(whyObject)              // already-computed WHY (e.g. route plan reasoning)
 * Renders only what the backend returns; missing data shows "No live data available".
 */
(function (global) {
  'use strict';

  var CAUSE_LABEL = {
    reported_incident: 'Reported incident',
    hazard_on_road: 'Hazard on roadway',
    lane_blockage: 'Lane blockage',
    demand_surge: 'Demand surge above baseline',
    capacity_constraint: 'Capacity constraint',
    upstream_spillback: 'Upstream spillback',
    pedestrian_activity: 'Pedestrian activity',
    emergency_operation: 'Active emergency corridor',
    vehicle_slowdown: 'Tracked vehicle slowdown',
    adverse_weather: 'Adverse weather (capacity estimate)',
    unexplained_high_density: 'High density — cause not identified',
    emergency_vehicle: 'Emergency vehicle request',
  };
  var EMPTY = 'No live data available';
  var root = null;

  function esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function badge(provenance) {
    var p = String(provenance || 'none').toLowerCase();
    var map = { live: 'LIVE', replay: 'REPLAY', predicted: 'PREDICTED', simulation: 'SIMULATION', operator: 'OPERATOR', gps: 'GPS', satellite: 'SATELLITE', recommendation: 'RECOMMENDATION' };
    var label = map[p] || 'NO DATA';
    var cls = map[p] ? p : 'none';
    return '<span class="cb-badge cb-badge--' + cls + '" title="Data provenance">' + label + '</span>';
  }

  function ensureRoot() {
    if (root) return root;
    root = document.createElement('aside');
    root.className = 'cb-why cb-hud';
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-label', 'Why explanation');
    root.innerHTML =
      '<div class="cb-why__head"><div class="cb-why__kicker">WHY</div><h3 class="cb-why__title" id="cbWhyTitle">—</h3>' +
      '<div id="cbWhyMeta"></div><button type="button" class="cb-why__close" aria-label="Close">×</button></div>' +
      '<div class="cb-tabs" id="cbWhyTabs" role="tablist" hidden></div>' +
      '<div class="cb-why__body" id="cbWhyBody"></div>';
    document.body.appendChild(root);
    root.querySelector('.cb-why__close').addEventListener('click', close);
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape') close(); });
    return root;
  }

  function close() { if (root) root.classList.remove('is-open'); }

  function section(label, html) {
    return '<div class="cb-why__section"><div class="cb-why__label">' + esc(label) + '</div>' + html + '</div>';
  }

  function evidenceList(items) {
    if (!items || !items.length) return '<div class="tms-empty-state">' + EMPTY + '</div>';
    return '<ul class="cb-why__evidence">' + items.map(function (e) {
      return '<li><span>' + esc(e.label || e.source || 'Evidence') + '</span><span>' + esc(e.value != null ? e.value : '') + '</span></li>';
    }).join('') + '</ul>';
  }

  function confidence(c) {
    if (c == null || isNaN(c)) return '<div class="cb-note">' + EMPTY + '</div>';
    var pct = Math.round(Number(c) * 100);
    return '<div class="cb-confidence"><div class="cb-confidence__bar"><i style="width:' + pct + '%"></i></div><b>' + pct + '%</b></div>';
  }

  function forecast(impact) {
    var f = impact && impact.forecast;
    var hs = (f && f.horizons) || [];
    var out = '';
    if (impact && impact.currentDelaySecPer300m != null) {
      out += '<div class="cb-note" style="margin-bottom:0.4rem">Current delay ≈ <b>' + impact.currentDelaySecPer300m + ' s</b> per 300 m' +
        (impact.delaySecPer300mAt30m != null ? ' · at +30 min ≈ <b>' + impact.delaySecPer300mAt30m + ' s</b>' : '') + '</div>';
    }
    if (hs.length) {
      out += '<div class="cb-why__forecast">' + hs.map(function (h) {
        return '<div>+' + h.horizonMin + 'm<b>' + (h.available ? Math.round(h.value * 100) + '%' : '—') + '</b>' + (h.available ? esc(h.level || '') : 'n/a') + '</div>';
      }).join('') + '</div>';
      var reason = hs.filter(function (h) { return !h.available; })[0];
      if (reason) out += '<div class="cb-note" style="margin-top:0.35rem">' + esc(reason.reason) + '</div>';
      if (f.model) out += '<div class="cb-note">Model: ' + esc(f.model) + '</div>';
    }
    if (impact && impact.timeSavedSec != null) {
      out += '<div class="cb-note">Simulated ETA ' + impact.baselineEtaSec + ' s → ' + impact.corridorEtaSec + ' s (' + impact.timeSavedSec + ' s saved)</div>';
      if (impact.note) out += '<div class="cb-note cb-note--warn">' + esc(impact.note) + '</div>';
    }
    if (impact && impact.travelTimeIndexDelta != null) {
      out += '<div class="cb-note">Simulated travel-time index change: ' + impact.travelTimeIndexDelta + '</div>';
    }
    return out || '<div class="cb-note">' + EMPTY + '</div>';
  }

  function render(why) {
    ensureRoot();
    var title = document.getElementById('cbWhyTitle');
    var meta = document.getElementById('cbWhyMeta');
    var body = document.getElementById('cbWhyBody');
    if (!why || why.error || why.dataAvailable === false) {
      title.textContent = (why && why.target && why.target.name) || 'Explanation';
      meta.innerHTML = badge('none');
      body.innerHTML = '<div class="tms-empty-state">' + esc((why && (why.error || why.explanation || why.message)) || EMPTY) + '</div>';
      return;
    }
    var t = why.target || {};
    title.textContent = t.name || t.id || 'Explanation';
    var prov = (why.sourceChain && why.sourceChain[0] && why.sourceChain[0].source) || (why.event && why.event.provenance) || why.provenance || (why.mode === 'RECOMMENDATION' ? 'recommendation' : null);
    meta.innerHTML = '<div class="cb-row">' + (prov ? badge(prov) : '') +
      (why.mode ? badge(String(why.mode).toLowerCase()) : '') +
      (why.state ? '<span class="cb-state cb-state--' + esc(why.state) + '">' + esc(why.state) + '</span>' : '') +
      (why.significant === false ? '<span class="cb-badge cb-badge--live">NORMAL</span>' : '') + '</div>';

    var pc = why.primaryCause;
    var html = '';
    if (why.explanation) html += section('Summary', '<div class="cb-why__text">' + esc(why.explanation) + '</div>');
    html += section('Primary cause', pc
      ? '<div class="cb-why__cause">' + esc(CAUSE_LABEL[pc.cause] || pc.cause) + '</div>' + evidenceList(pc.evidence)
      : '<div class="cb-note">' + (why.significant === false ? 'Traffic within normal range — no cause to explain.' : EMPTY) + '</div>');
    if (why.contributingCauses && why.contributingCauses.length) {
      html += section('Contributing', why.contributingCauses.map(function (c) {
        return '<div class="cb-card"><b style="font-size:0.75rem">' + esc(CAUSE_LABEL[c.cause] || c.cause) + '</b>' + evidenceList(c.evidence) + '</div>';
      }).join(''));
    }
    html += section('Evidence', evidenceList(why.evidence));
    if (why.correlation) {
      html += section('Correlated sources', '<div class="cb-note">' + esc((why.correlation.sources || []).join(' + ')) + ' — ' +
        esc((why.correlation.memberTypes || []).join(', ')) + '<br>' + esc(why.correlation.rule || '') + '</div>');
    }
    html += section('Prediction', forecast(why.predictedImpact));
    html += section('Confidence', confidence(why.confidence));
    if (why.safety && why.safety.checks) {
      html += section('Safety validation', '<ul class="cb-checks">' + why.safety.checks.map(function (c) {
        return '<li class="' + (c.passed ? '' : c.blocking ? 'is-block' : 'is-fail') + '">' + esc(c.check.replace(/_/g, ' ')) + ' — ' + esc(c.detail) + '</li>';
      }).join('') + '</ul>');
    }
    var acts = why.recommendedActions || [];
    html += section('Recommended action', acts.length ? acts.map(function (a) {
      return '<div class="cb-why__action">' + esc(a.text || a.action) + '<small>' +
        esc(a.executionMode === 'recommendation' || a.executionMode === 'RECOMMENDATION' ? 'Recommendation only — requires operator approval; no controller integration' : (a.executionMode || '')) + '</small></div>';
    }).join('') : '<div class="cb-note">No action needed.</div>');
    if (why.caveats && why.caveats.length) {
      html += section('Data caveats', why.caveats.map(function (c) { return '<div class="cb-why__caveat">' + esc(c) + '</div>'; }).join(''));
    }
    if (why.explanationProvider) html += '<div class="cb-note">Explanation by ' + esc(why.explanationProvider) + ' from structured evidence only.</div>';
    body.innerHTML = html;
  }

  // ---------- entity inspector (roads + events): STATE / WHY / PREDICTION / RECOMMENDATION / SIMULATION / HISTORY ----------
  var TABS = { road: ['STATE', 'WHY', 'PREDICTION', 'RECOMMENDATION', 'SIMULATION', 'HISTORY'], event: ['STATE', 'WHY', 'RECOMMENDATION', 'HISTORY'] };
  var current = null;

  function kv(rows) {
    return '<ul class="cb-why__evidence">' + rows.filter(function (r) { return r; }).map(function (r) {
      return '<li><span>' + esc(r[0]) + '</span><span>' + (r[2] ? r[1] : esc(r[1] == null ? '—' : r[1])) + '</span></li>';
    }).join('') + '</ul>';
  }

  function json(url) {
    return fetch(url, { credentials: 'same-origin' }).then(function (r) {
      if (!r.ok) return r.json().catch(function () { return {}; }).then(function (d) { throw new Error(d.error || ('HTTP ' + r.status)); });
      return r.json();
    });
  }

  function setBody(html) { document.getElementById('cbWhyBody').innerHTML = html; }
  function loading() { setBody('<div class="tms-empty-state">Loading…</div>'); }
  function failed(err) {
    var offline = global.navigator && global.navigator.onLine === false;
    setBody('<div class="cb-note cb-note--warn">' + (offline ? 'Offline — check your connection.' : 'Unavailable: ' + esc(err && err.message)) + '</div>');
  }

  function renderTabs(kind) {
    var el = document.getElementById('cbWhyTabs');
    var tabs = TABS[kind];
    if (!tabs) { el.hidden = true; el.innerHTML = ''; return; }
    el.hidden = false;
    el.innerHTML = tabs.map(function (t) { return '<button type="button" role="tab" data-tab="' + t + '" aria-selected="' + (t === 'WHY') + '">' + t + '</button>'; }).join('');
    el.querySelectorAll('[data-tab]').forEach(function (b) {
      b.addEventListener('click', function () {
        el.querySelectorAll('[data-tab]').forEach(function (x) { x.setAttribute('aria-selected', String(x === b)); });
        showTab(b.dataset.tab);
      });
    });
  }

  function showTab(tab) {
    var c = current;
    if (!c) return;
    if (tab === 'WHY') { if (c.why) render(c.why, true); if (c.kind === 'event') renderEvidenceGraph(c.id); return; }
    loading();
    var segId = c.kind === 'road' ? c.id : null;
    if (tab === 'STATE') {
      var p = c.kind === 'road'
        ? Promise.all([json('/api/city/congestion/' + encodeURIComponent(segId)), json('/api/city/entities/road-' + encodeURIComponent(segId)).catch(function () { return null; })])
          .then(function (r) {
            var sgm = r[0] || {}; var ent = r[1] || {};
            if (sgm.available === false || sgm.vehicleCount == null) return setBody('<div class="tms-empty-state">' + EMPTY + '</div>');
            var sp = sgm.speed || {};
            setBody(section('Observation', kv([
              ['Provenance', badge(sgm.provenance), true],
              ['Age', sgm.ageSec != null ? sgm.ageSec + ' s' + (sgm.stale ? ' (stale)' : '') : null],
              ['Vehicles', sgm.vehicleCount], ['Density (PCU/capacity)', sgm.density], ['Congestion', sgm.congestionLevel + ' (' + sgm.score + ')'],
              ['Max lane occupancy', sgm.maxLaneOccupancy != null ? Math.round(sgm.maxLaneOccupancy * 100) + '%' : null],
              ['Speed', sp.estimatedSpeed != null ? sp.estimatedSpeed + ' km/h (' + sp.source + ')' : 'UNKNOWN — ' + (sp.reason || 'not measurable')],
              ['Detector confidence', sgm.confidence],
            ])) + (ent && ent.name ? section('Road', kv([['Name', ent.displayName || ent.name], ['OSM class', ent.highway], ['Lanes', ent.lanes], ['Speed limit', ent.maxspeedKmh ? ent.maxspeedKmh + ' km/h' : null], ['Geometry', ent.geometrySource]])) : ''));
          })
        : json('/api/city/events/' + encodeURIComponent(c.id)).then(function (e) {
          setBody(section('Event', kv([
            ['Type', e.type], ['Severity', e.severity], ['Status', e.status + (e.lifecycle ? ' / ' + e.lifecycle : '')],
            ['Provenance', badge(e.provenance), true], ['Sources', (e.sources || []).join(', ')],
            ['Confidence', e.confidence != null ? Math.round(e.confidence * 100) + '% (noisy-OR over sources)' : null],
            ['First seen', e.firstSeen || e.timestamp], ['Members', (e.relatedEvents || []).length],
          ])));
        });
      return p.catch(failed);
    }
    if (tab === 'PREDICTION') {
      return json('/api/city/predict/seg-' + encodeURIComponent(segId)).then(function (pr) {
        if (!pr.available) return setBody('<div class="tms-empty-state">' + esc(pr.reason || 'Prediction unavailable — not enough history') + '</div>');
        setBody(section('Forecast', badge('predicted') + '<table class="cb-compare"><tr><th>Horizon</th><th>Level</th><th>Score</th><th>P(heavy)</th><th>Model</th></tr>' +
          pr.horizons.map(function (h) {
            return '<tr title="' + esc(h.servedReason || '') + '"><td>' + esc(h.horizon || ('+' + h.horizonMin + 'm')) + '</td><td>' + esc(h.available ? h.level : '—') + '</td><td>' + (h.available ? h.value : '—') + '</td><td>' +
              (h.available && h.probability != null ? Math.round(h.probability * 100) + '%' : '—') + '</td><td class="cc-mono">' + esc(h.modelVersion || (h.available ? '' : 'n/a')) + '</td></tr>';
          }).join('') + '</table>') +
          section('Method', '<div class="cb-note">' + esc(pr.method || '') + '</div>' + pr.horizons.filter(function (h) { return h.servedReason; }).slice(0, 2).map(function (h) { return '<div class="cb-note">+' + h.horizonMin + 'm: ' + esc(h.servedReason) + '</div>'; }).join('')));
      }).catch(failed);
    }
    if (tab === 'RECOMMENDATION') {
      return json('/api/ai/multi-agent').then(function (m) {
        var recs = (m.recommendations || []).filter(function (r) {
          return c.kind === 'road' ? String(r.target || '').indexOf(segId) >= 0 || (r.affectedEntities || []).some(function (x) { return String(x).indexOf(segId) >= 0; })
            : (r.relatedEvents || []).indexOf(c.id) >= 0;
        });
        setBody(recs.length ? recs.map(function (r) {
          return '<div class="cb-why__action">' + esc(r.recommendation) + '<small>' + Math.round((r.confidence || 0) * 100) + '% · ' + esc(r.confidenceBasis || 'agent') + ' · ' +
            esc(r.executionMode || 'advisory') + ' · ' + esc((r.contributors || []).join(', ')) + '</small></div>';
        }).join('') + '<div class="cb-note">Recommendations only — nothing is executed without operator approval.</div>' : '<div class="tms-empty-state">No current recommendation for this ' + c.kind + '.</div>');
      }).catch(failed);
    }
    if (tab === 'SIMULATION') {
      setBody(section('What-if', badge('simulation') + '<div class="cb-row"><button type="button" class="cb-btn" data-insp-sim="close_road">Close this road</button>' +
        '<button type="button" class="cb-btn" data-insp-sim="incident">1-lane incident</button><button type="button" class="cb-btn" data-insp-sim="surge">+25% demand</button></div><div id="cbInspSim"></div>'));
      document.querySelectorAll('[data-insp-sim]').forEach(function (b) {
        b.addEventListener('click', function () {
          var type = b.dataset.inspSim;
          var params = type === 'surge' ? { percent: 25, cameraId: segId } : type === 'incident' ? { cameraId: segId, lanesBlocked: 1 } : { cameraId: segId };
          var out = document.getElementById('cbInspSim');
          out.innerHTML = '<div class="tms-empty-state">Simulating…</div>';
          global.TMSApi.city.simulate({ type: type, params: params }).then(function (res) {
            if (!res.ok) { out.innerHTML = '<div class="cb-note cb-note--warn">' + esc((res.data && res.data.error) || 'Simulation failed') + '</div>'; return; }
            var d = res.data;
            out.innerHTML = kv([['Δ mean v/c', d.delta.meanVC], ['Δ roads over capacity', d.delta.roadsOverCapacity], ['Δ travel-time index', d.delta.travelTimeIndex]]) +
              (d.notes || []).map(function (n) { return '<div class="cb-note">' + esc(n) + '</div>'; }).join('') + '<div class="cb-note">' + esc(d.method) + '</div>';
          });
        });
      });
      return null;
    }
    if (tab === 'HISTORY') {
      var url = c.kind === 'event' ? '/api/city/memory/chain/' + encodeURIComponent(c.id)
        : (c.lat != null ? '/api/city/memory?lat=' + c.lat + '&lng=' + c.lng + '&radius=300&limit=40' : '/api/city/memory?entityId=' + encodeURIComponent(segId) + '&limit=40');
      return json(url).then(function (d) {
        var rows = d.records || [];
        setBody(rows.length ? section('Decision memory', '<ul class="cb-why__evidence">' + rows.slice(0, 40).map(function (r) {
          return '<li><span><b>' + esc(r.kind) + '</b> · ' + esc(r.summary) + '</span><span>' + esc(new Date(r.ts).toLocaleString()) + '</span></li>';
        }).join('') + '</ul>') : '<div class="tms-empty-state">No recorded events, decisions or actions here yet.</div>');
      }).catch(failed);
    }
    return null;
  }

  function open(kind, id, query) {
    ensureRoot();
    current = { kind: kind, id: id, why: null, lat: null, lng: null };
    renderTabs(kind);
    document.getElementById('cbWhyTitle').textContent = 'Analysing…';
    document.getElementById('cbWhyMeta').innerHTML = '';
    document.getElementById('cbWhyBody').innerHTML = '<div class="tms-empty-state">Gathering evidence…</div>';
    root.classList.add('is-open');
    return global.TMSApi.city.why(kind, id, query).then(function (res) {
      var why = res.ok ? res.data : { error: (res.data && res.data.error) || 'Explanation unavailable' };
      if (current && current.id === id) {
        current.why = why;
        var t = why.target || {};
        if (t.lat != null) { current.lat = t.lat; current.lng = t.lng; } else if (why.event) { current.lat = why.event.latitude; current.lng = why.event.longitude; }
      }
      render(why);
      if (kind === 'event' && res.ok) return renderEvidenceGraph(id);
    }).catch(function () { render({ error: 'Explanation unavailable' }); });
  }

  var BRANCH_LABEL = { cctv: 'CCTV', lane: 'Lane AI', satellite: 'Satellite', route: 'Routing', gps: 'GPS', operator: 'Operator', historical: 'Historical (same place)' };

  function renderEvidenceGraph(eventId) {
    return fetch('/api/city/events/' + encodeURIComponent(eventId) + '/evidence-graph', { credentials: 'include' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (g) {
        if (!g) return;
        var body = document.getElementById('cbWhyBody');
        var html = '<ul class="cb-tree"><li><b>' + esc(g.event.eventId) + '</b> · ' + esc(g.event.type) + ' · ' + Math.round(g.event.confidence * 100) + '%<ul>' +
          Object.keys(BRANCH_LABEL).map(function (k) {
            var leaves = g.branches[k] || [];
            return '<li class="' + (leaves.length ? '' : 'cb-tree--empty') + '">' + BRANCH_LABEL[k] + ' <span class="cb-note">(' + leaves.length + ')</span>' +
              (leaves.length ? '<ul>' + leaves.slice(0, 5).map(function (l) {
                var ev = (l.evidence || [])[0];
                return '<li><span class="cc-mono">' + esc(l.eventId) + '</span> ' + esc(l.type) + (l.confidence != null ? ' · ' + Math.round(l.confidence * 100) + '%' : '') +
                  (ev ? ' — ' + esc(ev.label) + ': ' + esc(ev.value) : '') + (l.resolvedAt ? ' · resolved ' + esc(new Date(l.resolvedAt).toLocaleString()) : '') + '</li>';
              }).join('') + '</ul>' : '') + '</li>';
          }).join('') + '</ul></li></ul>' +
          '<div class="cb-note">' + g.fusion.independentBranches.length + ' independent branch(es): ' + esc(g.fusion.independentBranches.join(', ') || 'none') + '. ' + esc(g.fusion.rule) + '</div>';
        body.insertAdjacentHTML('beforeend', section('Evidence graph', html));
      }).catch(function () {});
  }

  function show(why) {
    current = null;
    if (root) renderTabs(null);
    ensureRoot();
    render(why);
    root.classList.add('is-open');
  }

  /** WHY object for a route plan returned by /api/city/route. */
  function fromRoutePlan(plan) {
    var sel = plan.selected;
    var worst = (sel.monitoredRoads || []).filter(function (r) { return r.observed; });
    return {
      target: { kind: 'route', id: sel.label, name: 'Route ' + sel.label + ' (' + plan.strategy + ')' },
      significant: true,
      primaryCause: { cause: 'strategy:' + plan.strategy, evidence: plan.reasoning.map(function (r) { return { label: 'Reason', value: r }; }) },
      evidence: plan.candidates.map(function (c) {
        return { label: 'Route ' + c.label + (c.source === 'osrm-via-detour' ? ' (detour)' : ''), value: c.predictedDurationMin + ' min · ' + c.distanceKm + ' km · +' + c.predictedDelayMin + ' min delay · risk ' + c.safetyRisk };
      }).concat(worst.map(function (r) { return { label: r.road, value: (r.level || 'n/a') + (r.predictedAtHorizonMin ? ' (forecast +' + r.predictedAtHorizonMin + 'm)' : '') }; })),
      confidence: worst.length && worst.every(function (r) { return r.confidence != null; })
        ? worst.reduce(function (s, r) { return s + r.confidence; }, 0) / worst.length : null,
      predictedImpact: null,
      recommendedActions: [{ action: 'follow_route', text: 'Follow Route ' + sel.label + ': ' + sel.predictedDurationMin + ' min', executionMode: 'advisory' }],
      caveats: worst.length ? [] : ['No live congestion data on candidate routes — ranking uses OSRM travel time only.'],
      explanation: plan.reasoning.join(' '),
    };
  }

  // One delegated handler for WHY buttons on every page (popups, lists, panels).
  if (global.document) {
    global.document.addEventListener('click', function (e) {
      var t = e.target && e.target.closest ? e.target.closest('[data-why-road],[data-why-event],[data-why-corridor],[data-why-decision]') : null;
      if (!t) return;
      if (t.dataset.whyRoad) open('road', t.dataset.whyRoad);
      else if (t.dataset.whyEvent) open('event', t.dataset.whyEvent);
      else if (t.dataset.whyCorridor) open('corridor', t.dataset.whyCorridor);
      else if (t.dataset.whyDecision) {
        var q = t.dataset.whyDecision;
        open('decision', q.indexOf('=') >= 0 ? null : q, q.indexOf('=') >= 0 ? q : null);
      }
    });
  }

  global.TMSWhy = { open: open, show: show, close: close, fromRoutePlan: fromRoutePlan };
  global.TMSCityUI = { badge: badge, esc: esc, EMPTY: EMPTY };
})(typeof window !== 'undefined' ? window : globalThis);
