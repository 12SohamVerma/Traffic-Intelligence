"""
AI modules for traffic: detection (YOLOv8 + lane count + density), tracking (SORT/DeepSORT-style), prediction (LSTM).
Use from Node via run_ai_bridge.py or by spawning Python with JSON stdin/stdout.
"""
from .detection import (
    run_detection,
    detect_vehicles,
    lane_wise_count,
    traffic_density_and_congestion,
)
from .tracking import update_tracks, get_tracker, SimpleSORTTracker
from .prediction import predict_flow, append_gps_or_count_to_history

__all__ = [
    "run_detection",
    "detect_vehicles",
    "lane_wise_count",
    "traffic_density_and_congestion",
    "update_tracks",
    "get_tracker",
    "SimpleSORTTracker",
    "predict_flow",
    "append_gps_or_count_to_history",
]
