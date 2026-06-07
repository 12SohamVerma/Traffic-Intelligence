"""
Vehicle and emergency vehicle detection from CCTV frames using YOLOv8.
Lane-wise vehicle counting and traffic density/congestion using OpenCV.
Output shapes match existing API: lanes[], priorityVehicles[], congestion.
"""
import os
import time
from typing import Dict, List, Optional, Tuple, Any
import numpy as np

try:
    import cv2
except ImportError:
    cv2 = None
try:
    from ultralytics import YOLO
except ImportError:
    YOLO = None

from . import config as cfg

# Lazy-loaded model
_model: Any = None
_last_lane_masks: Dict[str, List[Dict]] = {}


def _get_model():
    global _model
    if _model is None and YOLO is not None:
        _model = YOLO(cfg.YOLO_MODEL_PATH)
    return _model


def _poly_to_mask(poly: List[List[float]], h: int, w: int) -> np.ndarray:
    """Convert normalized polygon to binary mask."""
    if cv2 is None:
        return np.zeros((h, w), dtype=np.uint8)
    pts = np.array(poly, dtype=np.float32)
    pts[:, 0] *= w
    pts[:, 1] *= h
    pts = pts.astype(np.int32)
    mask = np.zeros((h, w), dtype=np.uint8)
    cv2.fillPoly(mask, [pts], 1)
    return mask


def _point_in_poly(x: float, y: float, poly: List[List[float]]) -> bool:
    """Check if (x,y) normalized is inside poly (normalized)."""
    n, inside = len(poly), False
    j = n - 1
    for i in range(n):
        xi, yi = poly[i][0], poly[i][1]
        xj, yj = poly[j][0], poly[j][1]
        if ((yi > y) != (yj > y)) and (x < (xj - xi) * (y - yi) / (yj - yi) + xi):
            inside = not inside
        j = i
    return inside


def _get_lane_config(camera_id: str) -> List[Dict]:
    return cfg.LANE_CONFIG.get(camera_id, cfg.DEFAULT_LANES)


def detect_vehicles(
    frame: np.ndarray,
    conf_thresh: Optional[float] = None,
    iou_thresh: Optional[float] = None,
) -> List[Dict[str, Any]]:
    """
    Run YOLOv8 on a BGR frame. Returns list of detections:
    [{ "bbox": [x1,y1,x2,y2], "class_id": int, "class_name": str, "confidence": float }, ...]
    """
    model = _get_model()
    if model is None:
        return []
    conf = conf_thresh if conf_thresh is not None else cfg.YOLO_CONF_THRESH
    iou = iou_thresh if iou_thresh is not None else cfg.YOLO_IOU_THRESH
    results = model.predict(
        frame,
        conf=conf,
        iou=iou,
        device=cfg.DEVICE,
        verbose=False,
    )
    out = []
    if not results:
        return out
    r = results[0]
    if r.boxes is None:
        return out
    h, w = frame.shape[:2]
    for box in r.boxes:
        xyxy = box.xyxy[0].cpu().numpy()
        cls_id = int(box.cls[0].item())
        cls_name = r.names.get(cls_id, "unknown")
        conf_f = float(box.conf[0].item())
        # Normalized center for lane assignment
        cx = (xyxy[0] + xyxy[2]) / 2 / w
        cy = (xyxy[1] + xyxy[3]) / 2 / h
        out.append({
            "bbox": xyxy.tolist(),
            "class_id": cls_id,
            "class_name": cls_name,
            "confidence": conf_f,
            "center_norm": (cx, cy),
        })
    return out


def is_vehicle(d: Dict) -> bool:
    return d.get("class_id") in cfg.VEHICLE_CLASS_IDS


def is_emergency(d: Dict) -> bool:
    if d.get("class_id") in cfg.EMERGENCY_CLASS_IDS:
        return True
    # Heuristic: class name substring (if you add custom classes)
    name = (d.get("class_name") or "").lower()
    return "ambulance" in name or "fire" in name or "police" in name or "emergency" in name


def lane_wise_count(
    detections: List[Dict],
    camera_id: str,
    frame_height: int,
    frame_width: int,
) -> Dict[str, int]:
    """
    Assign each vehicle detection to a lane by polygon inclusion.
    Returns { "L1": count, "L2": count, ... }.
    """
    lanes_cfg = _get_lane_config(camera_id)
    counts = {lan["id"]: 0 for lan in lanes_cfg}
    for d in detections:
        if not is_vehicle(d):
            continue
        cx, cy = d.get("center_norm", (0.5, 0.5))
        for lan in lanes_cfg:
            if _point_in_poly(cx, cy, lan["poly"]):
                counts[lan["id"]] = counts.get(lan["id"], 0) + 1
                break
    return counts


def traffic_density_and_congestion(
    detections: List[Dict],
    frame_area: int,
    lane_counts: Dict[str, int],
    max_vehicles_per_frame: int = 80,
) -> Tuple[float, str]:
    """
    Compute density (0–1) and congestion level string.
    Uses vehicle count vs reference area and lane occupancy.
    """
    n = sum(1 for d in detections if is_vehicle(d))
    if frame_area <= 0:
        density = 0.0
    else:
        # Normalize by expected max and frame area (pixels)
        ref = max_vehicles_per_frame
        density = min(1.0, n / ref) if ref else 0.0
    # Smooth with previous if you keep state (here we return instantaneous)
    total_lane = sum(lane_counts.values()) or 1
    occupancy = min(1.0, total_lane / (len(lane_counts) * 5))  # e.g. 5 vehicles per lane = full
    level = "free"
    for thresh, label in cfg.OCCUPANCY_TO_CONGESTION:
        if occupancy <= thresh:
            level = label
            break
    return density, level


def run_detection(
    frame: np.ndarray,
    camera_id: str,
    camera_lat: Optional[float] = None,
    camera_lng: Optional[float] = None,
) -> Dict[str, Any]:
    """
    Full detection pipeline: vehicles, emergency, lane counts, density, congestion.
    Returns a structure that maps to your existing API (lanes, priorityVehicles, congestion).
    """
    if cv2 is not None and (frame is None or not isinstance(frame, np.ndarray)):
        if isinstance(frame, (str, bytes)) and os.path.isfile(frame):
            frame = cv2.imread(frame)
        else:
            return _empty_result(camera_id)
    if frame is None or frame.size == 0:
        return _empty_result(camera_id)

    h, w = frame.shape[:2]
    frame_area = h * w

    model = _get_model()
    if model is None:
        return _empty_result(camera_id)

    detections = detect_vehicles(frame)
    vehicle_detections = [d for d in detections if is_vehicle(d)]
    emergency_detections = [d for d in detections if is_emergency(d)]

    lane_counts = lane_wise_count(detections, camera_id, h, w)
    lanes_cfg = _get_lane_config(camera_id)
    density, congestion_level = traffic_density_and_congestion(
        detections, frame_area, lane_counts
    )

    # Build lanes[] in API shape: id, direction, state, occupancy, suggested
    lanes_out = []
    for lan in lanes_cfg:
        lid = lan["id"]
        cnt = lane_counts.get(lid, 0)
        occupancy = min(1.0, cnt / 8.0)  # 8 vehicles per lane => 1.0
        state = "open" if occupancy < 0.95 else "congested"
        suggested = occupancy < 0.5
        lanes_out.append({
            "id": lid,
            "direction": lan["direction"],
            "state": state,
            "occupancy": round(occupancy, 2),
            "suggested": suggested,
        })

    # Priority vehicles in API shape: id, type, lat, lng, heading, priority, cameraId
    priority_vehicles = []
    for i, d in enumerate(emergency_detections):
        priority_vehicles.append({
            "id": f"PV_{camera_id}_{i}_{int(time.time())}",
            "type": (d.get("class_name") or "emergency").lower(),
            "lat": camera_lat or 0.0,
            "lng": camera_lng or 0.0,
            "heading": "N",
            "priority": 1,
            "cameraId": camera_id,
        })

    # Single segment congestion for this camera (API shape)
    segment = {
        "id": f"R_{camera_id}",
        "name": f"Segment {camera_id}",
        "lat1": camera_lat or 0.0,
        "lng1": camera_lng or 0.0,
        "lat2": camera_lat or 0.0,
        "lng2": camera_lng or 0.0,
        "level": round(density, 2),
        "suggestion": (
            "Flow normal" if congestion_level in ("free", "normal") else
            "Heavy — use alternate route" if congestion_level == "heavy" else
            "Use alternate lane or route"
        ),
    }

    return {
        "junctionId": camera_id,
        "name": camera_id,
        "lanes": lanes_out,
        "lane_counts": lane_counts,
        "updatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "priority_vehicles": priority_vehicles,
        "congestion_segment": segment,
        "density": round(density, 2),
        "congestion_level": congestion_level,
        "detections_count": len(vehicle_detections),
        "emergency_count": len(emergency_detections),
    }


def _empty_result(camera_id: str) -> Dict[str, Any]:
    lanes_cfg = _get_lane_config(camera_id)
    lanes_out = [
        {"id": lan["id"], "direction": lan["direction"], "state": "open", "occupancy": 0.0, "suggested": True}
        for lan in lanes_cfg
    ]
    return {
        "junctionId": camera_id,
        "name": camera_id,
        "lanes": lanes_out,
        "lane_counts": {lan["id"]: 0 for lan in lanes_cfg},
        "updatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "priority_vehicles": [],
        "congestion_segment": {
            "id": f"R_{camera_id}", "name": f"Segment {camera_id}",
            "lat1": 0, "lng1": 0, "lat2": 0, "lng2": 0,
            "level": 0.0, "suggestion": "No data",
        },
        "density": 0.0,
        "congestion_level": "free",
        "detections_count": 0,
        "emergency_count": 0,
    }
