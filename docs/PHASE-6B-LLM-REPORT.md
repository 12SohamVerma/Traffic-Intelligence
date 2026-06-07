# Phase 6B — LLM Reasoning & LangChain Integration

**Branch:** `ui-redesign`  
**Start checkpoint:** `checkpoint-phase-6A-complete` (`73f45a6`)  
**Complete checkpoint:** `checkpoint-phase-6B-complete`

---

## Summary

Phase 6B adds LLM-powered reasoning and explainability while preserving the Multi-Agent Coordinator as the **sole decision authority**. The new `llm_agent` produces proposals and narratives only; final recommendations continue to flow exclusively through `multi_agent_coordinator.js`.

All existing API fields are preserved. New fields are additive under `llm`, `multiAgent`, and `langchain`.

---

## Architecture

```mermaid
flowchart TB
  subgraph Inputs["Grounded Data Sources"]
    COMBINED["/api/ai/combined"]
    MULTI["/api/ai/multi-agent"]
    GPS["GPS / routing APIs"]
    CCTV["CCTV + YOLO cache"]
  end

  subgraph Ops["Operational Agents (proposals)"]
    A1["Traffic Control"]
    A2["Emergency Response"]
    A3["Routing"]
    A4["Congestion Prediction"]
    A5["CCTV Monitoring"]
    A6["Infrastructure Health"]
    A7["Incident Detection"]
    A8["Policy & Compliance"]
  end

  subgraph LLM["LLM Reasoning Layer (proposals only)"]
    NA["traffic_narrative.js"]
    LA["llm_agent.js"]
    TL["traffic_llm.js"]
    PY["llm_reasoning.py"]
    LC["langchain_traffic_agent.py"]
  end

  subgraph Coord["multi_agent_coordinator.js — FINAL AUTHORITY"]
    COLLECT["Collect operational proposals"]
    LLM_RUN["Run llm_agent after ops"]
    SPLIT["Separate LLM vs operational"]
    POLICY["Policy vetoes"]
    MERGE["Merge + conflict resolution"]
    REVIEW["Review LLM explanations"]
    FINAL["Final recommendations[]"]
  end

  subgraph Output["API + UI (no direct LLM path)"]
    API["Extended /api/ai/combined"]
    VOICE["Voice explanation mode"]
    UI["Dashboard / Twin / Command Center"]
  end

  Inputs --> Ops
  Inputs --> LLM
  Ops --> COLLECT
  COLLECT --> LLM_RUN
  LLM --> LLM_RUN
  LLM_RUN --> SPLIT
  SPLIT --> POLICY
  POLICY --> MERGE
  MERGE --> REVIEW
  REVIEW --> FINAL
  FINAL --> API
  API --> UI
  API --> VOICE
```

**Workflow:** Traffic Data → Multi-Agent Analysis → LLM Reasoning → Coordinator Review → Final Recommendation

---

## Changed Files

| File | Change |
|------|--------|
| `traffic-backend/agents/llm_agent.js` | **New** — LLM agent (narrative + explanation proposals only) |
| `traffic-backend/traffic_narrative.js` | **New** — grounded traffic summary generator |
| `traffic-backend/multi_agent_coordinator.js` | LLM agent integration, explanation review, proposal separation |
| `traffic-backend/server.js` | Extended context, `llm`/`multiAgent`/`langchain` response fields |
| `traffic-backend/traffic_llm.js` | Multi-agent grounding in prompts; voice “why” explanations |
| `traffic-backend/ai_models/langchain_traffic_agent.py` | 5-step workflow with multi-agent + coordinator steps |
| `traffic-backend/ai_models/llm_reasoning.py` | Coordinator-aware template/Ollama reasoning |
| `traffic-public/js/multi-agent-dashboard.js` | Traffic Summary + LLM Explanations UI |
| `traffic-public/js/voice-operations.js` | Voice explanation intents (signal/route/congestion) |
| `traffic-public/js/digital-twin.js` | Narrative section in AI panel |
| `traffic-public/css/pages.css` | Narrative/explanation styles |
| `traffic-public/ai-dashboard.html` | (via multi-agent mount) narrative section |
| `traffic-digital-twin.html` | Traffic Summary panel |
| `ai-command-center.html` | Traffic Summary panel |
| `docs/PHASE-6B-LLM-REPORT.md` | This report |
| `README.md` | Phase 6B status + rollback |

---

## API Extensions (additive only)

### `GET /api/ai/combined` — `llm`

```json
{
  "reasoning": "...",
  "provider": "template",
  "bullets": [],
  "narrative": { "summary": "...", "lines": ["..."], "grounded": true },
  "explanations": [{ "explanation": "...", "reasoning": "...", "confidence": 0.65, "coordinatorConfidence": 87 }],
  "grounded": true
}
```

### `GET /api/ai/combined` — `multiAgent` (extended)

```json
{
  "explanations": [],
  "narrative": { "summary": "...", "lines": [], "grounded": true },
  "llmReasoning": { "reasoning": "...", "provider": "template", "grounded": true }
}
```

### `GET /api/ai/combined` — `langchain`

```json
{
  "workflow": "traffic_data→multi_agent→llm→coordinator"
}
```

---

## Grounding Rule

LLM outputs are built exclusively from:

- `/api/ai/combined` frame data
- `/api/ai/multi-agent` coordinator output
- GPS, routing, CCTV, YOLO caches passed into `buildLlmContext()`

The LLM agent cannot publish final recommendations. Operational `recommendations[]` exclude `llm_explanation` and `llm_explain_decision` actions.

---

## Fallback

When OpenAI, Gemini, or Ollama are unavailable, the platform uses:

- `traffic_llm.templateReasoning()` (Node)
- `llm_reasoning.template_reason()` (Python)
- `langchain_traffic_agent.rule_based_workflow()` (Python)

All dashboards, routing, CCTV, and multi-agent coordination continue without external LLM services.

---

## Voice Explanation Mode

Supported questions (client + `/api/ai/voice`):

| Question | Example response |
|----------|------------------|
| Why was signal time increased? | Traffic Control Agent detected heavy traffic flow. Congestion Prediction Agent forecasted increasing density. Coordinator confidence: 87%. |
| Why is this route recommended? | Routing Agent recommended alternate corridor based on congestion data. Coordinator confidence: 82%. |
| Why is congestion predicted here? | Congestion Prediction Agent forecasted increasing density. Highest monitored load: North Junction at 75%. |

---

## Example LLM Reasoning Output

**Traffic Summary (narrative):**

```
Congestion is increasing near North Junction (75% load).

No active emergency corridors detected.

No critical infrastructure failures detected.

Network vehicle estimate: 42 (YOLO aggregate).
```

**Coordinator-reviewed explanation:**

```json
{
  "explanation": "Congestion is increasing near North Junction (75% load).",
  "reasoning": "Grounded traffic narrative from live API data",
  "agentName": "LLM Reasoning Agent",
  "coordinatorConfidence": 87,
  "grounded": true
}
```

---

## Verification Report

| Check | Expected |
|-------|----------|
| `GET /api/ai/combined` | `llm.narrative`, `llm.explanations` present |
| `GET /api/ai/multi-agent` | `narrative`, `explanations`, `llmReasoning` present |
| `recommendations[]` | No `llm_explanation` actions in final list |
| `llm_agent` in `agentHealth` | Status ok/warning |
| Voice “why” queries | Grounded contributor + confidence response |
| Routing `/api/route/driving` | Unchanged |
| Socket.IO `combined_frame` | Extended fields only |
| Template fallback | Works with no API keys |

### Commands

```powershell
cd traffic-backend
node server.js

Invoke-RestMethod http://localhost:3000/api/ai/combined | Select-Object -ExpandProperty llm
Invoke-RestMethod http://localhost:3000/api/ai/multi-agent | Select-Object narrative, explanations
Invoke-RestMethod -Method POST -Uri http://localhost:3000/api/ai/voice -ContentType "application/json" -Body '{"text":"Why was signal time increased?"}'
```

---

## Performance Impact

| Area | Impact |
|------|--------|
| `coordinateAgents()` | +1 agent run (~2–5 ms template path) |
| `getCombinedFrame()` | Calls coordinator twice per frame (unchanged from 6A) |
| `refreshAdvancedAi()` (12s) | Unchanged interval; richer context payload |
| Frontend poll (5s) | +narrative DOM render only |
| External LLM | Optional; 0 ms when using template fallback |

No new blocking calls on routing, CCTV, or YOLO paths.

---

## Rollback

```powershell
git checkout ui-redesign
git reset --hard checkpoint-phase-6B-complete   # stay on 6B
git reset --hard checkpoint-phase-6A-complete     # undo Phase 6B
```

---

## Stop Rule

Phase 6B complete. **Do not begin Phase 7** without explicit approval.
