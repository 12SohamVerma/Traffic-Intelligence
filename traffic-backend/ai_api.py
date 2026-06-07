import os
import tempfile

import cv2
import numpy as np
from flask import Flask, request, jsonify, send_file, Response
try:
    from ultralytics import YOLO
except Exception:
    YOLO = None

from ai_models.model_loader import load_models, detect_all

# Optional fallback paths (used only if env vars are not already set).
# If models are placed in ai_models/ or ai_models/weights, loader can auto-detect.
PROJECT_ROOT = os.path.dirname(os.path.abspath(__file__))
os.environ.setdefault("CCTV_MODEL_PATH", os.path.join(PROJECT_ROOT, "ai_models", "CCTVLAST.pt"))
os.environ.setdefault("LANE_MODEL_PATH", os.path.join(PROJECT_ROOT, "ai_models", "LaneMangement.pt"))
os.environ.setdefault("SATELLITE_MODEL_PATH", os.path.join(PROJECT_ROOT, "ai_models", "Statellite_best.pt"))

app = Flask(__name__)
STATIC_DIR = os.path.join(PROJECT_ROOT, "static")

os.makedirs(STATIC_DIR, exist_ok=True)

_PLOT_MODELS = {"cctv": None, "lane": None, "satellite": None}
_MODEL_PATH_ENV = {
    "cctv": "CCTV_MODEL_PATH",
    "lane": "LANE_MODEL_PATH",
    "satellite": "SATELLITE_MODEL_PATH",
}
if YOLO is not None:
    for model_key, env_key in _MODEL_PATH_ENV.items():
        model_path = os.environ.get(env_key)
        if model_path and os.path.exists(model_path):
            try:
                _PLOT_MODELS[model_key] = YOLO(model_path)
            except Exception:
                _PLOT_MODELS[model_key] = None

print("Loading models...")
print(load_models())

def _traffic_level(vehicle_count: int) -> str:
    if vehicle_count > 20:
        return "HIGH"
    if vehicle_count > 10:
        return "MEDIUM"
    return "LOW"


def _read_frame_from_request():
    """
    Returns a BGR frame (np.ndarray) or (None, error_message).
    """
    rtsp_url = request.args.get("rtsp_url")
    if rtsp_url:
        cap = cv2.VideoCapture(rtsp_url)
        ok, frame = cap.read()
        cap.release()
        if not ok or frame is None:
            return None, "Unable to read RTSP frame"
        return frame, None

    if "image" not in request.files:
        return None, "No image provided"

    file = request.files["image"]
    data = np.frombuffer(file.read(), dtype=np.uint8)
    frame = cv2.imdecode(data, cv2.IMREAD_COLOR)
    if frame is None:
        return None, "Unable to decode image"
    return frame, None


def _predict_and_annotate(frame_bgr: np.ndarray, feed_type: str):
    plot_model = _PLOT_MODELS.get(feed_type)
    if plot_model is None:
        return None, None, f"{feed_type} plotting model not loaded"

    small = cv2.resize(frame_bgr, (640, 640))
    results = plot_model.predict(small, verbose=False)
    if not results:
        return None, None, "No detection result"

    r0 = results[0]
    vehicle_count = int(len(getattr(r0, "boxes", []) or []))
    annotated = r0.plot()
    return annotated, r0, vehicle_count


def _detections_from_result(result0):
    dets = []
    boxes = getattr(result0, "boxes", None)
    if boxes is None:
        return dets

    try:
        xyxy = boxes.xyxy.cpu().numpy()
        conf = boxes.conf.cpu().numpy() if boxes.conf is not None else None
        cls = boxes.cls.cpu().numpy() if boxes.cls is not None else None
    except Exception:
        return dets

    for i in range(xyxy.shape[0]):
        d = {
            "bbox": [float(x) for x in xyxy[i].tolist()],
        }
        if conf is not None and i < len(conf):
            d["confidence"] = float(conf[i])
        if cls is not None and i < len(cls):
            d["class_id"] = int(cls[i])
        dets.append(d)
    return dets


@app.route("/detect-image", methods=["GET", "POST"])
def detect_image():
    feed_type = str(request.args.get("type", "cctv")).strip().lower()
    if feed_type not in ("cctv", "lane", "satellite"):
        feed_type = "cctv"

    frame, err = _read_frame_from_request()
    if err:
        return jsonify({"error": err}), 400

    annotated, _, vc_or_err = _predict_and_annotate(frame, feed_type)
    if annotated is None:
        return jsonify({"error": vc_or_err}), 500

    ok, buffer = cv2.imencode(".jpg", annotated)
    if not ok:
        return jsonify({"error": "Unable to encode image"}), 500

    resp = Response(buffer.tobytes(), mimetype="image/jpeg")
    resp.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
    return resp


@app.route("/detect-json", methods=["POST"])
def detect_json_new():
    """
    JSON-only detection endpoint for dashboard uploads.
    Returns:
      { ok, vehicle_count, detections, traffic_level }
    """
    feed_type = str(request.args.get("type", "cctv")).strip().lower()
    if feed_type not in ("cctv", "lane", "satellite"):
        feed_type = "cctv"

    frame, err = _read_frame_from_request()
    if err:
        return jsonify({"error": err}), 400

    _, r0, vc_or_err = _predict_and_annotate(frame, feed_type)
    if r0 is None:
        return jsonify({"error": vc_or_err}), 500

    vehicle_count = int(vc_or_err)
    payload = {
        "ok": True,
        "vehicle_count": vehicle_count,
        "detections": _detections_from_result(r0),
        "traffic_level": _traffic_level(vehicle_count),
    }
    return jsonify(payload)


# Backward-compatible aliases (older frontend/node code).
@app.route("/detect", methods=["POST"])
def detect_legacy():
    return detect_image()


@app.route("/detect_json", methods=["POST"])
def detect_json_legacy():
    return detect_json_new()

try:
    from ai_models.rtsp_stream import register_rtsp_routes
    register_rtsp_routes(app)
    print("RTSP MJPEG routes registered: /rtsp/mjpeg/<id>, /rtsp/snapshot/<id>")
except Exception as _rtsp_err:
    print("RTSP module not loaded:", _rtsp_err)

if __name__ == "__main__":
    app.run(port=5000)