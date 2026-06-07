# Autonomous Multi-Agent AI Traffic Framework

Extensions added on top of existing YOLO + Agentic AI (no breaking changes).

## Architecture

```
RTSP / CCTV + YOLO (Flask ai_api.py)
        ↓
Agentic AI (traffic_agent.js)
        ↓
Multi-Agent Coordinator (multi_agent_coordinator.js)
        ↓
LLM Reasoning (traffic_llm.js + llm_reasoning.py)
        ↓
LangChain workflow (langchain_traffic_agent.py)
        ↓
RL Signal prototype (rl_signal.py)
        ↓
Dashboard (/api/ai/combined → ai-dashboard.html)
```

## New modules

| File | Purpose |
|------|---------|
| `traffic_llm.js` | OpenAI / Ollama / Gemini / template reasoning |
| `multi_agent_coordinator.js` | Traffic, Emergency, Prediction, Routing, CCTV agents |
| `advanced_ai_bridge.js` | Node ↔ Python advanced bridge |
| `ai_models/llm_reasoning.py` | Python LLM fallback |
| `ai_models/langchain_traffic_agent.py` | Multi-step LangChain (optional) |
| `ai_models/rl_signal.py` | Q-Learning signal timing (experimental) |
| `ai_models/rtsp_stream.py` | RTSP capture + MJPEG + YOLO |
| `ai_models/run_advanced_bridge.py` | stdin/stdout bridge |

## API (preserved + new)

| Endpoint | Description |
|----------|-------------|
| `GET /api/ai/combined` | **Extended** with `llm`, `multiAgent`, `rlSignal`, `predictiveWarnings` |
| `GET /api/ai/decisions` | Unchanged |
| `GET /api/ai/reasoning` | LLM + LangChain output |
| `GET /api/ai/multi-agent` | Coordinated agent messages |
| `GET /api/ai/rl-signal` | RL green duration recommendation |
| `POST /api/ai/voice` | Voice operator `{ text }` → `{ response, speak }` |
| Flask `GET /rtsp/mjpeg/:id?url=rtsp://...` | Live MJPEG + YOLO |
| Flask `GET /rtsp/snapshot/:id?url=rtsp://...` | Single annotated frame |

## Configuration

### LLM (Node — `traffic_llm.js`)

```bash
set LLM_PROVIDER=template   # template | openai | ollama | gemini
set OPENAI_API_KEY=sk-...
set OLLAMA_URL=http://127.0.0.1:11434
set OLLAMA_MODEL=llama3.2
set GEMINI_API_KEY=...
```

### RTSP cameras (`server.js`)

```js
const CAMERA_RTSP_URLS = {
  cam1: 'rtsp://user:pass@192.168.1.50:554/stream1',
};
```

### Run stack

```powershell
cd traffic-backend
pip install -r ai_models/requirements.txt
python ai_api.py
# separate terminal:
node server.js
```

Open: `http://localhost:3000/ai-dashboard.html`

## Dashboard panels (minimal add-ons)

- AI Reasoning
- Live Agent Decisions (+ multi-agent coordination)
- Predictive Traffic Warnings
- Voice Assistant (Web Speech API)
- RL Signal (experimental)
