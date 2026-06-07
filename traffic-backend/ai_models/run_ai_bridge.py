#!/usr/bin/env python3
"""
Bridge script for Node.js: read JSON from stdin, run AI pipeline, write JSON to stdout.
Usage: echo '{"action":"detect","camera_id":"cam1","frame_path":"/path/to/frame.jpg"}' | python run_ai_bridge.py
       echo '{"action":"predict","segment_id":"cam1","history":[0.1,0.2,...]}' | python run_ai_bridge.py
Keeps existing API structure; no frontend changes required.
"""
import sys
import json
import base64
import os

# Add parent so ai_models can be imported
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import numpy as np

def main():
    try:
        raw = sys.stdin.read()
        req = json.loads(raw) if raw.strip() else {}
    except json.JSONDecodeError:
        out = {"ok": False, "error": "Invalid JSON"}
        print(json.dumps(out))
        return

    action = req.get("action", "detect")
    out = {"ok": False, "error": "Unknown action"}

    if action == "detect":
        camera_id = req.get("camera_id", "cam1")
        frame_path = req.get("frame_path")
        frame_b64 = req.get("frame_b64")
        lat = req.get("lat")
        lng = req.get("lng")

        frame = None
        if frame_path and os.path.isfile(frame_path):
            try:
                import cv2
                frame = cv2.imread(frame_path)
            except Exception as e:
                out = {"ok": False, "error": f"Failed to read frame: {e}"}
                print(json.dumps(out))
                return
        elif frame_b64:
            try:
                import cv2
                buf = base64.b64decode(frame_b64)
                arr = np.frombuffer(buf, dtype=np.uint8)
                frame = cv2.imdecode(arr, cv2.IMREAD_COLOR)
            except Exception as e:
                out = {"ok": False, "error": f"Failed to decode frame: {e}"}
                print(json.dumps(out))
                return

        if frame is None:
            out = {"ok": False, "error": "No frame_path or frame_b64"}
            print(json.dumps(out))
            return

        from detection import run_detection
        result = run_detection(frame, camera_id, camera_lat=lat, camera_lng=lng)
        # API-shaped response for /api/ai/combined integration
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
        print(json.dumps(out))

    elif action == "track":
        camera_id = req.get("camera_id", "cam1")
        detections = req.get("detections", [])
        from tracking import update_tracks
        tracks = update_tracks(camera_id, detections)
        out = {"ok": True, "action": "track", "tracks": tracks}
        print(json.dumps(out))

    elif action == "predict":
        segment_id = req.get("segment_id", "cam1")
        history = req.get("history")
        from prediction import predict_flow
        res = predict_flow(segment_id, history=history)
        out = {"ok": True, "action": "predict", **res}
        print(json.dumps(out))

    elif action == "append_history":
        segment_id = req.get("segment_id", "cam1")
        value = req.get("value", 0.0)
        from prediction import append_gps_or_count_to_history
        append_gps_or_count_to_history(segment_id, value)
        out = {"ok": True, "action": "append_history"}
        print(json.dumps(out))

    else:
        print(json.dumps(out))


if __name__ == "__main__":
    main()
