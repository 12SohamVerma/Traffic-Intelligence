"""
RTSP / IP camera capture with OpenCV, YOLO inference, MJPEG streaming.
Reconnect handling, frame throttling, async-friendly generator.
"""
import os
import time
import threading
from typing import Any, Dict, Generator, Optional, Tuple

import cv2
import numpy as np

# Per-camera stream state
_streams: Dict[str, Dict[str, Any]] = {}
_lock = threading.Lock()
DEFAULT_FPS_INTERVAL = float(os.environ.get("RTSP_FRAME_INTERVAL", "0.5"))
YOLO_MODEL = None


def _get_yolo(feed_type: str = "cctv"):
    global YOLO_MODEL
    try:
        from ultralytics import YOLO
    except ImportError:
        return None
    if YOLO_MODEL is None:
        path = os.environ.get("CCTV_MODEL_PATH") or os.path.join(
            os.path.dirname(__file__), "CCTVLAST.pt"
        )
        if os.path.isfile(path):
            YOLO_MODEL = YOLO(path)
    return YOLO_MODEL


def _open_capture(rtsp_url: str) -> cv2.VideoCapture:
    cap = cv2.VideoCapture(rtsp_url, cv2.CAP_FFMPEG)
    cap.set(cv2.CAP_PROP_BUFFERSIZE, 1)
    return cap


def _read_frame_with_reconnect(camera_id: str, rtsp_url: str) -> Tuple[Optional[np.ndarray], Optional[str]]:
    with _lock:
        st = _streams.setdefault(camera_id, {"cap": None, "last_ok": 0, "failures": 0, "url": rtsp_url})

    cap = st.get("cap")
    if cap is None or not cap.isOpened():
        cap = _open_capture(rtsp_url)
        st["cap"] = cap

    ok, frame = cap.read()
    if not ok or frame is None:
        st["failures"] = st.get("failures", 0) + 1
        try:
            cap.release()
        except Exception:
            pass
        st["cap"] = _open_capture(rtsp_url)
        ok, frame = st["cap"].read()
        if not ok or frame is None:
            return None, "RTSP read failed"
    st["last_ok"] = time.time()
    st["failures"] = 0
    return frame, None


def capture_and_annotate(camera_id: str, rtsp_url: str, run_yolo: bool = True) -> Tuple[Optional[bytes], Optional[str], Optional[dict]]:
    frame, err = _read_frame_with_reconnect(camera_id, rtsp_url)
    if err or frame is None:
        return None, err, None

    meta = {"camera_id": camera_id, "vehicle_count": 0, "detections": []}
    out = frame

    if run_yolo:
        model = _get_yolo()
        if model is not None:
            small = cv2.resize(frame, (640, 640))
            results = model.predict(small, verbose=False)
            if results:
                r0 = results[0]
                meta["vehicle_count"] = len(getattr(r0, "boxes", []) or [])
                out = r0.plot()
                boxes = getattr(r0, "boxes", None)
                if boxes is not None:
                    try:
                        xyxy = boxes.xyxy.cpu().numpy()
                        conf = boxes.conf.cpu().numpy() if boxes.conf is not None else None
                        for i in range(xyxy.shape[0]):
                            d = {"bbox": [float(x) for x in xyxy[i].tolist()]}
                            if conf is not None and i < len(conf):
                                d["confidence"] = float(conf[i])
                            meta["detections"].append(d)
                    except Exception:
                        pass

    ok, buf = cv2.imencode(".jpg", out, [int(cv2.IMWRITE_JPEG_QUALITY), 82])
    if not ok:
        return None, "encode failed", meta
    return buf.tobytes(), None, meta


def mjpeg_generator(camera_id: str, rtsp_url: str) -> Generator[bytes, None, None]:
    boundary = b"--frame"
    while True:
        jpeg, err, _ = capture_and_annotate(camera_id, rtsp_url, run_yolo=True)
        if jpeg:
            yield boundary + b"\r\nContent-Type: image/jpeg\r\n\r\n" + jpeg + b"\r\n"
        else:
            placeholder = np.zeros((360, 640, 3), dtype=np.uint8)
            cv2.putText(
                placeholder, err or "No signal", (40, 180),
                cv2.FONT_HERSHEY_SIMPLEX, 0.7, (0, 255, 100), 2,
            )
            ok, buf = cv2.imencode(".jpg", placeholder)
            if ok:
                yield boundary + b"\r\nContent-Type: image/jpeg\r\n\r\n" + buf.tobytes() + b"\r\n"
        time.sleep(DEFAULT_FPS_INTERVAL)


def register_rtsp_routes(app):
    from flask import Response, jsonify, request

    @app.route("/rtsp/mjpeg/<camera_id>")
    def rtsp_mjpeg(camera_id):
        url = request.args.get("url") or os.environ.get(f"RTSP_{camera_id.upper()}", "")
        if not url:
            return jsonify({"error": "rtsp url required (?url=rtsp://...)"}), 400
        return Response(
            mjpeg_generator(camera_id, url),
            mimetype="multipart/x-mixed-replace; boundary=frame",
        )

    @app.route("/rtsp/snapshot/<camera_id>")
    def rtsp_snapshot(camera_id):
        url = request.args.get("url") or os.environ.get(f"RTSP_{camera_id.upper()}", "")
        if not url:
            return jsonify({"error": "rtsp url required"}), 400
        jpeg, err, meta = capture_and_annotate(camera_id, url, run_yolo=True)
        if err:
            return jsonify({"error": err}), 502
        return Response(jpeg, mimetype="image/jpeg", headers={"X-Detection-Count": str(meta.get("vehicle_count", 0))})
