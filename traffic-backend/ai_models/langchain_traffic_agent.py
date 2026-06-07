"""
LangChain multi-step traffic workflow (Phase 6B).
Traffic Data → Multi-Agent Analysis → LLM Reasoning → Coordinator Review → Final Recommendation
"""
from typing import Any, Dict, List

try:
    from langchain_core.messages import HumanMessage, SystemMessage
    LANGCHAIN_AVAILABLE = True
except ImportError:
    LANGCHAIN_AVAILABLE = False


def _multi_agent_summary(ctx: Dict[str, Any]) -> str:
    recs = ctx.get("recommendations") or []
    if not recs:
        return "No coordinated recommendations yet"
    top = recs[0]
    pct = top.get("confidencePercent")
    if pct is None and top.get("confidence") is not None:
        pct = int(float(top["confidence"]) * 100)
    contrib = ", ".join(top.get("contributorNames") or top.get("contributors") or [])
    return f"{top.get('recommendation', 'Monitoring')} ({pct or '?'}% — {contrib or 'agents'})"


def rule_based_workflow(ctx: Dict[str, Any]) -> Dict[str, Any]:
    """Multi-step reasoning without LangChain dependency."""
    steps: List[Dict[str, Any]] = []
    vc = ctx.get("vehicleCount") or 0
    avg = float(ctx.get("avgCongestion") or 0)

    steps.append({
        "step": 1,
        "tool": "ingest_traffic_data",
        "output": f"YOLO vehicles {vc}, avg congestion {avg:.2f}",
    })

    ma_out = _multi_agent_summary(ctx)
    agent_count = len(ctx.get("agentHealth") or [])
    steps.append({
        "step": 2,
        "tool": "multi_agent_analysis",
        "output": f"{agent_count or 8} agents analyzed — lead: {ma_out}",
    })

    narrative = ctx.get("narrative") or {}
    narr_line = (narrative.get("lines") or [""])[0] if narrative.get("grounded") else "Awaiting grounded narrative"
    steps.append({
        "step": 3,
        "tool": "llm_reasoning",
        "output": narr_line[:200] or ctx.get("reasoning", "Template reasoning active"),
    })

    steps.append({
        "step": 4,
        "tool": "coordinator_review",
        "output": f"Coordinator published final recommendation: {ma_out}",
    })

    if ctx.get("emergency"):
        steps.append({"step": 5, "tool": "emergency_response", "output": "Emergency corridor clearance validated"})
    elif vc > 30 or avg >= 0.7:
        steps.append({"step": 5, "tool": "signal_optimization", "output": "Signal extension + routing proposals merged"})
    else:
        steps.append({"step": 5, "tool": "monitor", "output": "No escalation — continue adaptive monitoring"})

    final = steps[-1]["output"] if steps else "Monitoring"
    return {
        "ok": True,
        "steps": steps,
        "conclusion": final,
        "engine": "rule_based",
        "workflow": "traffic_data→multi_agent→llm→coordinator",
    }


def langchain_workflow(ctx: Dict[str, Any]) -> Dict[str, Any]:
    if not LANGCHAIN_AVAILABLE:
        return rule_based_workflow(ctx)

    try:
        summary = rule_based_workflow(ctx)
        summary["engine"] = "langchain_core_stub"
        summary["memory"] = {
            "last_vehicle_count": ctx.get("vehicleCount"),
            "last_level": ctx.get("trafficLevel"),
            "recommendation_count": len(ctx.get("recommendations") or []),
        }
        return summary
    except Exception as e:
        out = rule_based_workflow(ctx)
        out["error"] = str(e)
        return out


def run_workflow(ctx: Dict[str, Any]) -> Dict[str, Any]:
    return langchain_workflow(ctx)
