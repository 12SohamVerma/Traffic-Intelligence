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

# Service-to-service authentication: when AI_SERVICE_TOKEN is set, every request except /health must carry
# X-Service-Token (sent by the Node backend). Browsers never talk to this service directly.
import hmac

AI_SERVICE_TOKEN = os.environ.get("AI_SERVICE_TOKEN", "")


@app.before_request
def _require_service_token():
    if not AI_SERVICE_TOKEN or request.path == "/health" or request.method == "OPTIONS":
        return None
    supplied = request.headers.get("X-Service-Token", "")
    if not hmac.compare_digest(supplied.encode("utf-8"), AI_SERVICE_TOKEN.encode("utf-8")):
        return jsonify({"error": "unauthorized"}), 401
    return None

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


STREAM_TIMEOUT_MS = int(os.environ.get("STREAM_TIMEOUT_MS", "5000"))
MEDIA_DIR = os.path.realpath(os.environ.get("MEDIA_DIR", os.path.join(PROJECT_ROOT, "..", "media")))


def _allowed_stream_source(url: str):
    """Only network streams (rtsp/rtsps/http/https) or files inside MEDIA_DIR may be opened."""
    u = str(url or "").strip()
    low = u.lower()
    if low.startswith(("rtsp://", "rtsps://", "http://", "https://")):
        return u, None
    real = os.path.realpath(u)
    if real.startswith(MEDIA_DIR + os.sep) and os.path.isfile(real):
        return real, None
    return None, "stream source not allowed (use rtsp/http URL or a file inside MEDIA_DIR)"


def _read_frame_from_request():
    """
    Returns a BGR frame (np.ndarray) or (None, error_message).
    """
    rtsp_url = request.args.get("rtsp_url")
    if rtsp_url:
        src, err = _allowed_stream_source(rtsp_url)
        if err:
            return None, err
        cap = cv2.VideoCapture()
        # Fail fast on unreachable streams (OpenCV >= 4.5.2 honours these properties).
        try:
            cap.open(src, cv2.CAP_FFMPEG, [cv2.CAP_PROP_OPEN_TIMEOUT_MSEC, STREAM_TIMEOUT_MS, cv2.CAP_PROP_READ_TIMEOUT_MSEC, STREAM_TIMEOUT_MS])
        except Exception:
            cap.open(src)
        pos = request.args.get("video_pos_ms")
        if pos is not None and os.path.isfile(src):
            try:
                cap.set(cv2.CAP_PROP_POS_MSEC, max(0.0, float(pos)))
            except ValueError:
                pass
        ok, frame = cap.read()
        cap.release()
        if not ok or frame is None:
            return None, "Unable to read stream frame"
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
    if feed_type in ("satellite", "cctv") and model_name:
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


def _iou(a, b):
    ix = max(0.0, min(a[2], b[2]) - max(a[0], b[0]))
    iy = max(0.0, min(a[3], b[3]) - max(a[1], b[1]))
    inter = ix * iy
    union = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
    return inter / union if union > 0 else 0.0


VEHICLE_NAMES = {"car", "bus", "truck", "motorbike", "motorcycle", "bicycle"}


@app.route("/track-clip", methods=["POST"])
def track_clip():
    """
    Multi-frame tracking for speed estimation. Reads `frames` consecutive frames from a stream or
    video file (one connection), runs the CCTV detector on each, links vehicles across frames by
    greedy IoU matching and returns per-track bottom-centre positions (normalized) with timestamps.
    No speed is computed here — metric conversion needs the camera's calibration (Node side).
    """
    src, err = _allowed_stream_source(request.args.get("rtsp_url"))
    if err:
        return jsonify({"error": err}), 400
    try:
        n_frames = max(3, min(40, int(request.args.get("frames", 12))))
        interval_ms = max(40, min(2000, int(request.args.get("interval_ms", 200))))
    except ValueError:
        return jsonify({"error": "frames and interval_ms must be integers"}), 400
    model = _PLOT_MODELS.get("cctv")
    if model is None:
        return jsonify({"error": "cctv model not loaded"}), 500

    cap = cv2.VideoCapture()
    try:
        cap.open(src, cv2.CAP_FFMPEG, [cv2.CAP_PROP_OPEN_TIMEOUT_MSEC, STREAM_TIMEOUT_MS, cv2.CAP_PROP_READ_TIMEOUT_MSEC, STREAM_TIMEOUT_MS])
    except Exception:
        cap.open(src)
    is_file = os.path.isfile(src)
    if is_file and request.args.get("video_pos_ms"):
        try:
            cap.set(cv2.CAP_PROP_POS_MSEC, max(0.0, float(request.args.get("video_pos_ms"))))
        except ValueError:
            pass
    fps = cap.get(cv2.CAP_PROP_FPS) or 0.0
    step = max(1, int(round((interval_ms / 1000.0) * fps))) if is_file and fps > 0 else 1

    import time as _time
    tracks = {}
    active = []  # [(track_id, last_box)]
    next_id = 1
    frames_read = 0
    t_start = None
    for i in range(n_frames):
        if is_file:
            for _ in range(step - 1):
                cap.grab()
        ok, frame = cap.read()
        if not ok or frame is None:
            break
        t = (cap.get(cv2.CAP_PROP_POS_MSEC) / 1000.0) if is_file else _time.monotonic()
        if t_start is None:
            t_start = t
        frames_read += 1
        h, w = frame.shape[:2]
        res = model.predict(frame, verbose=False)
        boxes = []
        if res and getattr(res[0], "boxes", None) is not None:
            r0 = res[0]
            names = getattr(r0, "names", {}) or {}
            for b, c, k in zip(r0.boxes.xyxy.cpu().numpy(), r0.boxes.conf.cpu().numpy(), r0.boxes.cls.cpu().numpy()):
                cls = names.get(int(k), "unknown")
                if cls in VEHICLE_NAMES and float(c) >= 0.3:
                    boxes.append(([float(b[0]) / w, float(b[1]) / h, float(b[2]) / w, float(b[3]) / h], cls, float(c)))
        used = set()
        new_active = []
        for tid, last in active:
            best, best_iou = None, 0.3
            for j, (bx, _, _) in enumerate(boxes):
                if j in used:
                    continue
                v = _iou(last, bx)
                if v > best_iou:
                    best, best_iou = j, v
            if best is not None:
                used.add(best)
                bx, cls, conf = boxes[best]
                tracks[tid]["points"].append({"t": round(t - t_start, 3), "x": round((bx[0] + bx[2]) / 2, 4), "y": round(bx[3], 4), "conf": round(conf, 3)})
                new_active.append((tid, bx))
        for j, (bx, cls, conf) in enumerate(boxes):
            if j in used:
                continue
            tracks[next_id] = {"trackId": next_id, "class": cls, "points": [{"t": round(t - t_start, 3), "x": round((bx[0] + bx[2]) / 2, 4), "y": round(bx[3], 4), "conf": round(conf, 3)}]}
            new_active.append((next_id, bx))
            next_id += 1
        active = new_active
        if not is_file:
            _time.sleep(interval_ms / 1000.0)
    cap.release()
    if frames_read < 2:
        return jsonify({"error": "could not read enough frames for tracking"}), 400
    return jsonify({
        "ok": True,
        "framesRead": frames_read,
        "sourceKind": "file" if is_file else "stream",
        "fps": fps or None,
        "tracks": [tr for tr in tracks.values() if len(tr["points"]) >= 2],
    })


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