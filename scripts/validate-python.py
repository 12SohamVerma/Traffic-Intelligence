#!/usr/bin/env python3
"""Compile-check Python modules for CI."""
import pathlib
import py_compile
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
TARGETS = [
    ROOT / "traffic-backend" / "ai_api.py",
    ROOT / "traffic-backend" / "ai_models" / "langchain_traffic_agent.py",
    ROOT / "traffic-backend" / "ai_models" / "llm_reasoning.py",
    ROOT / "traffic-backend" / "ai_models" / "run_advanced_bridge.py",
]

errors = 0
for path in TARGETS:
    if not path.exists():
        print(f"SKIP missing: {path}")
        continue
    try:
        py_compile.compile(str(path), doraise=True)
        print(f"OK {path.relative_to(ROOT)}")
    except py_compile.PyCompileError as exc:
        print(f"FAIL {path}: {exc}")
        errors += 1

sys.exit(1 if errors else 0)
