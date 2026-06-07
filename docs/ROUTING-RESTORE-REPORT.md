# GPS Routing Restore — Root Cause & Verification

**Date:** 2026-06-07  
**Branch:** `ui-redesign`  
**Baseline:** `checkpoint-phase-6A-complete`

---

## Root cause

During **Phase 4** (`9f8771e phase-4: unified dashboard, AI dashboard, city map`), `traffic-management.html` was replaced with a minimal layout:

| Removed / degraded | Impact |
|--------------------|--------|
| Tabbed sidebar (Map, Accidents, Shortest path, Emergency, Congestion) | Navigation tools hidden |
| Prominent **Use my location (GPS)** panel | GPS entry point gone |
| Map type controls (Map / Satellite / Hybrid) | Satellite/hybrid view lost |
| Map legend (You, Shortest path, Emergency, Incident) | User orientation lost |
| City-wide stats bar | Operational context reduced |
| Green styled user marker | Current location hard to see |
| **JavaScript syntax error** in `btnGetRoute` handler (extra `});`) | **Route button silently broken** |

The Phase 4 page retained basic routing HTML in a collapsed sidebar, but the broken JS and missing tab UX made routing **effectively inaccessible** — matching what you saw in the screenshot (old UI) vs the redesigned page.

**Not a backend regression:** `/api/route/:profile` and OSRM integration in `server.js` were unchanged.

---

## Restoration approach

1. **`routing-service.js`** — shared `TMSRouting` (GPS, OSRM via API, route drawing)
2. **`city-map.js`** — restored City Map UI with **live API overlays** (no fabricated accidents/routes)
3. **`traffic-management.html`** — full tabbed layout + legend + map types
4. **Digital Twin** — `routeToEntity()` + voice `onNavigate`
5. **Voice Operations** — navigate to nearest camera / congestion / emergency
6. **Command Center** — voice navigation focuses globe + status text (no Leaflet on globe)

---

## Changed files

| File | Change |
|------|--------|
| `traffic-public/js/routing-service.js` | **New** shared routing module |
| `traffic-public/js/city-map.js` | **New** City Map controller |
| `traffic-management.html` | Restored routing UI + fixed JS |
| `traffic-public/js/voice-operations.js` | Navigation voice commands |
| `traffic-public/js/digital-twin.js` | `routeToEntity`, nav route layer |
| `traffic-digital-twin.html` | Routing script + voice hook |
| `ai-command-center.html` | Voice navigation hook |
| `docs/ROUTING-RESTORE-REPORT.md` | This report |

---

## Verification

```powershell
# Page structure
Invoke-WebRequest http://localhost:3000/traffic-management.html -UseBasicParsing |
  Select-Object -Expand Content | Select-String "btnMyLocation|Shortest path|Hybrid"

# Routing API
Invoke-RestMethod "http://localhost:3000/api/route/driving?from=77.2,28.61&to=77.22,28.63"

# Combined / multi-agent still OK
Invoke-RestMethod http://localhost:3000/api/ai/combined
Invoke-RestMethod http://localhost:3000/api/ai/multi-agent
```

### Manual checks

- [ ] Open `/traffic-management.html` → tabs visible
- [ ] **Use my location (GPS)** → green marker + fills From field
- [ ] Click map → fills To field
- [ ] **Get shortest path** → green polyline + distance/time
- [ ] Map / Satellite / Hybrid toggles work
- [ ] Digital Twin voice: **Navigate to nearest camera** → route line on map
- [ ] YOLO, CCTV, `/detect-image`, multi-agent APIs unchanged

---

## Rollback

```powershell
git checkout ui-redesign -- traffic-management.html
git checkout checkpoint-phase-6A-complete -- traffic-public/js/routing-service.js traffic-public/js/city-map.js
# Remove new files if committed separately
```

Or full restore to Phase 6A baseline:

```powershell
git reset --hard checkpoint-phase-6A-complete
```

---

## Screenshots

After refresh, `/traffic-management.html` should match the restored layout:

- Left tabs: Map | Accidents | Shortest path | Emergency | Congestion
- **📍 Use my location (GPS)** on Map tab
- Map legend bottom-left
- Map/Satellite/Hybrid top-right
- Green route line after **Get shortest path**

*(Capture locally after hard-refresh — browser cache may show old Phase 4 HTML until refreshed.)*
