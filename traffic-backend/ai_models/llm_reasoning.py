"""
LLM traffic reasoning — template + optional OpenAI / Ollama via env.
Phase 6B: grounded in multi-agent coordinator output.
"""
import json
import os
import urllib.request
from typing import Any, Dict, List


def _traffic_context_summary(ctx: Dict[str, Any]) -> str:
    lines = [
        f"Traffic level: {ctx.get('trafficLevel', 'UNKNOWN')}",
        f"Vehicles: {ctx.get('vehicleCount', 'unknown')}",
        f"Avg congestion: {ctx.get('avgCongestion', 'unknown')}",
        f"Emergency: {ctx.get('emergency', False)}",
    ]
    for seg in (ctx.get("congestion") or [])[:4]:
        lines.append(
            f"- {seg.get('name', seg.get('id'))}: {int((seg.get('level') or 0) * 100)}%"
        )
    recs = ctx.get("recommendations") or []
    if recs:
        top = recs[0]
        lines.append(f"Coordinator lead: {top.get('recommendation', '')}")
        contrib = top.get("contributorNames") or top.get("contributors") or []
        if contrib:
            lines.append(f"Contributors: {', '.join(str(c) for c in contrib)}")
    narrative = ctx.get("narrative") or {}
    for line in (narrative.get("lines") or [])[:3]:
        lines.append(f"Narrative: {line}")
    return "\n".join(lines)


def template_reason(ctx: Dict[str, Any]) -> str:
    congestion = ctx.get("congestion") or []
    high = sorted(congestion, key=lambda s: s.get("level", 0), reverse=True)
    junction = (high[0].get("name") if high else None) or "the monitored junction"
    recs = ctx.get("recommendations") or []
    lead = recs[0].get("recommendation") if recs else None
    if ctx.get("emergency"):
        base = (
            f"Emergency vehicle detected near {junction}. Recommended action: activate emergency "
            "signal clearance and prioritize the emergency corridor."
        )
        return f"{base} Coordinator: {lead}." if lead else base
    if ctx.get("trafficLevel") == "HIGH":
        base = (
            f"Severe congestion detected near {junction} due to high vehicle density. "
            "Recommended action: extend green signal duration and redirect heavy vehicles "
            "through alternate corridors."
        )
        return f"{base} Coordinator: {lead}." if lead else base
    if lead:
        return f"Traffic flow monitored across network segments. Coordinator recommendation: {lead}."
    return (
        "Traffic flow is within normal parameters. Continue autonomous monitoring; "
        "no immediate intervention required."
    )


def ollama_reason(ctx: Dict[str, Any]) -> str:
    url = os.environ.get("OLLAMA_URL", "http://127.0.0.1:11434") + "/api/generate"
    model = os.environ.get("OLLAMA_MODEL", "llama3.2")
    prompt = (
        "You are a traffic operator. Explain the situation using ONLY the data below. "
        "Do not invent counts, routes, or events. One short paragraph.\n"
        + _traffic_context_summary(ctx)
    )
    body = json.dumps({"model": model, "prompt": prompt, "stream": False}).encode()
    req = urllib.request.Request(url, data=body, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=45) as resp:
        data = json.loads(resp.read().decode())
    return (data.get("response") or "").strip()


def explain_traffic(ctx: Dict[str, Any]) -> Dict[str, Any]:
    provider = os.environ.get("LLM_PROVIDER", "template").lower()
    reasoning = ""
    try:
        if provider == "ollama":
            reasoning = ollama_reason(ctx)
    except Exception:
        reasoning = ""
    if not reasoning:
        reasoning = template_reason(ctx)
        provider = "template" if provider != "ollama" else "template_fallback"
    return {
        "ok": True,
        "reasoning": reasoning,
        "provider": provider,
        "bullets": [s.strip() for s in reasoning.split(". ") if len(s.strip()) > 15][:4],
        "grounded": True,
    }
