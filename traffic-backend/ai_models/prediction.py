"""
LSTM-based traffic flow prediction using GPS/historical count data.
Consumes time-series of counts or GPS-derived density per segment; outputs short-term forecast.
"""
import os
import csv
import time
from typing import Dict, List, Optional, Tuple, Any
import numpy as np

try:
    import torch
    import torch.nn as nn
except ImportError:
    torch = None
    nn = None

from . import config as cfg


class FlowLSTM(nn.Module if nn else object):
    """Small LSTM: input (seq_len, features) -> output (pred_len,) or (1,) for next step."""

    def __init__(
        self,
        input_size: int = 1,
        hidden_size: int = 64,
        num_layers: int = 2,
        output_size: int = 1,
        dropout: float = 0.1,
    ):
        if nn is None:
            return
        super().__init__()
        self.hidden_size = hidden_size
        self.num_layers = num_layers
        self.lstm = nn.LSTM(
            input_size,
            hidden_size,
            num_layers,
            batch_first=True,
            dropout=dropout if num_layers > 1 else 0,
        )
        self.fc = nn.Linear(hidden_size, output_size)

    def forward(self, x: "torch.Tensor") -> "torch.Tensor":
        # x: (batch, seq_len, input_size)
        out, _ = self.lstm(x)
        out = self.fc(out[:, -1, :])
        return out


_model: Optional[Any] = None
_device: Any = "cpu"


def _get_model():
    global _model, _device
    if _model is None and torch is not None:
        _device = cfg.DEVICE if hasattr(cfg, "DEVICE") else "cpu"
        _model = FlowLSTM(
            input_size=1,
            hidden_size=cfg.LSTM_HIDDEN,
            num_layers=2,
            output_size=1,
        ).to(_device)
        if os.path.isfile(cfg.LSTM_WEIGHTS_PATH):
            try:
                _model.load_state_dict(torch.load(cfg.LSTM_WEIGHTS_PATH, map_location=_device))
            except Exception:
                pass
        _model.eval()
    return _model


def _load_history_csv(path: str, segment_id: str, max_rows: int = 500) -> np.ndarray:
    """Load univariate series for segment from CSV. CSV columns: timestamp, segment_id, value."""
    out = []
    if not os.path.isfile(path):
        return np.array(out)
    with open(path, newline="", encoding="utf-8") as f:
        r = csv.reader(f)
        header = next(r, None)
        for row in r:
            if len(row) < 3:
                continue
            seg = row[1] if header and "segment" in str(header[1]).lower() else row[0]
            if seg != segment_id:
                continue
            try:
                out.append(float(row[2]))
            except (ValueError, IndexError):
                continue
    out = out[-max_rows:]
    return np.array(out, dtype=np.float32) if out else np.zeros(0, dtype=np.float32)


def predict_flow(
    segment_id: str,
    history: Optional[np.ndarray] = None,
    sequence_len: Optional[int] = None,
    pred_steps: int = 1,
) -> Dict[str, Any]:
    """
    Predict next traffic flow value(s) for a segment.
    history: (T,) array of past counts/density. If None, loads from cfg.HISTORY_CSV.
    Returns { "flow_prediction": [float,...], "congestion_forecast": float, "segment_id": str }.
    """
    seq_len = sequence_len or cfg.LSTM_SEQUENCE_LEN
    if history is None:
        history = _load_history_csv(cfg.HISTORY_CSV, segment_id, max_rows=seq_len * 2)
    if history.size < seq_len:
        # Pad or return zeros
        pad = np.zeros(seq_len - history.size, dtype=np.float32)
        history = np.concatenate([pad, history])
    series = history[-seq_len:].reshape(1, seq_len, 1)

    model = _get_model()
    if model is None:
        return {
            "flow_prediction": [float(history[-1])] * pred_steps,
            "congestion_forecast": float(np.clip(history[-1], 0, 1)),
            "segment_id": segment_id,
            "model_used": False,
        }

    with torch.no_grad():
        x = torch.from_numpy(series).float().to(_device)
        out = model(x)
        pred = out.cpu().numpy().flatten()
    pred = np.clip(pred, 0, None)
    congestion = float(np.clip(pred[0], 0, 1)) if pred.size else 0.0
    return {
        "flow_prediction": pred.tolist()[:pred_steps],
        "congestion_forecast": congestion,
        "segment_id": segment_id,
        "model_used": True,
        "model_trained": os.path.isfile(cfg.LSTM_WEIGHTS_PATH),
    }


def append_gps_or_count_to_history(
    segment_id: str,
    value: float,
    history_path: Optional[str] = None,
) -> None:
    """Append one value to CSV for later use by LSTM."""
    path = history_path or cfg.HISTORY_CSV
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    exists = os.path.isfile(path)
    with open(path, "a", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        if not exists:
            w.writerow(["timestamp", "segment_id", "value"])
        w.writerow([time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), segment_id, value])
