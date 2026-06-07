# Traffic Management System

AI-powered traffic operations platform: CCTV monitoring, YOLO detection, multimodal routing, agentic AI dashboards, and a unified command experience.

**Active branch:** `ui-redesign` (UI/platform redesign; `main` preserved)

## Quick start

```powershell
# Terminal 1 — Node backend (:3000)
cd traffic-backend
npm install
npm start

# Terminal 2 — Flask/YOLO AI (:5000)
cd ..
.\.venv\Scripts\python.exe ai_api.py
```

Open **http://localhost:3000/traffic-digital-twin.html** (primary ops dashboard).

## Platform pages

| Page | Path |
|------|------|
| Traffic Digital Twin | `/traffic-digital-twin.html` |
| AI Command Center | `/ai-command-center.html` |
| Dashboard | `/traffic-dashboard.html` |
| CCTV | `/index.html` |
| AI Dashboard | `/public/ai-dashboard.html` |
| City Map | `/traffic-management.html` |
| Logs | `/logs-dashboard.html` |

---

## UI Redesign Progress

| Phase | Scope | Status | Checkpoint tag |
|-------|--------|--------|----------------|
| 0 | Git setup, `ui-redesign` branch | Complete | `checkpoint-pre-phase-1` |
| 1 | Shared design system (CSS/JS, geo config) | Complete | `checkpoint-phase-1-complete` |
| 2 | AI Command Center (Globe.gl, API-driven) | Complete | `checkpoint-phase-2-complete` |
| 3 | Traffic Digital Twin (layers, timeline, S2) | Complete | `checkpoint-phase-3-complete` |
| 4 | Unified platform (nav, CCTV preserved, observability) | Complete | `checkpoint-phase-4-complete` |
| **5** | **Spatial Intelligence & Voice Operations** | **Complete** | **`checkpoint-phase-5-complete`** |
| **6A** | **Multi-Agent Expansion + GPS routing restore** | **Complete** | **`checkpoint-phase-6A-complete`** |
| 6B | LLM + LangChain enhancement | Pending approval | — |
| 7 | CI/CD + monitoring, logs dashboard | Planned | — |
| 8 | Performance optimization | Planned | — |

### Phase 5 deliverables (complete)

- Shared spatial service: `traffic-public/js/spatial-intelligence.js` (`TMSSpatial`)
- Voice Operations Center: `traffic-public/js/voice-operations.js` (`TMSVoiceOps`)
- Visible-region S2 clustering (no global grid)
- GPS nearby intelligence on Digital Twin + Command Center
- Voice entity selection zooms map / globe
- Report: [`docs/PHASE-5-SPATIAL-VOICE-REPORT.md`](docs/PHASE-5-SPATIAL-VOICE-REPORT.md)

### Phase 6A deliverables (complete)

- Eight specialist agents under `traffic-backend/agents/`
- Coordinator: `traffic-backend/multi_agent_coordinator.js`
- Decision traceability: contributors, reasoning, confidence, timestamp
- Multi-agent dashboard on AI Dashboard
- GPS routing restored: `TMSRouting` + City Map tabs (`/traffic-management.html`)
- Voice navigation: route to nearest camera / congestion / emergency
- Reports: [`docs/PHASE-6A-MULTI-AGENT-REPORT.md`](docs/PHASE-6A-MULTI-AGENT-REPORT.md), [`docs/ROUTING-RESTORE-REPORT.md`](docs/ROUTING-RESTORE-REPORT.md)

### Rollback

```powershell
git checkout ui-redesign
git reset --hard checkpoint-phase-6A-complete  # restore full Phase 6A + routing
git reset --hard checkpoint-phase-5-complete   # undo Phase 6A entirely
git reset --hard checkpoint-phase-4-complete   # back to Phase 4
```

---

## Backend

See [`traffic-backend/README.md`](traffic-backend/README.md) for API reference. Platform state before Phase 6B: [`docs/PLATFORM-STATE-PRE-6B.md`](docs/PLATFORM-STATE-PRE-6B.md)
