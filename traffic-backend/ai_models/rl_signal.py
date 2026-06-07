"""
Reinforcement Learning signal control prototype (Q-Learning).
Experimental module — learns green duration from congestion / queue / occupancy.
"""
import json
import os
import random
from typing import Any, Dict, List, Tuple

# State buckets: (congestion_level, vehicle_bucket, occupancy_bucket)
ACTIONS = [15, 20, 25, 30, 35, 40, 45, 50]  # green seconds
STATE_PATH = os.path.join(os.path.dirname(__file__), "rl_qtable.json")

_qtable: Dict[str, Dict[str, float]] = {}
_epsilon = 0.15
_alpha = 0.2
_gamma = 0.85


def _load():
    global _qtable
    if os.path.isfile(STATE_PATH):
        try:
            with open(STATE_PATH, "r", encoding="utf-8") as f:
                _qtable = json.load(f)
        except Exception:
            _qtable = {}


def _save():
    try:
        with open(STATE_PATH, "w", encoding="utf-8") as f:
            json.dump(_qtable, f)
    except Exception:
        pass


def _state_key(ctx: Dict[str, Any]) -> str:
    avg = float(ctx.get("avgCongestion") or 0)
    vc = int(ctx.get("vehicleCount") or 0)
    occ = float(ctx.get("maxOccupancy") or avg)
    c = "H" if avg >= 0.75 else "M" if avg >= 0.45 else "L"
    v = "H" if vc > 30 else "M" if vc > 15 else "L"
    o = "H" if occ >= 0.7 else "M" if occ >= 0.45 else "L"
    return f"{c}_{v}_{o}"


def _reward(ctx: Dict[str, Any], green_sec: int) -> float:
    avg = float(ctx.get("avgCongestion") or 0)
    vc = int(ctx.get("vehicleCount") or 0)
    # Higher congestion needs longer green; penalize mismatch
    target = 20 + int(avg * 25) + min(vc, 40) * 0.3
    diff = abs(green_sec - target)
    return max(0.0, 10.0 - diff * 0.25)


def choose_action(state: str, train: bool = True) -> int:
    _load()
    if state not in _qtable:
        _qtable[state] = {str(a): 0.0 for a in ACTIONS}

    if train and random.random() < _epsilon:
        action = random.choice(ACTIONS)
    else:
        qs = _qtable[state]
        action = int(max(qs.keys(), key=lambda k: qs[k]))
    return action


def update_q(state: str, action: int, reward: float, next_state: str):
    _load()
    for s in (state, next_state):
        if s not in _qtable:
            _qtable[s] = {str(a): 0.0 for a in ACTIONS}
    a = str(action)
    old = _qtable[state][a]
    next_max = max(_qtable[next_state].values()) if _qtable[next_state] else 0.0
    _qtable[state][a] = old + _alpha * (reward + _gamma * next_max - old)
    _save()


def optimize_signal(ctx: Dict[str, Any], junction_id: str = "cam1") -> Dict[str, Any]:
    _load()
    state = _state_key(ctx)
    green = choose_action(state, train=True)
    reward = _reward(ctx, green)
    update_q(state, green, reward, state)

    return {
        "ok": True,
        "junction_id": junction_id,
        "green_seconds": green,
        "state": state,
        "reward": round(reward, 3),
        "confidence": min(0.95, 0.5 + reward / 20),
        "algorithm": "Q-Learning",
        "experimental": True,
        "message": f"RL recommends {green}s green at {junction_id}",
    }


_load()
