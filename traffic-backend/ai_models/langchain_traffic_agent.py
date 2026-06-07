"""
LangChain multi-step traffic workflow (optional — falls back to rule-based steps).
"""
from typing import Any, Dict, List

try:
    from langchain_core.messages import HumanMessage, SystemMessage
    LANGCHAIN_AVAILABLE = True
except ImportError:
    LANGCHAIN_AVAILABLE = False


def rule_based_workflow(ctx: Dict[str, Any]) -> Dict[str, Any]:
    """Multi-step reasoning without LangChain dependency."""
    steps: List[Dict[str, str]] = []
    vc = ctx.get("vehicleCount") or 0
    avg = float(ctx.get("avgCongestion") or 0)

    steps.append({"step": 1, "tool": "analyze_congestion", "output": f"Density index {avg:.2f}, vehicles {vc}"})

    if ctx.get("emergency"):
        steps.append({"step": 2, "tool": "emergency_response", "output": "Clear signals for emergency corridor"})
        steps.append({"step": 3, "tool": "signal_optimization", "output": "Preempt conflicting phases 30s"})
    elif vc > 30 or avg >= 0.7:
        steps.append({"step": 2, "tool": "signal_optimization", "output": "Increase green duration +20s"})
        steps.append({"step": 3, "tool": "routing", "output": "Activate alternate route suggestions"})
    else:
        steps.append({"step": 2, "tool": "monitor", "output": "Maintain adaptive timing — no escalation"})

    final = steps[-1]["output"] if steps else "Monitoring"
    return {"ok": True, "steps": steps, "conclusion": final, "engine": "rule_based"}


def langchain_workflow(ctx: Dict[str, Any]) -> Dict[str, Any]:
    if not LANGCHAIN_AVAILABLE:
        return rule_based_workflow(ctx)

    # Lightweight chain: system prompt + context (no external LLM required for demo)
    try:
        summary = rule_based_workflow(ctx)
        summary["engine"] = "langchain_core_stub"
        summary["memory"] = {"last_vehicle_count": ctx.get("vehicleCount"), "last_level": ctx.get("trafficLevel")}
        return summary
    except Exception as e:
        out = rule_based_workflow(ctx)
        out["error"] = str(e)
        return out


def run_workflow(ctx: Dict[str, Any]) -> Dict[str, Any]:
    return langchain_workflow(ctx)
