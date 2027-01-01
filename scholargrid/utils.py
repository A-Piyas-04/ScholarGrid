"""Shared helpers: logging, seeding, JSON IO, cosine math."""
from __future__ import annotations

import json
import logging
import os
import random
import time
from contextlib import contextmanager
from typing import Any, Dict, Iterator

import numpy as np

_LOG_FORMAT = "%(asctime)s | %(levelname)-7s | %(name)s | %(message)s"
_ROOT = "scholargrid"


class JsonFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        payload = {
            "ts": self.formatTime(record, "%Y-%m-%dT%H:%M:%S"),
            "level": record.levelname,
            "logger": record.name,
            "msg": record.getMessage(),
        }
        extra = getattr(record, "fields", None)
        if isinstance(extra, dict):
            payload.update(extra)
        if record.exc_info:
            payload["exc"] = self.formatException(record.exc_info)
        return json.dumps(payload, default=str)


def _root_logger() -> logging.Logger:
    root = logging.getLogger(_ROOT)
    if not root.handlers:
        from .redact import SecretFilter

        handler = logging.StreamHandler()
        handler.setFormatter(logging.Formatter(_LOG_FORMAT, datefmt="%H:%M:%S"))
        handler.addFilter(SecretFilter())          # never log API keys, project tokens or DB passwords
        root.addHandler(handler)
        root.setLevel(logging.INFO)
        root.propagate = False
    return root


def get_logger(name: str) -> logging.Logger:
    _root_logger()
    return logging.getLogger(f"{_ROOT}.{name}")


def configure_logging(json_logs: bool = False) -> None:
    root = _root_logger()
    fmt: logging.Formatter = (JsonFormatter() if json_logs
                              else logging.Formatter(_LOG_FORMAT, datefmt="%H:%M:%S"))
    for handler in root.handlers:
        handler.setFormatter(fmt)


@contextmanager
def stage_timer(name: str, timings: Dict[str, Dict], **fields: Any) -> Iterator[Dict]:
    """Time a pipeline stage and log a structured completion record."""
    log = get_logger("pipeline")
    info: Dict[str, Any] = dict(fields)
    t0 = time.time()
    log.info("stage %s: start", name, extra={"fields": {"stage": name, "event": "start"}})
    yield info
    info["seconds"] = round(time.time() - t0, 2)
    timings[name] = info
    log.info("stage %s: done in %.1fs %s", name, info["seconds"],
             {k: v for k, v in info.items() if k != "seconds"},
             extra={"fields": {"stage": name, "event": "done", **info}})


def set_seed(seed: int) -> None:
    random.seed(seed)
    np.random.seed(seed)
    os.environ["PYTHONHASHSEED"] = str(seed)


def ensure_dir(path: str) -> str:
    os.makedirs(path, exist_ok=True)
    return path


def save_json(obj: Any, path: str) -> None:
    """Atomic write. The temp name is unique per writer, and the final rename is retried briefly because on
    Windows a concurrent reader (or another writer of the same path) can hold the target open."""
    import threading
    import time
    import uuid

    ensure_dir(os.path.dirname(path))
    tmp = f"{path}.{os.getpid()}.{threading.get_ident()}.{uuid.uuid4().hex[:6]}.tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(obj, fh, indent=2, ensure_ascii=False, default=_json_default)
    for attempt in range(6):
        try:
            os.replace(tmp, path)
            return
        except PermissionError:
            if attempt == 5:
                try:
                    os.remove(tmp)
                finally:
                    raise
            time.sleep(0.05 * (attempt + 1))


def load_json(path: str) -> Any:
    with open(path, encoding="utf-8") as fh:
        return json.load(fh)


def _json_default(obj: Any) -> Any:
    if isinstance(obj, (np.integer,)):
        return int(obj)
    if isinstance(obj, (np.floating,)):
        return float(obj)
    if isinstance(obj, (np.bool_,)):
        return bool(obj)
    if isinstance(obj, np.ndarray):
        return obj.tolist()
    if hasattr(obj, "isoformat"):
        return obj.isoformat()
    raise TypeError(f"Not JSON serialisable: {type(obj)}")


def l2_normalize(mat: np.ndarray) -> np.ndarray:
    mat = np.asarray(mat, dtype=np.float32)
    norms = np.linalg.norm(mat, axis=1, keepdims=True)
    norms[norms == 0] = 1.0
    return mat / norms


def cosine_topk(query_vec: np.ndarray, matrix: np.ndarray, k: int) -> tuple[np.ndarray, np.ndarray]:
    """Return (indices, scores) of the top-k rows in ``matrix`` by cosine
    similarity. Both inputs are assumed L2-normalised, so cosine == dot."""
    sims = np.asarray(matrix @ query_vec, dtype=np.float32)
    k = min(k, sims.shape[0])
    if k <= 0:
        return np.array([], dtype=np.int64), np.array([], dtype=np.float32)
    idx = np.argpartition(-sims, k - 1)[:k]
    idx = idx[np.argsort(-sims[idx])]
    return idx, sims[idx]


def similarities(matrix: np.ndarray, vec: np.ndarray, chunk: int = 16384) -> np.ndarray:
    """``matrix @ vec`` as float32. float16 matrices are converted in chunks on a few threads, because
    numpy multiplies half precision one number at a time."""
    v = np.asarray(vec, dtype=np.float32)
    if matrix.dtype == np.float32 or len(matrix) <= chunk:
        return np.asarray(np.asarray(matrix, dtype=np.float32) @ v, dtype=np.float32)
    from concurrent.futures import ThreadPoolExecutor

    out = np.empty(len(matrix), dtype=np.float32)

    def part(s: int) -> None:
        out[s:s + chunk] = np.asarray(matrix[s:s + chunk], dtype=np.float32) @ v

    with ThreadPoolExecutor(4) as pool:
        list(pool.map(part, range(0, len(matrix), chunk)))
    return out


def replace_file(tmp: str, path: str, wait_s: float = 60.0) -> None:
    """``os.replace`` that waits while Windows (usually the virus scanner) still holds a large new file."""
    deadline = time.monotonic() + wait_s
    while True:
        try:
            os.replace(tmp, path)
            return
        except PermissionError:
            if time.monotonic() > deadline:
                raise
            time.sleep(0.25)
