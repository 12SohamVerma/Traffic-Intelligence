# Platform State — Pre Phase 6B Review

**Branch:** `ui-redesign`  
**Checkpoint:** `checkpoint-phase-6A-complete`  
**Phase 6B:** Pending approval (LLM + LangChain enhancement)

---

## 1. Current architecture

```mermaid
flowchart TB
  subgraph Clients["Frontend (traffic-public + root HTML)"]
    TWIN["Traffic Digital Twin"]
    CC["AI Command Center"]
    CITY["City Map"]
    CCTV["CCTV / index.html"]
    AIDASH["AI Dashboard"]
    VOICE["TMSVoiceOps"]
    SPATIAL["TMSSpatial"]
    ROUTE["TMSRouting"]
    MAUI["TMSMultiAgent UI"]
  end

  subgraph Node["Node Backend :3000"]
    API["REST + Socket.IO"]
    COORD["multi_agent_coordinator.js"]
    AGENTS["8 Specialist Agents"]
    OSRM["/api/route/* proxy"]
  end

  subgraph Flask["Flask/YOLO :5000"]
    YOLO["detect / detect-json"]
  end

  subgraph External["External"]
    OSRM_PUB["OSRM public router"]
  end

  Clients --> API
  VOICE --> SPATIAL
  VOICE --> ROUTE
  TWIN --> SPATIAL
  TWIN --> ROUTE
  CITY --> ROUTE
  CC --> SPATIAL
  AIDASH --> MAUI
  API --> COORD
  COORD --> AGENTS
  API --> OSRM
  OSRM --> OSRM_PUB
  API --> Flask
  Flask --> YOLO
```

**Decision flow:** Agents propose → Coordinator resolves → `recommendations[]` published. No agent publishes final actions directly.

**Spatial flow:** GPS + APIs → `TMSSpatial` → nearest queries, visible-region S2.

**Routing flow:** GPS → `TMSRouting` → `/api/route/driving` → OSRM → Leaflet polyline.

---

## 2. All checkpoints

| Tag | Milestone |
|-----|-----------|
| `checkpoint-pre-phase-1` | Baseline before UI redesign |
| `checkpoint-phase-1-start` | Phase 1 start |
| `checkpoint-phase-1-complete` | Shared design system |
| `checkpoint-phase-2-start` | Phase 2 start |
| `checkpoint-phase-2-complete` | AI Command Center |
| `checkpoint-phase-3-start` | Phase 3 start |
| `checkpoint-phase-3-complete` | Traffic Digital Twin |
| `checkpoint-phase-4-start` | Phase 4 start |
| `checkpoint-phase-4-complete` | Unified platform |
| `checkpoint-phase-5-start` | Phase 5 start |
| `checkpoint-phase-5-complete` | Spatial + Voice Operations |
| `checkpoint-phase-6A-complete` | Multi-Agent + GPS routing restore |

---

## 3. API inventory (Node :3000)

### Auth
| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/login` | Login |
| POST | `/api/logout` | Logout |
| GET | `/api/me` | Session user |

### Cameras & location
| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/cameras` | Camera list (id, name, lat, lng) |
| GET | `/api/camera/:id/frame` | CCTV frame placeholder |
| GET | `/api/cameras/rtsp` | RTSP config hint |
| POST | `/api/location` | Submit GPS |
| GET | `/api/location` | Get latest GPS |

### AI / Agentic
| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/ai/combined` | Full ops frame (lanes, congestion, agent, multiAgent, llm, rl) |
| GET | `/api/ai/decisions` | Standalone agentic decisions |
| POST | `/api/ai/decisions` | Run decisions with body override |
| GET | `/api/ai/reasoning` | LLM reasoning cache |
| GET | `/api/ai/multi-agent` | Coordinated multi-agent frame |
| GET | `/api/ai/rl-signal` | RL signal optimization |
| POST | `/api/ai/voice` | Voice command handler |
| GET | `/api/ai/lanes` | Lane status |
| GET | `/api/ai/priority` | Priority vehicles |
| GET | `/api/ai/congestion` | Congestion segments |

### Routing
| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/route/:profile` | Single leg OSRM (`from`, `to` as lng,lat) |
| POST | `/api/route/multi` | Multi-stop route |
| POST | `/api/route/optimize` | Waypoint order optimization |

### YOLO / Detection (proxied to Flask)
| Method | Path | Description |
|--------|------|-------------|
| GET/POST | `/detect-image` | Annotated JPEG |
| POST | `/detect-json` | JSON detections |
| POST | `/detect` | Legacy detect |

### System
| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/health` | Health check |
| GET | `/api/data-freshness` | Data freshness metadata |
| GET | `/api/road-closures` | Road closures |

### Socket.IO events
| Event | Direction | Description |
|-------|-----------|-------------|
| `location` | client → server | GPS emit |
| `cameras` | server → client | Camera updates |
| `combined_frame` | server → client | AI combined frame |
| `animal_alert` | server → client | Animal crossing alert |

---

## 4. Multi-Agent API response example

`GET /api/ai/multi-agent` (truncated):

```json
{
  "ok": true,
  "coordinationStatus": "active_with_warnings",
  "activeAgentCount": 8,
  "conflictsResolved": 0,
  "agents": {
    "traffic": 1,
    "emergency": 4,
    "routing": 2,
    "cctv": 6,
    "traffic_control": 1,
    "emergency_response": 4,
    "congestion_prediction": 2,
    "cctv_monitoring": 6,
    "infrastructure_health": 1,
    "incident_detection": 2,
    "policy_compliance": 0
  },
  "recommendations": [
    {
      "recommendation": "Prioritize ambulance route near North - Junction A",
      "action": "emergency_corridor",
      "contributors": ["emergency_response"],
      "contributorNames": ["Emergency Response Agent"],
      "reasoning": "Emergency corridor - hold conflicting phases, clear path",
      "confidence": 0.9,
      "confidencePercent": 90,
      "priority": "critical",
      "timestamp": "2026-06-07T10:00:00.000Z",
      "sourceChain": [
        {
          "agentId": "emergency_response",
          "agentName": "Emergency Response Agent",
          "action": "emergency_corridor",
          "confidence": 0.9
        }
      ]
    }
  ],
  "agentHealth": [
    {
      "agentId": "traffic_control",
      "agentName": "Traffic Control Agent",
      "status": "ok",
      "lastExecutionTime": "2026-06-07T10:00:00.000Z",
      "proposalCount": 1,
      "warnings": [],
      "errors": []
    }
  ],
  "traceability": [ "..." ],
  "panel": [ "Prioritize ambulance route near North - Junction A (90%)" ],
  "coordination": [ "..." ]
}
```

---

## 5. Risk assessment — Phase 6B LLM integration

| Risk | Severity | Mitigation |
|------|----------|------------|
| **LLM bypasses coordinator** — model generates direct actions | High | Route all LLM output through `multi_agent_coordinator.js` as proposals only; never expose raw LLM text as final recommendations |
| **Fabricated reasoning** — LLM invents traffic facts | High | Ground prompts strictly in `/api/ai/combined` frame; enforce `TMSData` empty-state policy on UI; reject outputs without API citations |
| **Latency** — LLM calls slow dashboards | Medium | Keep async cache pattern (`llmCache`); do not block `/api/ai/combined`; show stale indicator |
| **Flask/Python dependency** — LangChain bridge unavailable | Medium | Existing `nodejs_fallback` in `refreshAdvancedAi()`; degrade gracefully |
| **API breakage** — new required fields on combined | High | Phase 6B must extend only; preserve `agent`, `decisions`, `panel`, `multiAgent` shapes |
| **Cost / rate limits** — external LLM API | Medium | Template fallback already in `traffic_llm.js`; gate behind env flag |
| **Conflict with multi-agent** — duplicate recommendations | Medium | LLM agent becomes 9th proposal source; coordinator merges/vetoes via policy agent |
| **Voice hallucination** — spoken false routes | High | Voice already uses `TMSVoiceOps` + APIs; LLM fallback only for unmatched intents |
| **Security** — prompt injection via voice POST | Medium | Sanitize `req.body.text`; never execute LLM tool calls without policy agent review |

**Recommendation before 6B:** Keep coordinator as single publisher; add optional `llm_agent` module that emits **proposals** with `confidence` and `reasoning` derived from grounded context only.

---

## Rollback to this state

```powershell
git checkout ui-redesign
git reset --hard checkpoint-phase-6A-complete
```
