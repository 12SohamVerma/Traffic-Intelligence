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
_MODEL_STATUS = load_models()
print(_MODEL_STATUS)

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


def _predict_and_annotate(frame_bgr: np.ndarray, feed_type: str, model_name: str = None):
    plot_model = None
    if model_name:
        model_name = os.path.basename(str(model_name))
        if not model_name.lower().endswith(".pt"):
            model_name = None
    if feed_type == "satellite" and model_name:
        model_path = os.path.join(PROJECT_ROOT, "ai_models", model_name)
        if os.path.exists(model_path):
            try:
                if not hasattr(app, "_dynamic_models"):
                    app._dynamic_models = {}
                if model_path not in app._dynamic_models:
                    app._dynamic_models[model_path] = YOLO(model_path)
                plot_model = app._dynamic_models[model_path]
            except Exception as e:
                print(f"Error loading dynamic model {model_name}: {e}")
                plot_model = _PLOT_MODELS.get(feed_type)
        else:
            plot_model = _PLOT_MODELS.get(feed_type)
    else:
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

    names = getattr(result0, "names", None) or {}
    for i in range(xyxy.shape[0]):
        d = {
            "bbox": [float(x) for x in xyxy[i].tolist()],
        }
        if conf is not None and i < len(conf):
            d["confidence"] = float(conf[i])
        if cls is not None and i < len(cls):
            d["class_id"] = int(cls[i])
            d["class_name"] = names.get(int(cls[i]), "unknown")
        dets.append(d)
    return dets


@app.route("/health", methods=["GET"])
def health():
    """Liveness/readiness probe. Reports model load state only; never runs inference."""
    models = {k: v is not None for k, v in _PLOT_MODELS.items()}
    return jsonify({
        "status": "ok",
        "service": "flask-ai",
        "device": _MODEL_STATUS.get("device"),
        "models": models,
        "modelsLoaded": sum(models.values()),
        "errors": _MODEL_STATUS.get("errors", {}),
    })


@app.route("/detect-image", methods=["GET", "POST"])
def detect_image():
    feed_type = str(request.args.get("type", "cctv")).strip().lower()
    if feed_type not in ("cctv", "lane", "satellite"):
        feed_type = "cctv"
    model_name = request.args.get("model")

    frame, err = _read_frame_from_request()
    if err:
        return jsonify({"error": err}), 400

    annotated, _, vc_or_err = _predict_and_annotate(frame, feed_type, model_name)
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
    model_name = request.args.get("model")

    frame, err = _read_frame_from_request()
    if err:
        return jsonify({"error": err}), 400

    _, r0, vc_or_err = _predict_and_annotate(frame, feed_type, model_name)
    if r0 is None:
        return jsonify({"error": vc_or_err}), 500

    vehicle_count = int(vc_or_err)
    payload = {
        "ok": True,
        "vehicle_count": vehicle_count,
        "detections": _detections_from_result(r0),
        "traffic_level": _traffic_level(vehicle_count),
        "image_size": [640, 640],
        "feed_type": feed_type,
    }
    return jsonify(payload)


# Backward-compatible aliases (older frontend/node code).
@app.route("/detect", methods=["POST"])
def detect_legacy():
    return detect_image()


@app.route("/detect_json", methods=["POST"])
def detect_json_legacy():
    return detect_json_new()


@app.route("/api/bridge/detect", methods=["POST"])
def bridge_detect():
    try:
        from ai_models.detection import run_detection
        import base64
        req = request.get_json(force=True) if request.data else {}
        camera_id = req.get("camera_id", "cam1")
        frame_path = req.get("frame_path")
        frame_b64 = req.get("frame_b64")
        lat = req.get("lat")
        lng = req.get("lng")

        frame = None
        if frame_path and os.path.isfile(frame_path):
            frame = cv2.imread(frame_path)
        elif frame_b64:
            buf = base64.b64decode(frame_b64)
            arr = np.frombuffer(buf, dtype=np.uint8)
            frame = cv2.imdecode(arr, cv2.IMREAD_COLOR)

        if frame is None:
            return jsonify({"ok": False, "error": "No frame_path or frame_b64"}), 400

        result = run_detection(frame, camera_id, camera_lat=lat, camera_lng=lng)
        out = {
            "ok": True,
            "action": "detect",
            "lanes": result["lanes"],
            "lane_counts": result["lane_counts"],
            "priority_vehicles": result["priority_vehicles"],
            "congestion_segment": result["congestion_segment"],
            "density": result["density"],
            "congestion_level": result["congestion_level"],
            "updatedAt": result["updatedAt"],
            "junctionId": result["junctionId"],
        }
        return jsonify(out)
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)}), 500


@app.route("/api/bridge/predict", methods=["POST"])
def bridge_predict():
    try:
        from ai_models.prediction import predict_flow, append_gps_or_count_to_history
        req = request.get_json(force=True) if request.data else {}
        action = req.get("action")
        segment_id = req.get("segment_id", "cam1")
        
        if action == "append_history":
            value = req.get("value", 0.0)
            append_gps_or_count_to_history(segment_id, value)
            return jsonify({"ok": True, "action": "append_history"})
        else:
            history = req.get("history")
            res = predict_flow(segment_id, history=history)
            return jsonify({"ok": True, "action": "predict", **res})
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)}), 500


@app.route("/api/bridge/track", methods=["POST"])
def bridge_track():
    try:
        from ai_models.tracking import update_tracks
        req = request.get_json(force=True) if request.data else {}
        camera_id = req.get("camera_id", "cam1")
        detections = req.get("detections", [])
        tracks = update_tracks(camera_id, detections)
        return jsonify({"ok": True, "action": "track", "tracks": tracks})
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)}), 500


@app.route("/api/bridge/llm", methods=["POST"])
def bridge_llm():
    try:
        from ai_models.llm_reasoning import explain_traffic
        req = request.get_json(force=True) if request.data else {}
        ctx = req.get("context") or {}
        res = explain_traffic(ctx)
        return jsonify(res)
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)}), 500


@app.route("/api/bridge/langchain", methods=["POST"])
def bridge_langchain():
    try:
        from ai_models.langchain_traffic_agent import run_workflow
        req = request.get_json(force=True) if request.data else {}
        ctx = req.get("context") or {}
        res = run_workflow(ctx)
        return jsonify(res)
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)}), 500


@app.route("/api/bridge/rl", methods=["POST"])
def bridge_rl():
    try:
        from ai_models.rl_signal import optimize_signal
        req = request.get_json(force=True) if request.data else {}
        ctx = req.get("context") or {}
        jid = ctx.get("junctionId") or ctx.get("junction_id") or "cam1"
        res = optimize_signal(ctx, junction_id=jid)
        return jsonify(res)
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)}), 500


try:
    from ai_models.rtsp_stream import register_rtsp_routes
    register_rtsp_routes(app)
    print("RTSP MJPEG routes registered: /rtsp/mjpeg/<id>, /rtsp/snapshot/<id>")
except Exception as _rtsp_err:
    print("RTSP module not loaded:", _rtsp_err)

if __name__ == "__main__":
    port = int(os.environ.get("PORT", 5000))
    app.run(host="0.0.0.0", port=port)