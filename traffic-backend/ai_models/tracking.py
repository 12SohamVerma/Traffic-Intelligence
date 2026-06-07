"""
Vehicle tracking across frames (DeepSORT-style: association by bbox IOU + optional re-id).
Provides a simple SORT/centroid tracker that can be swapped for DeepSORT.
Output: stable track IDs for integration with detection and dashboard.
"""
import time
from typing import Dict, List, Optional, Tuple, Any
import numpy as np

try:
    import cv2
except ImportError:
    cv2 = None

from . import config as cfg


def _iou_box(box1: List[float], box2: List[float]) -> float:
    """IoU of two boxes [x1,y1,x2,y2]."""
    x1 = max(box1[0], box2[0])
    y1 = max(box1[1], box2[1])
    x2 = min(box1[2], box2[2])
    y2 = min(box1[3], box2[3])
    inter = max(0, x2 - x1) * max(0, y2 - y1)
    a1 = (box1[2] - box1[0]) * (box1[3] - box1[1])
    a2 = (box2[2] - box2[0]) * (box2[3] - box2[1])
    union = a1 + a2 - inter
    return inter / union if union > 0 else 0.0


class Track:
    def __init__(self, track_id: int, bbox: List[float], class_name: str = "vehicle", confidence: float = 1.0):
        self.id = track_id
        self.bbox = bbox
        self.class_name = class_name
        self.confidence = confidence
        self.age = 0
        self.hits = 1
        self.last_seen = time.time()

    def update(self, bbox: List[float], class_name: Optional[str] = None, confidence: float = 1.0):
        self.bbox = bbox
        if class_name is not None:
            self.class_name = class_name
        self.confidence = confidence
        self.age = 0
        self.hits += 1
        self.last_seen = time.time()


class SimpleSORTTracker:
    """
    SORT-like tracker: match detections to tracks by IoU, create new tracks for unmatched detections.
    No re-identification; replace with DeepSORT if you need appearance features.
    """

    def __init__(
        self,
        max_age: int = None,
        min_hits: int = None,
        iou_thresh: float = None,
    ):
        self.max_age = max_age if max_age is not None else cfg.MAX_AGE_LOST
        self.min_hits = min_hits if min_hits is not None else cfg.MIN_HITS
        self.iou_thresh = iou_thresh if iou_thresh is not None else cfg.IOU_THRESH_TRACK
        self.tracks: Dict[int, Track] = {}
        self._next_id = 1

    def update(
        self,
        detections: List[Dict[str, Any]],
    ) -> List[Dict[str, Any]]:
        """
        detections: list of { "bbox": [x1,y1,x2,y2], "class_name": str, "confidence": float }.
        Returns list of { "track_id": int, "bbox": [...], "class_name": str, "confidence": float, "hits": int }.
        """
        # Age existing tracks
        for t in list(self.tracks.values()):
            t.age += 1
            if t.age > self.max_age:
                del self.tracks[t.id]

        if not detections:
            return self._tracks_to_list()

        boxes = np.array([d["bbox"] for d in detections])
        n_det = len(detections)
        n_tr = len(self.tracks)
        if n_tr == 0:
            for d in detections:
                tid = self._next_id
                self._next_id += 1
                self.tracks[tid] = Track(
                    tid,
                    d["bbox"],
                    d.get("class_name", "vehicle"),
                    d.get("confidence", 1.0),
                )
            return self._tracks_to_list()

        track_ids = list(self.tracks.keys())
        track_list = [self.tracks[i] for i in track_ids]
        # IoU matrix: rows = tracks, cols = detections
        iou_mat = np.zeros((n_tr, n_det))
        for i, t in enumerate(track_list):
            for j in range(n_det):
                iou_mat[i, j] = _iou_box(t.bbox, detections[j]["bbox"])

        matched_t = set()
        matched_d = set()
        # Greedy match by largest IoU
        while True:
            mi, mj = np.unravel_index(np.argmax(iou_mat), iou_mat.shape)
            if iou_mat[mi, mj] < self.iou_thresh:
                break
            tid = track_ids[mi]
            det = detections[mj]
            self.tracks[tid].update(
                det["bbox"],
                det.get("class_name"),
                det.get("confidence", 1.0),
            )
            matched_t.add(mi)
            matched_d.add(mj)
            iou_mat[mi, :] = 0
            iou_mat[:, mj] = 0

        # Unmatched tracks: keep bbox, just age
        for i, tid in enumerate(track_ids):
            if i not in matched_t:
                self.tracks[tid].age += 1
                if self.tracks[tid].age > self.max_age:
                    del self.tracks[tid]

        # Unmatched detections: new tracks
        for j in range(n_det):
            if j not in matched_d:
                d = detections[j]
                tid = self._next_id
                self._next_id += 1
                self.tracks[tid] = Track(
                    tid,
                    d["bbox"],
                    d.get("class_name", "vehicle"),
                    d.get("confidence", 1.0),
                )

        return self._tracks_to_list()

    def _tracks_to_list(self) -> List[Dict[str, Any]]:
        out = []
        for t in self.tracks.values():
            if t.age > 0:
                continue
            if t.hits >= self.min_hits:
                out.append({
                    "track_id": t.id,
                    "bbox": t.bbox,
                    "class_name": t.class_name,
                    "confidence": t.confidence,
                    "hits": t.hits,
                })
        return out

    def reset(self):
        self.tracks.clear()
        self._next_id = 1


# Module-level tracker instance per camera (optional)
_trackers: Dict[str, SimpleSORTTracker] = {}


def get_tracker(camera_id: str) -> SimpleSORTTracker:
    if camera_id not in _trackers:
        _trackers[camera_id] = SimpleSORTTracker()
    return _trackers[camera_id]


def update_tracks(
    camera_id: str,
    detections: List[Dict[str, Any]],
) -> List[Dict[str, Any]]:
    """
    Update tracker with new detections and return active tracks.
    detections: from detection.detect_vehicles() or run_detection() raw detections.
    """
    # Normalize to list of dicts with bbox, class_name, confidence
    det_list = [
        {
            "bbox": d["bbox"],
            "class_name": d.get("class_name", "vehicle"),
            "confidence": d.get("confidence", 0.9),
        }
        for d in detections
    ]
    tracker = get_tracker(camera_id)
    return tracker.update(det_list)
