import os
import re
import shutil
import tempfile
import uuid
from dataclasses import dataclass, field
from typing import Dict, List, Optional

from .models import JobStage, SegmentMetadata

JOBS_ROOT = os.environ.get(
    "MEDIA_JOBS_DIR", os.path.join(tempfile.gettempdir(), "autodemo-media-jobs")
)
MAX_CONCURRENT_JOBS = int(os.environ.get("MAX_CONCURRENT_JOBS", "4"))

JOB_ID_PATTERN = re.compile(r"^[a-zA-Z0-9_-]{8,64}$")


@dataclass
class MediaJob:
    job_id: str
    job_dir: str
    input_dir: str
    speech_dir: str
    audio_dir: str
    output_dir: str
    status: str = "queued"
    stage: JobStage = JobStage.PREPARING
    progress: float = 0.0
    message: str = "Preparing narration..."
    cancelled: bool = False
    error: Optional[str] = None
    segments: List[SegmentMetadata] = field(default_factory=list)
    master_audio_path: Optional[str] = None
    final_video_path: Optional[str] = None
    total_audio_duration: float = 0.0
    final_video_duration: float = 0.0


class JobManager:
    def __init__(self) -> None:
        os.makedirs(JOBS_ROOT, exist_ok=True)
        self._jobs: Dict[str, MediaJob] = {}

    def active_count(self) -> int:
        return sum(
            1
            for j in self._jobs.values()
            if j.status in ("queued", "processing") and not j.cancelled
        )

    def create_job(self, requested_job_id: Optional[str] = None) -> MediaJob:
        if self.active_count() >= MAX_CONCURRENT_JOBS:
            raise RuntimeError(
                "Maximum concurrent media processing jobs reached. Please retry shortly."
            )

        if requested_job_id and JOB_ID_PATTERN.match(requested_job_id):
            job_id = requested_job_id
        else:
            job_id = uuid.uuid4().hex

        job_dir = os.path.abspath(os.path.join(JOBS_ROOT, job_id))
        input_dir = os.path.join(job_dir, "input")
        speech_dir = os.path.join(job_dir, "speech")
        audio_dir = os.path.join(job_dir, "audio")
        output_dir = os.path.join(job_dir, "output")

        for d in (input_dir, speech_dir, audio_dir, output_dir):
            os.makedirs(d, exist_ok=True)

        job = MediaJob(
            job_id=job_id,
            job_dir=job_dir,
            input_dir=input_dir,
            speech_dir=speech_dir,
            audio_dir=audio_dir,
            output_dir=output_dir,
        )
        self._jobs[job_id] = job
        return job

    def get_job(self, job_id: str) -> Optional[MediaJob]:
        if not JOB_ID_PATTERN.match(job_id):
            return None
        return self._jobs.get(job_id)

    def update_progress(
        self,
        job_id: str,
        stage: JobStage,
        message: str,
        progress: float,
    ) -> None:
        job = self._jobs.get(job_id)
        if not job:
            return
        job.stage = stage
        job.message = message
        job.progress = round(max(0.0, min(100.0, progress)), 1)

    def cancel_job(self, job_id: str) -> Optional[MediaJob]:
        job = self.get_job(job_id)
        if not job:
            return None
        job.cancelled = True
        job.status = "cancelled"
        job.stage = JobStage.CANCELLED
        job.message = "Narration processing cancelled by user."
        return job

    def cleanup_job(self, job_id: str) -> None:
        job = self._jobs.get(job_id)
        if job and os.path.exists(job.job_dir):
            shutil.rmtree(job.job_dir, ignore_errors=True)


job_manager = JobManager()
