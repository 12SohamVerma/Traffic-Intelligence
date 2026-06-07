#!/usr/bin/env python3
"""stdin/stdout JSON bridge for LangChain, LLM reasoning, RL signal."""
import json
import sys

from llm_reasoning import explain_traffic
from langchain_traffic_agent import run_workflow
from rl_signal import optimize_signal


def main():
    raw = sys.stdin.read()
    payload = json.loads(raw) if raw.strip() else {}
    action = payload.get("action", "")
    ctx = payload.get("context") or {}

    if action == "llm_reason":
        out = explain_traffic(ctx)
    elif action == "langchain_workflow":
        out = run_workflow(ctx)
    elif action == "rl_signal":
        jid = ctx.get("junctionId") or ctx.get("junction_id") or "cam1"
        out = optimize_signal(ctx, junction_id=jid)
    else:
        out = {"ok": False, "error": f"unknown action: {action}"}

    print(json.dumps(out))


if __name__ == "__main__":
    main()
