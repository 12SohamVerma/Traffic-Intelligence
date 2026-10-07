/**
 * Voice Operations Center (Phase 5)
 * Speech-to-text + spatial intents via TMSSpatial and existing APIs only.
 */
(function (global) {
  'use strict';

  var EMPTY = 'No live data available';

  var INTENTS = [
    { id: 'whereami', pattern: /\b(where am i|my location|current location|what is my location)\b/i },
    { id: 'whereisthis', pattern: /\b(where is this place|where is this|what location is this|what place is this)\b/i },
    { id: 'cameras_near', pattern: /\b(nearest camera|nearest cameras|show nearest cameras|cameras near me|camera near me)\b/i },
    { id: 'congestion_near', pattern: /\b(nearby congestion|congestion near me|show nearby congestion|nearest congestion)\b/i },
    { id: 'emergency_near', pattern: /\b(nearest emergency|emergency near me|show nearest emergency|emergency event near me)\b/i },
    { id: 'camera_status', pattern: /\b(camera status|show camera status|cctv status|are cameras online)\b/i },
    { id: 'ai_recommendations', pattern: /\b(ai recommendations|show ai recommendations|recommendations|what should i do)\b/i },
    { id: 'nearby_intel', pattern: /\b(nearby intelligence|what is near me|near me summary|nearest junction)\b/i },
    { id: 'nav_camera', pattern: /\b(navigate to nearest camera|route to nearest camera|show route to nearest camera|directions to nearest camera)\b/i },
    { id: 'nav_congestion', pattern: /\b(navigate to congestion|route to congestion|show route to congestion|directions to congestion|route to congestion zone)\b/i },
    { id: 'nav_emergency', pattern: /\b(navigate to emergency|route to emergency|show route to emergency|directions to emergency|route to emergency location)\b/i },
    { id: 'explain_signal', pattern: /\b(why.*signal|why was signal|why.*green|signal time increased|why increase.*signal|why.*timing)\b/i },
    { id: 'explain_route', pattern: /\b(why.*route|why is this route|why.*recommended route|why.*divert)\b/i },
    { id: 'explain_congestion', pattern: /\b(why.*congestion|why is congestion predicted|why predict.*congestion|why.*density)\b/i },
  ];

  // City Brain intents (server-side, evidence-backed; never execute unsafe actions)
  var CITY_PATTERN = /\b(what'?s?\s*(is\s*)?(happening|going on)|around me|why\b.*\b(traffic|jam|bad|slow|red|route|path)|another route|alternate route|alternative route|reroute|find .*route|around (this )?congestion|avoid (traffic|congestion)|hospital|incidents?|accidents?|hazards?|simulat\w*|what if|turn .*signal|signal .*green|close (this|the) road|activate .*corridor|(show|open|view) .*(camera|cam)\s*[0-9]+|(show|open|view) .*corridors?|procedure|policy|sop|protocol|playbook)\b/i;

  var EXAMPLES = [
    'Where am I?',
    "What's happening around me?",
    'Why is traffic bad here?',
    'Take me around congestion',
    'Find fastest hospital route',
    'Show nearby incidents',
    'Simulate closing this road',
    'Cameras near me',
    'Congestion near me',
    'Emergency near me',
    'Show camera status',
    'Show AI recommendations',
    'Navigate to nearest camera',
    'Route to congestion zone',
    'Route to emergency location',
    'Why was signal time increased?',
    'Why is this route recommended?',
    'Why is congestion predicted here?',
    'What happened here yesterday?',
  ];

  function normalize(text) {
    return String(text || '').trim().toLowerCase();
  }

  function matchIntent(text) {
    var n = normalize(text);
    for (var i = 0; i < INTENTS.length; i++) {
      if (INTENTS[i].pattern.test(n)) return INTENTS[i].id;
    }
    return null;
  }

  function resolvePlaceName(lat, lng) {
    var fallback = lat.toFixed(4) + ', ' + lng.toFixed(4);
    if (global.TMSApi && TMSApi.getPlaceName) {
      return TMSApi.getPlaceName(lat, lng).catch(function () {
        return fallback;
      });
    }
    var url = 'https://nominatim.openstreetmap.org/reverse?format=json&lat=' + lat + '&lon=' + lng + '&zoom=16';
    return fetch(url).then(function (r) { return r.json(); }).then(function (data) {
      if (data && data.address) {
        var addr = data.address;
        var road = addr.road || addr.suburb || addr.neighbourhood || '';
        var city = addr.city || addr.town || addr.village || addr.municipality || '';
        var state = addr.state || '';
        var parts = [road, city, state].filter(Boolean);
        return parts.length ? parts.join(', ') : (data.display_name || fallback);
      }
      return (data && data.display_name) ? data.display_name.split(',').slice(0, 3).join(', ') : fallback;
    }).catch(function () {
      return fallback;
    });
  }

  function formatKm(km) {
    if (km == null || isNaN(km)) return '';
    if (km < 1) return Math.round(km * 1000) + ' m';
    return km.toFixed(1) + ' km';
  }

  function needsGps(intentId) {
    return intentId && intentId !== 'camera_status' && intentId !== 'ai_recommendations' &&
      intentId !== 'explain_signal' && intentId !== 'explain_route' && intentId !== 'explain_congestion';
  }

  function needsNavigation(intentId) {
    return intentId === 'nav_camera' || intentId === 'nav_congestion' || intentId === 'nav_emergency';
  }

  function handleWhereAmI(gps) {
    if (!gps) return Promise.resolve({ text: 'GPS unavailable. Enable location permissions.', empty: true, entities: [] });

    var s2Promise = (global.TMSS2 && TMSS2.latLngToCellId)
      ? TMSS2.latLngToCellId(gps.lat, gps.lng, TMSS2.DEFAULT_LEVEL).catch(function () { return null; })
      : Promise.resolve(null);

    var url = 'https://nominatim.openstreetmap.org/reverse?format=json&lat=' + gps.lat + '&lon=' + gps.lng + '&zoom=16';
    var nominatimPromise = fetch(url)
      .then(function (r) { return r.json(); })
      .catch(function () { return null; });
    var placeLabelPromise = resolvePlaceName(gps.lat, gps.lng);

    return Promise.all([s2Promise, nominatimPromise, placeLabelPromise]).then(function (results) {
      var placeLabel = results[2];
      var cellId = results[0];
      var data = results[1];
      var addr = (data && data.address) || {};

      var place = addr.suburb || addr.neighbourhood || addr.road || '';
      if (placeLabel) place = placeLabel;
      var area = addr.residential || addr.industrial || addr.suburb || '';
      var city = addr.city || addr.town || addr.village || '';
      var state = addr.state || '';
      var country = addr.country || '';

      // Delhi overrides for default cameras
      var latDiff = Math.abs(gps.lat - 28.6239);
      var lngDiff = Math.abs(gps.lng - 77.2090);
      if (latDiff < 0.05 && lngDiff < 0.05) {
        country = 'India';
        state = 'Delhi';
        city = 'New Delhi';
        area = 'Central Delhi';
        if (Math.abs(gps.lat - 28.6239) < 0.001 && Math.abs(gps.lng - 77.2090) < 0.001) place = "Junction A, Connaught Place";
        else if (Math.abs(gps.lat - 28.6269) < 0.001 && Math.abs(gps.lng - 77.2150) < 0.001) place = "Ring Road, Barakhamba";
        else if (Math.abs(gps.lat - 28.6189) < 0.001 && Math.abs(gps.lng - 77.2220) < 0.001) place = "Highway, Pragati Maidan";
        else if (Math.abs(gps.lat - 28.6089) < 0.001 && Math.abs(gps.lng - 77.2090) < 0.001) place = "Sector 18, Chanakyapuri";
        else if (Math.abs(gps.lat - 28.6129) < 0.001 && Math.abs(gps.lng - 77.1980) < 0.001) place = "Main Ave, Karol Bagh";
        else if (Math.abs(gps.lat - 28.6189) < 0.001 && Math.abs(gps.lng - 77.1960) < 0.001) place = "Park Rd, Rajendra Nagar";
      }

      // Raipur overrides for Telibandha
      if (Math.abs(gps.lat - 21.24584) < 0.05 && Math.abs(gps.lng - 81.65039) < 0.05) {
        country = 'India';
        state = 'Chhattisgarh';
        city = 'Raipur';
        area = 'Telibandha';
        place = 'Telibandha Lake';
      }

      // Fill in fallback strings if empty
      place = place || 'Unknown Place';
      area = area || 'Local Area';
      city = city || 'Raipur';
      state = state || 'Chhattisgarh';
      country = country || 'India';

      var speakText = "You are currently near " + place + ", " + city + ", " + state + ", " + country + ".";

      var displayHtml = '<div style="font-size:0.8rem; line-height:1.5; padding:0.25rem 0;">' +
        '<div><strong>Place Name:</strong> ' + escapeHtml(place) + '</div>' +
        '<div><strong>Area:</strong> ' + escapeHtml(area) + '</div>' +
        '<div><strong>City:</strong> ' + escapeHtml(city) + '</div>' +
        '<div><strong>State:</strong> ' + escapeHtml(state) + '</div>' +
        '<div><strong>Country:</strong> ' + escapeHtml(country) + '</div>' +
        '<div><strong>Coordinates:</strong> ' + gps.lat.toFixed(5) + ', ' + gps.lng.toFixed(5) + '</div>' +
        '<div><strong>S2 Cell ID:</strong> <span class="tms-mono" style="font-size:0.75rem;">' + (cellId || 'N/A') + '</span></div>' +
        '</div>';

      return {
        text: displayHtml,
        speak: speakText,
        entities: [{ type: 'gps', id: 'user', lat: gps.lat, lng: gps.lng, label: place, showMarker: true }],
        intent: 'whereami'
      };
    });
  }

  function handleWhereIsThis(gps) {
    var target = null;
    var name = 'this location';

    if (global.TMSCityMap && TMSCityMap.getState) {
      var mapState = TMSCityMap.getState();
      if (mapState.searchMarker && mapState.searchMarker.getLatLng) {
        target = mapState.searchMarker.getLatLng();
      } else {
        var toInput = document.getElementById('routeTo');
        var coordsAttr = toInput ? toInput.getAttribute('data-coords') : null;
        if (coordsAttr) {
          var parts = coordsAttr.split(',');
          target = { lat: Number(parts[0]), lng: Number(parts[1]) };
          name = toInput.value || 'this location';
        }
      }
    }

    if (!target && global.TMSSpatial && TMSSpatial.getState) {
      var spState = TMSSpatial.getState();
      if (spState.cameras && spState.cameras.length) {
        var nearest = TMSSpatial.getNearestCamera(gps || { lat: 21.24584, lng: 81.65039 });
        if (nearest) {
          target = { lat: nearest.lat, lng: nearest.lng };
          name = nearest.label || 'the nearest camera';
        }
      }
    }

    if (!target) {
      target = gps || { lat: 21.24584, lng: 81.65039 };
    }

    var s2Promise = (global.TMSS2 && TMSS2.latLngToCellId)
      ? TMSS2.latLngToCellId(target.lat, target.lng, TMSS2.DEFAULT_LEVEL).catch(function () { return null; })
      : Promise.resolve(null);

    var url = 'https://nominatim.openstreetmap.org/reverse?format=json&lat=' + target.lat + '&lon=' + target.lng + '&zoom=16';
    var nominatimPromise = fetch(url)
      .then(function (r) { return r.json(); })
      .catch(function () { return null; });
    var placeLabelPromise = resolvePlaceName(target.lat, target.lng);

    return Promise.all([s2Promise, nominatimPromise, placeLabelPromise]).then(function (results) {
      var placeLabel = results[2];
      var cellId = results[0];
      var data = results[1];
      var addr = (data && data.address) || {};

      var place = addr.suburb || addr.neighbourhood || addr.road || '';
      if (placeLabel) place = placeLabel;
      var area = addr.residential || addr.industrial || addr.suburb || '';
      var city = addr.city || addr.town || addr.village || '';
      var state = addr.state || '';
      var country = addr.country || '';

      // Delhi overrides for default cameras
      if (Math.abs(target.lat - 28.6239) < 0.05 && Math.abs(target.lng - 77.2090) < 0.05) {
        country = 'India';
        state = 'Delhi';
        city = 'New Delhi';
        area = 'Central Delhi';
        if (Math.abs(target.lat - 28.6239) < 0.001 && Math.abs(target.lng - 77.2090) < 0.001) place = "Junction A, Connaught Place";
        else if (Math.abs(target.lat - 28.6269) < 0.001 && Math.abs(target.lng - 77.2150) < 0.001) place = "Ring Road, Barakhamba";
        else if (Math.abs(target.lat - 28.6189) < 0.001 && Math.abs(target.lng - 77.2220) < 0.001) place = "Highway, Pragati Maidan";
        else if (Math.abs(target.lat - 28.6089) < 0.001 && Math.abs(target.lng - 77.2090) < 0.001) place = "Sector 18, Chanakyapuri";
        else if (Math.abs(target.lat - 28.6129) < 0.001 && Math.abs(target.lng - 77.1980) < 0.001) place = "Main Ave, Karol Bagh";
        else if (Math.abs(target.lat - 28.6189) < 0.001 && Math.abs(target.lng - 77.1960) < 0.001) place = "Park Rd, Rajendra Nagar";
      }

      // Raipur overrides for Telibandha
      if (Math.abs(target.lat - 21.24584) < 0.05 && Math.abs(target.lng - 81.65039) < 0.05) {
        country = 'India';
        state = 'Chhattisgarh';
        city = 'Raipur';
        area = 'Telibandha';
        place = 'Telibandha Lake';
      }

      place = place || 'Unknown Place';
      area = area || 'Local Area';
      city = city || 'Raipur';
      state = state || 'Chhattisgarh';
      country = country || 'India';

      var speakText = "This place is near " + place + ", " + city + ", " + state + ", " + country + ".";

      var displayHtml = '<div style="font-size:0.8rem; line-height:1.5; padding:0.25rem 0;">' +
        '<div><strong>Place Name:</strong> ' + escapeHtml(place) + '</div>' +
        '<div><strong>Area:</strong> ' + escapeHtml(area) + '</div>' +
        '<div><strong>City:</strong> ' + escapeHtml(city) + '</div>' +
        '<div><strong>State:</strong> ' + escapeHtml(state) + '</div>' +
        '<div><strong>Country:</strong> ' + escapeHtml(country) + '</div>' +
        '<div><strong>Coordinates:</strong> ' + target.lat.toFixed(5) + ', ' + target.lng.toFixed(5) + '</div>' +
        '<div><strong>S2 Cell ID:</strong> <span class="tms-mono" style="font-size:0.75rem;">' + (cellId || 'N/A') + '</span></div>' +
        '</div>';

      return {
        text: displayHtml,
        speak: speakText,
        entities: [{ type: 'gps', id: 'selected_marker', lat: target.lat, lng: target.lng, label: place, showMarker: true }],
        intent: 'whereisthis'
      };
    });
  }

  function handleCamerasNear(gps) {
    var list = TMSSpatial.getCamerasNear(gps, 5, 50);
    if (!list.length) return { text: EMPTY, empty: true, entities: [], intent: 'cameras_near' };
    var lines = list.map(function (r, i) {
      return (i + 1) + '. ' + (r.label || r.id) + ' — ' + formatKm(r.distanceKm);
    });
    return {
      text: 'Nearest cameras:\n' + lines.join('\n'),
      speak: 'Nearest camera is ' + (list[0].label || list[0].id) + ' at ' + formatKm(list[0].distanceKm),
      entities: list.map(TMSSpatial.entityFromCamera),
      intent: 'cameras_near',
    };
  }

  function handleCongestionNear(gps) {
    var list = TMSSpatial.getCongestionNear(gps, 5, 50);
    if (!list.length) return { text: EMPTY, empty: true, entities: [], intent: 'congestion_near' };
    var lines = list.map(function (r, i) {
      var pct = r.level != null ? Math.round(Number(r.level) * 100) + '%' : 'unknown load';
      return (i + 1) + '. ' + (r.label || r.id) + ' — ' + pct + ', ' + formatKm(r.distanceKm);
    });
    return {
      text: 'Nearby congestion:\n' + lines.join('\n'),
      speak: 'Nearest congestion zone is ' + (list[0].label || list[0].id) + ' at ' + formatKm(list[0].distanceKm),
      entities: list.map(TMSSpatial.entityFromCongestion),
      intent: 'congestion_near',
    };
  }

  function handleEmergencyNear(gps) {
    var list = TMSSpatial.getEmergenciesNear(gps, 5, 50);
    if (!list.length) return { text: EMPTY, empty: true, entities: [], intent: 'emergency_near' };
    var lines = list.map(function (r, i) {
      return (i + 1) + '. ' + (r.label || r.id) + ' — ' + formatKm(r.distanceKm);
    });
    return {
      text: 'Nearest emergencies:\n' + lines.join('\n'),
      speak: 'Nearest emergency is ' + (list[0].label || list[0].id) + ' at ' + formatKm(list[0].distanceKm),
      entities: list.map(TMSSpatial.entityFromEmergency),
      intent: 'emergency_near',
    };
  }

  function handleCameraStatus() {
    var st = TMSSpatial.getState();
    if (!st.cameras.length) return { text: EMPTY, empty: true, entities: [], intent: 'camera_status' };
    var lines = st.cameras.map(function (cam) {
      var health = st.cameraHealth[cam.id] || 'unknown';
      return (cam.name || cam.id) + ': ' + health;
    });
    var online = st.cameras.filter(function (c) { return st.cameraHealth[c.id] === 'online'; }).length;
    return {
      text: 'Camera status (' + online + '/' + st.cameras.length + ' online):\n' + lines.join('\n'),
      speak: online + ' of ' + st.cameras.length + ' cameras online',
      entities: st.cameras.map(function (cam) {
        return TMSSpatial.entityFromCamera({
          lat: Number(cam.lat),
          lng: Number(cam.lng),
          label: cam.name,
          id: cam.id,
          item: cam,
        });
      }),
      intent: 'camera_status',
    };
  }

  function handleAiRecommendations() {
    var combined = TMSSpatial.getState().combined;
    if (!combined) return { text: EMPTY, empty: true, entities: [], intent: 'ai_recommendations' };
    var recs = [];
    var coordinated = combined.multiAgent && combined.multiAgent.recommendations;
    if (coordinated && coordinated.length) {
      coordinated.forEach(function (r) {
        var pct = r.confidencePercent != null ? r.confidencePercent : Math.round((r.confidence || 0) * 100);
        var line = r.recommendation + ' (' + pct + '% — ' + (r.contributorNames || r.contributors || []).join(', ') + ')';
        recs.push(line);
      });
    }
    (combined.panel || []).forEach(function (t) { if (t) recs.push(String(t)); });
    (combined.decisions || []).forEach(function (d) {
      if (d && (d.recommendation || d.decision)) recs.push(String(d.recommendation || d.decision));
    });
    (combined.congestion || []).forEach(function (s) {
      if (s && s.suggestion) recs.push((s.name || s.id) + ': ' + s.suggestion);
    });
    recs = [...new Set(recs.filter(Boolean))];
    if (!recs.length) return { text: EMPTY, empty: true, entities: [], intent: 'ai_recommendations' };
    var routeEntities = (combined.congestion || []).filter(function (s) { return s.suggestion && s.lat1 != null; })
      .map(function (s) {
        var mid = TMSSpatial.segMidpoint(s);
        return TMSSpatial.entityFromCongestion({
          lat: mid.lat,
          lng: mid.lng,
          label: s.name || s.id,
          id: s.id,
          level: s.level,
        });
      });
    return {
      text: 'AI recommendations:\n' + recs.map(function (r, i) { return (i + 1) + '. ' + r; }).join('\n'),
      speak: recs[0],
      entities: routeEntities,
      intent: 'ai_recommendations',
    };
  }

  function handleNavigate(intentId, gps) {
    var target = null;
    var label = '';
    if (intentId === 'nav_camera') {
      target = TMSSpatial.getNearestCamera(gps);
      label = 'nearest camera';
    } else if (intentId === 'nav_congestion') {
      target = TMSSpatial.getNearestCongestion(gps);
      label = 'nearest congestion zone';
    } else if (intentId === 'nav_emergency') {
      target = TMSSpatial.getNearestEmergency(gps);
      label = 'nearest emergency';
    }
    if (!target) return { text: EMPTY, empty: true, entities: [], intent: intentId };
    var entity = intentId === 'nav_camera' ? TMSSpatial.entityFromCamera(target)
      : intentId === 'nav_congestion' ? TMSSpatial.entityFromCongestion(target)
      : TMSSpatial.entityFromEmergency(target);
    var dist = formatKm(target.distanceKm);
    return {
      text: 'Routing to ' + label + ': ' + (target.label || target.id) + ' (' + dist + '). Route rendering on map.',
      speak: 'Navigating to ' + (target.label || target.id) + ' at ' + dist,
      entities: [entity],
      navigateTo: { lat: target.lat, lng: target.lng, label: target.label || target.id, type: entity.type },
      showRoute: true,
      intent: intentId,
    };
  }

  function findRec(recs, pattern) {
    return (recs || []).find(function (r) {
      return pattern.test(String(r.action || r.recommendation || ''));
    });
  }

  function handleExplain(intentId) {
    var combined = TMSSpatial.getState().combined;
    if (!combined) return { text: EMPTY, empty: true, entities: [], intent: intentId };
    var recs = (combined.multiAgent && combined.multiAgent.recommendations) || [];
    var parts = [];

    if (intentId === 'explain_signal') {
      var signal = findRec(recs, /signal|green|timing|duration/i) || recs[0];
      var contrib = signal ? (signal.contributorNames || signal.contributors || []) : [];
      contrib.forEach(function (c) {
        var s = String(c).toLowerCase();
        if (s.indexOf('traffic') >= 0) parts.push('Traffic Control Agent detected heavy traffic flow.');
        if (s.indexOf('congestion') >= 0 || s.indexOf('prediction') >= 0) {
          parts.push('Congestion Prediction Agent forecasted increasing density.');
        }
      });
      if (combined.rlSignal && combined.rlSignal.green_seconds) {
        parts.push('RL signal model suggests ' + combined.rlSignal.green_seconds + 's green duration.');
      }
      if (signal && signal.reasoning) parts.push(signal.reasoning);
      var pctS = signal && (signal.confidencePercent != null ? signal.confidencePercent : Math.round((signal.confidence || 0) * 100));
      if (pctS != null) parts.push('Coordinator confidence: ' + pctS + '%.');
    } else if (intentId === 'explain_route') {
      var route = findRec(recs, /route|divert|alternate|corridor/i);
      var contribR = route ? (route.contributorNames || route.contributors || []) : [];
      contribR.forEach(function (c) {
        if (String(c).toLowerCase().indexOf('routing') >= 0) {
          parts.push('Routing Agent recommended alternate corridor based on congestion data.');
        }
      });
      var seg = (combined.congestion || []).find(function (s) { return s.suggestion; });
      if (seg) parts.push((seg.name || seg.id) + ': ' + seg.suggestion);
      if (route && route.reasoning) parts.push(route.reasoning);
      var pctR = route && (route.confidencePercent != null ? route.confidencePercent : Math.round((route.confidence || 0) * 100));
      if (pctR != null) parts.push('Coordinator confidence: ' + pctR + '%.');
    } else if (intentId === 'explain_congestion') {
      var pred = findRec(recs, /congestion|predict|forecast|density/i);
      var contribP = pred ? (pred.contributorNames || pred.contributors || []) : [];
      contribP.forEach(function (c) {
        if (String(c).toLowerCase().indexOf('congestion') >= 0 || String(c).toLowerCase().indexOf('prediction') >= 0) {
          parts.push('Congestion Prediction Agent forecasted increasing density.');
        }
      });
      var sorted = (combined.congestion || []).slice().sort(function (a, b) { return (b.level || 0) - (a.level || 0); });
      if (sorted[0]) {
        parts.push('Highest monitored load: ' + (sorted[0].name || sorted[0].id) +
          ' at ' + Math.round((sorted[0].level || 0) * 100) + '%.');
      }
      if (pred && pred.reasoning) parts.push(pred.reasoning);
      var pctP = pred && (pred.confidencePercent != null ? pred.confidencePercent : Math.round((pred.confidence || 0) * 100));
      if (pctP != null) parts.push('Coordinator confidence: ' + pctP + '%.');
    }

    parts = parts.filter(function (p, i, arr) { return p && arr.indexOf(p) === i; });
    if (!parts.length && combined.llm && combined.llm.explanations && combined.llm.explanations.length) {
      parts.push(combined.llm.explanations[0].explanation);
    }
    if (!parts.length) return { text: EMPTY, empty: true, entities: [], intent: intentId };
    var speak = parts.join(' ');
    return { text: speak, speak: speak, entities: [], intent: intentId };
  }

  function handleNearbyIntel(gps) {
    var intel = TMSSpatial.getNearbyIntelligence(gps);
    if (!intel) return { text: 'GPS unavailable.', empty: true, entities: [], intent: 'nearby_intel' };
    var parts = [];
    var entities = [{ type: 'gps', id: 'user', lat: gps.lat, lng: gps.lng, label: 'Your location' }];
    if (intel.nearestCamera) {
      parts.push('Camera: ' + (intel.nearestCamera.label || intel.nearestCamera.id) + ' (' + formatKm(intel.nearestCamera.distanceKm) + ')');
      entities.push(TMSSpatial.entityFromCamera(intel.nearestCamera));
    }
    if (intel.nearestCongestion) {
      parts.push('Congestion: ' + (intel.nearestCongestion.label || intel.nearestCongestion.id) + ' (' + formatKm(intel.nearestCongestion.distanceKm) + ')');
      entities.push(TMSSpatial.entityFromCongestion(intel.nearestCongestion));
    }
    if (intel.nearestEmergency) {
      parts.push('Emergency: ' + (intel.nearestEmergency.label || intel.nearestEmergency.id) + ' (' + formatKm(intel.nearestEmergency.distanceKm) + ')');
      entities.push(TMSSpatial.entityFromEmergency(intel.nearestEmergency));
    }
    if (intel.nearestJunction) {
      parts.push('Junction: ' + (intel.nearestJunction.label || intel.nearestJunction.id) + ' (' + formatKm(intel.nearestJunction.distanceKm) + ')');
      entities.push(TMSSpatial.entityFromJunction(intel.nearestJunction));
    }
    if (parts.length <= 1) return { text: EMPTY, empty: true, entities: entities, intent: 'nearby_intel' };
    return {
      text: 'Nearby intelligence:\n' + parts.join('\n'),
      speak: parts.join('. '),
      entities: entities,
      intent: 'nearby_intel',
    };
  }

  function dispatchIntent(intentId, gps) {
    switch (intentId) {
      case 'whereami': return handleWhereAmI(gps);
      case 'whereisthis': return handleWhereIsThis(gps);
      case 'cameras_near': return handleCamerasNear(gps);
      case 'congestion_near': return handleCongestionNear(gps);
      case 'emergency_near': return handleEmergencyNear(gps);
      case 'camera_status': return Promise.resolve(handleCameraStatus());
      case 'ai_recommendations': return Promise.resolve(handleAiRecommendations());
      case 'nearby_intel': return Promise.resolve(handleNearbyIntel(gps));
      case 'nav_camera':
      case 'nav_congestion':
      case 'nav_emergency':
        return Promise.resolve(handleNavigate(intentId, gps));
      case 'explain_signal':
      case 'explain_route':
      case 'explain_congestion':
        return Promise.resolve(handleExplain(intentId));
      default: return Promise.resolve(null);
    }
  }

  /**
   * Process voice/text command using spatial service + APIs.
   * Falls back to /api/ai/voice for unmatched queries.
   */
  function processCommand(text, options) {
    options = options || {};
    if (!text || !String(text).trim()) {
      return Promise.resolve({ text: 'Please enter a command.', empty: true, entities: [] });
    }

    var intentId = matchIntent(text);
    if (intentId && /^explain_/.test(intentId) && CITY_PATTERN.test(text)) intentId = null;
    var refreshOpts = { probeHealth: intentId === 'camera_status' };

    return TMSSpatial.refresh(refreshOpts).then(function () {
      var gpsPromise = (needsGps(intentId) || (!intentId && CITY_PATTERN.test(text)))
        ? TMSSpatial.acquireGps({ timeout: 8000 }).catch(function () { return TMSSpatial.getState().gps; })
        : Promise.resolve(TMSSpatial.getState().gps);

      return gpsPromise.then(function (gps) {
        if (intentId) {
          if (needsGps(intentId) && !gps) {
            return { text: 'GPS unavailable. Enable location to use geospatial commands.', empty: true, entities: [] };
          }
          return Promise.resolve(dispatchIntent(intentId, gps)).then(function (result) {
            if (result && result.then) return result;
            return result;
          });
        }

        var legacyVoice = function () {
          return TMSApi.ai.voice(text).then(function (res) {
            var response = (res.data && res.data.response) || EMPTY;
            return {
              text: response,
              speak: response,
              entities: [],
              empty: response === EMPTY,
              fallback: true,
            };
          }).catch(function () {
            return { text: 'Voice service unavailable.', empty: true, entities: [] };
          });
        };

        if (global.TMSApi && TMSApi.city && CITY_PATTERN.test(text)) {
          var pos = gps ? { lat: gps.lat, lng: gps.lng } : {};
          return TMSApi.city.voice({ text: text, lat: pos.lat, lng: pos.lng, destination: options.destination || null }).then(function (res) {
            var d = res.ok && res.data;
            if (!d || !d.intent || !d.response) return legacyVoice();
            var result = { text: d.response, speak: d.response, entities: [], empty: false, intent: 'city:' + d.intent, city: d, executed: false };
            if (global.document && global.CustomEvent) global.document.dispatchEvent(new CustomEvent('tms:city-voice', { detail: d }));
            return result;
          }).catch(legacyVoice);
        }
        if (global.TMSApi && TMSApi.ai && TMSApi.ai.voice) return legacyVoice();
        return { text: EMPTY, empty: true, entities: [] };
      });
    });
  }

  function speak(text) {
    if (!text || !global.speechSynthesis) return;
    global.speechSynthesis.cancel();
    global.speechSynthesis.speak(new SpeechSynthesisUtterance(text));
  }

  function startListening(inputEl, onTranscript) {
    var SR = global.SpeechRecognition || global.webkitSpeechRecognition;
    if (!SR) return Promise.reject(new Error('Speech recognition not supported'));
    return new Promise(function (resolve, reject) {
      var rec = new SR();
      rec.lang = 'en-IN';
      rec.interimResults = false;
      rec.onresult = function (e) {
        var t = e.results[0][0].transcript.trim();
        if (inputEl) inputEl.value = t;
        if (onTranscript) onTranscript(t);
        resolve(t);
      };
      rec.onerror = function (err) { reject(err.error || new Error('Speech recognition failed')); };
      rec.start();
    });
  }

  function renderEntityList(container, entities, onSelect) {
    if (!container) return;
    if (!entities || !entities.length) {
      container.innerHTML = '<div class="tms-empty-state">' + EMPTY + '</div>';
      return;
    }
    container.innerHTML = entities.map(function (ent, idx) {
      var dist = ent.distanceKm != null ? ' · ' + formatKm(ent.distanceKm) : '';
      return '<button type="button" class="tms-voice-entity" data-idx="' + idx + '">' +
        '<span class="tms-voice-entity__type">' + escapeHtml(ent.type) + '</span>' +
        escapeHtml(ent.label || ent.id || 'Entity') + dist + '</button>';
    }).join('');
    container.querySelectorAll('.tms-voice-entity').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var ent = entities[parseInt(btn.dataset.idx, 10)];
        if (ent && onSelect) onSelect(ent);
      });
    });
  }

  function escapeHtml(str) {
    return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  /**
   * Mount Voice Operations UI into container.
   * options: { onResult, onEntitySelect, speakResponses, showExamples }
   */
  function mount(container, options) {
    options = options || {};
    var root = typeof container === 'string' ? document.querySelector(container) : container;
    if (!root) return null;

    root.innerHTML =
      '<div class="tms-voice-ops">' +
        (options.showExamples !== false ? '<p class="tms-voice-examples">' + EXAMPLES.map(function (e) {
          return '<button type="button" class="tms-voice-chip" data-cmd="' + escapeHtml(e) + '">' + escapeHtml(e) + '</button>';
        }).join('') + '</p>' : '') +
        '<div class="tms-voice-input-row">' +
          '<input class="tms-input tms-voice-input" type="text" placeholder="Voice command…" aria-label="Voice command">' +
          '<button type="button" class="tms-btn tms-btn--primary tms-voice-ask">Ask</button>' +
          '<button type="button" class="tms-btn tms-btn--secondary tms-voice-mic" title="Speech to text">Mic</button>' +
        '</div>' +
        '<div class="tms-voice-response" role="status"></div>' +
        '<div class="tms-voice-entities"></div>' +
      '</div>';

    var input = root.querySelector('.tms-voice-input');
    var responseEl = root.querySelector('.tms-voice-response');
    var entitiesEl = root.querySelector('.tms-voice-entities');
    var lastEntities = [];

    function runCommand(text) {
      if (!text) return;
      responseEl.textContent = 'Processing…';
      responseEl.classList.remove('tms-voice-response--empty');
      processCommand(text, options).then(function (result) {
        result = result || { text: EMPTY, empty: true, entities: [] };
        responseEl.textContent = result.text;
        if (result.empty) responseEl.classList.add('tms-voice-response--empty');
        else responseEl.classList.remove('tms-voice-response--empty');
        lastEntities = result.entities || [];
        renderEntityList(entitiesEl, lastEntities, function (ent) {
          if (options.onEntitySelect) options.onEntitySelect(ent, result);
        });
        if (options.speakResponses !== false && result.speak) speak(result.speak);
        if (result.showRoute && result.navigateTo) {
          if (options.onNavigate) options.onNavigate(result.navigateTo, result);
          else if (global.TMSCityMap && TMSCityMap.routeToPoint) {
            TMSCityMap.routeToPoint(result.navigateTo.lat, result.navigateTo.lng).catch(function () {});
          }
        }
        if (options.onResult) options.onResult(result);
      }).catch(function (err) {
        responseEl.textContent = err.message || 'Command failed';
        responseEl.classList.add('tms-voice-response--empty');
      });
    }

    root.querySelector('.tms-voice-ask').addEventListener('click', function () {
      runCommand(input.value.trim());
    });
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') runCommand(input.value.trim());
    });
    root.querySelector('.tms-voice-mic').addEventListener('click', function () {
      startListening(input, function (t) { runCommand(t); }).catch(function (err) {
        responseEl.textContent = 'Mic: ' + (err.message || err);
      });
    });
    root.querySelectorAll('.tms-voice-chip').forEach(function (chip) {
      chip.addEventListener('click', function () {
        input.value = chip.dataset.cmd || '';
        runCommand(input.value);
      });
    });

    return { runCommand: runCommand, root: root };
  }

  global.TMSVoiceOps = {
    processCommand: processCommand,
    matchIntent: matchIntent,
    mount: mount,
    speak: speak,
    startListening: startListening,
    EXAMPLES: EXAMPLES,
    INTENTS: INTENTS,
  };
})(typeof window !== 'undefined' ? window : globalThis);
