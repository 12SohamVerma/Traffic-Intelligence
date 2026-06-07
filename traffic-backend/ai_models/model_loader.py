"""
Standalone YOLO model loader for multi-model inference.

This module keeps each model independent:
- CCTV
- Lane
- Satellite

No fusion logic is applied.
"""
from __future__ import annotations

import os
from pathlib import Path
from typing import Any, Dict, List, Optional

try:
    import torch
except Exception:  # pragma: no cover - safe fallback when torch is unavailable
    torch = None

try:
    from ultralytics import YOLO
except Exception:  # pragma: no cover - safe fallback when ultralytics is unavailable
    YOLO = None


# Global model cache (loaded once)
_MODELS: Dict[str, Any] = {
    "cctv": None,
    "lane": None,
    "satellite": None,
}
_MODEL_LOAD_ERRORS: Dict[str, str] = {}
_LOADED: bool = False


def _get_device() -> str:
    if torch is not None and torch.cuda.is_available():
        return "cuda"
    return "cpu"


_DEVICE: str = _get_device()
_BASE_DIR = Path(__file__).resolve().parent


def _candidate_paths(filename: str) -> List[Path]:
    """Build likely locations for a model file."""
    return [
        _BASE_DIR / filename,
        _BASE_DIR / "weights" / filename,
        _BASE_DIR.parent / filename,
        _BASE_DIR.parent / "weights" / filename,
        Path.cwd() / filename,
    ]


def _pick_existing(paths: List[Path]) -> Optional[str]:
    for p in paths:
        if p.is_file():
            return str(p)
    return None


def _resolve_model_path(env_key: str, names: List[str]) -> Optional[str]:
    env_value = os.environ.get(env_key)
    if env_value:
        env_path = Path(env_value)
        if env_path.is_file():
            return str(env_path)
        _MODEL_LOAD_ERRORS[env_key] = f"Environment path not found: {env_value}"
        return None

    for name in names:
        resolved = _pick_existing(_candidate_paths(name))
        if resolved:
            return resolved
    return None


def _serialize_prediction(results: Any) -> List[Dict[str, Any]]:
    """
    Convert Ultralytics prediction objects into plain serializable dictionaries.
    """
    output: List[Dict[str, Any]] = []
    if not results:
        return output

    for r in results:
        names = getattr(r, "names", {}) or {}
        boxes = getattr(r, "boxes", None)
        if boxes is None:
            continue

        for box in boxes:
            xyxy = box.xyxy[0].tolist() if hasattr(box, "xyxy") else []
            cls_id = int(box.cls[0].item()) if hasattr(box, "cls") else -1
            conf = float(box.conf[0].item()) if hasattr(box, "conf") else 0.0
            output.append(
                {
                    "bbox": xyxy,
                    "class_id": cls_id,
                    "class_name": names.get(cls_id, "unknown"),
                    "confidence": conf,
                }
            )
    return output


def _predict(model_key: str, image_path: str) -> Dict[str, Any]:
    """
    Execute prediction for one model safely.
    """
    if not image_path:
        return {"ok": False, "error": "image_path is required", "detections": []}
    if not Path(image_path).is_file():
        return {"ok": False, "error": f"Image not found: {image_path}", "detections": []}

    model = _MODELS.get(model_key)
    if model is None:
        err = _MODEL_LOAD_ERRORS.get(model_key, f"{model_key} model is not loaded")
        return {"ok": False, "error": err, "detections": []}

    try:
        results = model.predict(image_path, device=_DEVICE, verbose=False)
        return {"ok": True, "error": None, "detections": _serialize_prediction(results)}
    except Exception as exc:
        return {"ok": False, "error": str(exc), "detections": []}


def load_models() -> Dict[str, Any]:
    """
    Load all required models once and cache globally.
    Safe to call multiple times; subsequent calls reuse cached models.
    """
    global _LOADED

    if _LOADED:
        return {
            "loaded": True,
            "device": _DEVICE,
            "models": {k: _MODELS[k] is not None for k in _MODELS},
            "errors": dict(_MODEL_LOAD_ERRORS),
        }

    if YOLO is None:
        _MODEL_LOAD_ERRORS["ultralytics"] = "ultralytics package not available"
        _LOADED = True
        return {
            "loaded": False,
            "device": _DEVICE,
            "models": {k: False for k in _MODELS},
            "errors": dict(_MODEL_LOAD_ERRORS),
        }

    model_specs = {
        "cctv": _resolve_model_path("CCTV_MODEL_PATH", ["CCTVLAST.pt", "CCTVOB.pt"]),
        "lane": _resolve_model_path(
            "LANE_MODEL_PATH",
            ["LaneMangement.pt", "Lane_Management_Vehicle_Detection.pt"],
        ),
        "satellite": _resolve_model_path(
            "SATELLITE_MODEL_PATH",
            ["Statellite_best.pt", "Statellite_car_detection_best.pt", "Statellite_last.pt"],
        ),
    }

    for key, path in model_specs.items():
        if not path:
            _MODEL_LOAD_ERRORS[key] = f"No model file found for {key}"
            continue
        try:
            _MODELS[key] = YOLO(path)
        except Exception as exc:
            _MODELS[key] = None
            _MODEL_LOAD_ERRORS[key] = f"Failed to load {path}: {exc}"

    _LOADED = True
    return {
        "loaded": True,
        "device": _DEVICE,
        "models": {k: _MODELS[k] is not None for k in _MODELS},
        "errors": dict(_MODEL_LOAD_ERRORS),
    }


def detect_cctv(image_path: str) -> Dict[str, Any]:
    """Run CCTV model only."""
    if not _LOADED:
        load_models()
    return _predict("cctv", image_path)


def detect_lane(image_path: str) -> Dict[str, Any]:
    """Run lane model only."""
    if not _LOADED:
        load_models()
    return _predict("lane", image_path)


def detect_satellite(image_path: str) -> Dict[str, Any]:
    """Run satellite model only."""
    if not _LOADED:
        load_models()
    return _predict("satellite", image_path)


def detect_all(image_path: str) -> Dict[str, Any]:
    """
    Run all models independently and return structured output.
    """
    if not _LOADED:
        load_models()
    return {
        "cctv": _predict("cctv", image_path),
        "lane": _predict("lane", image_path),
        "satellite": _predict("satellite", image_path),
    }

