"""
AI models configuration. Tune paths and thresholds here.
"""
import os

# Paths (relative to ai_models/ or absolute)
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
MODELS_DIR = os.path.join(BASE_DIR, "weights")
os.makedirs(MODELS_DIR, exist_ok=True)

# YOLOv8: use official COCO model; add custom weights for emergency vehicles if trained
YOLO_MODEL_PATH = os.environ.get("YOLO_MODEL", "yolov8n.pt")  # n/s/m/l/x
YOLO_CONF_THRESH = float(os.environ.get("YOLO_CONF", "0.4"))
YOLO_IOU_THRESH = float(os.environ.get("YOLO_IOU", "0.5"))
# COCO classes: 2=car, 3=motorcycle, 5=bus, 7=truck. Map emergency via custom class or heuristics
VEHICLE_CLASS_IDS = {2, 3, 5, 7}  # car, motorcycle, bus, truck
EMERGENCY_CLASS_IDS = set()  # add if you train custom YOLO for ambulance/police

# Lane masks: per-camera polygon vertices (normalized 0–1 or pixel coords). Define per camera for lane-wise count.
# Format: { "cam1": [ {"id": "L1", "direction": "N", "poly": [[x1,y1],[x2,y2],...] }, ... ] }
LANE_CONFIG = {
    "cam1": [
        {"id": "L1", "direction": "N", "poly": [[0.1, 0.3], [0.4, 0.3], [0.4, 0.7], [0.1, 0.7]]},
        {"id": "L2", "direction": "S", "poly": [[0.5, 0.3], [0.8, 0.3], [0.8, 0.7], [0.5, 0.7]]},
        {"id": "L3", "direction": "E", "poly": [[0.3, 0.1], [0.7, 0.1], [0.7, 0.4], [0.3, 0.4]]},
    ],
    "cam2": [
        {"id": "L1", "direction": "N", "poly": [[0.1, 0.2], [0.45, 0.2], [0.45, 0.8], [0.1, 0.8]]},
        {"id": "L2", "direction": "S", "poly": [[0.55, 0.2], [0.9, 0.2], [0.9, 0.8], [0.55, 0.8]]},
    ],
}
# Default lanes if camera not in LANE_CONFIG
DEFAULT_LANES = [
    {"id": "L1", "direction": "N", "poly": [[0.0, 0.2], [0.5, 0.2], [0.5, 0.8], [0.0, 0.8]]},
    {"id": "L2", "direction": "S", "poly": [[0.5, 0.2], [1.0, 0.2], [1.0, 0.8], [0.5, 0.8]]},
]

# Density / congestion
DENSITY_SMOOTH_FACTOR = 0.3
OCCUPANCY_TO_CONGESTION = [(0.0, "free"), (0.4, "normal"), (0.7, "congested"), (1.0, "heavy")]

# Tracking
MAX_AGE_LOST = 5  # frames before track is removed
MIN_HITS = 2      # min detections to confirm track
IOU_THRESH_TRACK = 0.3

# LSTM prediction
LSTM_SEQUENCE_LEN = 24   # e.g. last 24 time steps (e.g. 5-min intervals = 2h)
LSTM_HIDDEN = 64
LSTM_WEIGHTS_PATH = os.environ.get("LSTM_WEIGHTS", os.path.join(MODELS_DIR, "lstm_flow.pt"))
HISTORY_CSV = os.environ.get("GPS_HISTORY_CSV", os.path.join(BASE_DIR, "gps_history.csv"))

# Device
try:
    import torch as _torch
    DEVICE = os.environ.get("AI_DEVICE", "cuda" if _torch.cuda.is_available() else "cpu")
except Exception:
    DEVICE = os.environ.get("AI_DEVICE", "cpu")
