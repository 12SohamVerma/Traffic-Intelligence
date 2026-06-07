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
| AI Operations Center | `/ai-operations-center.html` |
| AI View (alias) | `/ai-view.html` → AI Operations Center |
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
| **6B** | **LLM Reasoning & LangChain Integration** | **Complete** | **`checkpoint-phase-6B-complete`** |
| **7** | **Nav restore + CI/CD + Observability** | **Complete** | **`checkpoint-phase-7-complete`** |
| 8 | Performance optimization | Planned | — |

### Phase 5 deliverables (complete)

- Shared spatial service: `traffic-public/js/spatial-intelligence.js` (`TMSSpatial`)
- Voice Operations Center: `traffic-public/js/voice-operations.js` (`TMSVoiceOps`)
- Visible-region S2 clustering (no global grid)
- GPS nearby intelligence on Digital Twin + Command Center
- Voice entity selection zooms map / globe
- Report: [`docs/PHASE-5-SPATIAL-VOICE-REPORT.md`](docs/PHASE-5-SPATIAL-VOICE-REPORT.md)

### Phase 7 deliverables (complete)

- Navigation restored: City Map, Public Control, AI Operations Center (8 nav items)
- City Map: quick actions, layer controls, voice navigation, location search
- AI Operations Center: multi-agent, LLM, LangChain, timeline, confidence scores
- Monitoring: `traffic-backend/monitoring.js`, `/api/monitoring/*`
- Logs dashboard: service health, agent monitoring, error tracking
- CI/CD: `.github/workflows/ci.yml` (Node + Python + frontend validation)
- Reports: [`docs/NAV-RESTORE-REPORT.md`](docs/NAV-RESTORE-REPORT.md), [`docs/PHASE-7-CI-CD-REPORT.md`](docs/PHASE-7-CI-CD-REPORT.md)

### Phase 6B deliverables (complete)

- LLM Reasoning Agent: `traffic-backend/agents/llm_agent.js` (proposals only — never final authority)
- Grounded narrative: `traffic-backend/traffic_narrative.js`
- Coordinator integration: LLM outputs reviewed in `multi_agent_coordinator.js`
- LangChain workflow: Traffic Data → Multi-Agent → LLM → Coordinator → Final
- Voice explanation mode: “Why signal / route / congestion?”
- Extended APIs: `llm.narrative`, `llm.explanations`, `multiAgent.narrative` (additive)
- Report: [`docs/PHASE-6B-LLM-REPORT.md`](docs/PHASE-6B-LLM-REPORT.md)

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
git reset --hard checkpoint-phase-7-complete  # restore Phase 7
git reset --hard checkpoint-phase-6B-complete  # undo Phase 7
git reset --hard checkpoint-phase-6A-complete  # undo Phase 6B
git reset --hard checkpoint-phase-5-complete   # undo Phase 6A entirely
git reset --hard checkpoint-phase-4-complete   # back to Phase 4
```

---

## Backend

See [`traffic-backend/README.md`](traffic-backend/README.md) for API reference. Platform state before Phase 6B: [`docs/PLATFORM-STATE-PRE-6B.md`](docs/PLATFORM-STATE-PRE-6B.md)
