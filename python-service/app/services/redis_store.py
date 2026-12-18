import json
import os
import time
from typing import Any, Dict, List, Optional

import redis
from rq import Queue

from ..config import settings

JOB_KEY_PREFIX = "autodemo:job:"
JOB_TTL_SECONDS = 7 * 24 * 3600


class RedisJobStore:
    """Persistent Redis-backed job state & RQ queue store with local JSON fallback for dev."""

    def __init__(self) -> None:
        self._redis: Optional[redis.Redis] = None
        self._queue: Optional[Queue] = None
        if settings.REDIS_URL:
            self._redis = redis.from_url(settings.REDIS_URL, decode_responses=True)
            # RQ requires binary connection (decode_responses=False)
            rq_conn = redis.from_url(settings.REDIS_URL, decode_responses=False)
            self._queue = Queue(settings.QUEUE_NAME, connection=rq_conn, default_timeout=600)

        os.makedirs(settings.MEDIA_JOBS_DIR, exist_ok=True)

    @property
    def redis_enabled(self) -> bool:
        return self._redis is not None

    def ping(self) -> bool:
        if not self._redis:
            return False
        try:
            return bool(self._redis.ping())
        except Exception:
            return False

    def _fallback_path(self, job_id: str) -> str:
        return os.path.join(settings.MEDIA_JOBS_DIR, f"{job_id}.state.json")

    def save_job(self, job_id: str, data: Dict[str, Any]) -> None:
        data["updated_at"] = time.time()
        payload = json.dumps(data)
        if self._redis:
            self._redis.setex(f"{JOB_KEY_PREFIX}{job_id}", JOB_TTL_SECONDS, payload)
        else:
            with open(self._fallback_path(job_id), "w", encoding="utf-8") as f:
                f.write(payload)

    def get_job(self, job_id: str) -> Optional[Dict[str, Any]]:
        if self._redis:
            raw = self._redis.get(f"{JOB_KEY_PREFIX}{job_id}")
            return json.loads(raw) if raw else None
        p = self._fallback_path(job_id)
        if not os.path.exists(p):
            return None
        try:
            with open(p, "r", encoding="utf-8") as f:
                return json.load(f)
        except Exception:
            return None

    def update_job(self, job_id: str, **fields: Any) -> Optional[Dict[str, Any]]:
        job = self.get_job(job_id)
        if not job:
            return None
        job.update(fields)
        self.save_job(job_id, job)
        return job

    def append_completed_action(self, job_id: str, action_label: str) -> None:
        job = self.get_job(job_id)
        if not job:
            return
        completed: List[str] = job.get("completed_actions") or []
        completed.append(action_label)
        job["completed_actions"] = completed
        self.save_job(job_id, job)

    def is_cancelled(self, job_id: str) -> bool:
        job = self.get_job(job_id)
        return bool(job and (job.get("cancelled") or job.get("status") == "cancelled"))

    def enqueue(self, func_path: str, *args: Any, **kwargs: Any) -> Optional[str]:
        if self._queue:
            rq_job = self._queue.enqueue(func_path, *args, **kwargs)
            return rq_job.id
        return None


redis_store = RedisJobStore()
