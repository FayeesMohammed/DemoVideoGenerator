import os
from contextlib import asynccontextmanager
from typing import Optional

import httpx
from fastapi import BackgroundTasks, Depends, FastAPI, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse

from .api.health import router as health_router
from .api.jobs import router as video_jobs_router, verify_service_secret
from .config import settings
from .job_manager import MediaJob, job_manager
from .models import JobResultResponse, JobStage, JobStatusResponse
from .pipeline import process_narration_job
from .script_parser import parse_script_text
from .services.redis_store import redis_store
from .workers.video_worker import start_embedded_worker_if_needed

MAX_UPLOAD_BYTES = settings.MAX_UPLOAD_BYTES
ALLOWED_VIDEO_EXTS = {".webm", ".mp4", ".mov", ".mkv"}


@asynccontextmanager
async def lifespan(_app: FastAPI):
    start_embedded_worker_if_needed()
    yield


app = FastAPI(
    title="AutoDemo.ai Remote Python Backend",
    version="2.0.0",
    lifespan=lifespan,
)
app.include_router(health_router)
app.include_router(video_jobs_router)


async def _run_job_background(
    job: MediaJob,
    script_text: str,
    voice: str,
    speaking_speed: float,
    tts_provider: str,
    elevenlabs_voice_id: Optional[str],
    video_path: Optional[str],
) -> None:
    try:
        job.status = "processing"
        job_manager.update_progress(
            job.job_id, JobStage.PARSING, "Parsing timestamped script...", 5.0
        )
        segments = parse_script_text(script_text)

        await process_narration_job(
            job=job,
            segments=segments,
            voice=voice,
            speaking_speed=speaking_speed,
            tts_provider=tts_provider,
            elevenlabs_voice_id=elevenlabs_voice_id,
            video_path=video_path,
            progress_cb=lambda stage, msg, pct: job_manager.update_progress(
                job.job_id, stage, msg, pct
            ),
        )
        if not job.cancelled:
            job.status = "completed"
    except Exception as exc:
        if job.cancelled:
            job.status = "cancelled"
            job.stage = JobStage.CANCELLED
        else:
            job.status = "failed"
            job.stage = JobStage.FAILED
            job.error = str(exc)
            job.message = f"Failed: {exc}"


@app.post("/api/jobs", dependencies=[Depends(verify_service_secret)])
async def create_media_job(
    background_tasks: BackgroundTasks,
    script_text: str = Form(...),
    voice: str = Form("en-US-GuyNeural"),
    speaking_speed: float = Form(1.0),
    tts_provider: str = Form("edge"),
    elevenlabs_voice_id: Optional[str] = Form(None),
    video_url: Optional[str] = Form(None),
    requested_job_id: Optional[str] = Form(None),
    video_file: Optional[UploadFile] = File(None),
):
    if not script_text or not script_text.strip():
        raise HTTPException(status_code=400, detail="script_text cannot be empty.")

    try:
        parse_script_text(script_text)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))

    try:
        job = job_manager.create_job(requested_job_id)
    except RuntimeError as exc:
        raise HTTPException(status_code=429, detail=str(exc))

    local_video_path: Optional[str] = None

    if video_file and video_file.filename:
        ext = os.path.splitext(os.path.basename(video_file.filename))[1].lower()
        if ext not in ALLOWED_VIDEO_EXTS:
            job_manager.cleanup_job(job.job_id)
            raise HTTPException(
                status_code=400,
                detail=f"Unsupported video format '{ext}'. Allowed: {', '.join(sorted(ALLOWED_VIDEO_EXTS))}",
            )
        local_video_path = os.path.join(job.input_dir, f"browser-recording{ext}")
        total_bytes = 0
        with open(local_video_path, "wb") as out_f:
            while chunk := await video_file.read(1024 * 1024):
                total_bytes += len(chunk)
                if total_bytes > MAX_UPLOAD_BYTES:
                    job_manager.cleanup_job(job.job_id)
                    raise HTTPException(
                        status_code=413, detail="Uploaded video exceeds maximum allowed size."
                    )
                out_f.write(chunk)
    elif video_url:
        if not (video_url.startswith("https://") or video_url.startswith("http://")):
            job_manager.cleanup_job(job.job_id)
            raise HTTPException(status_code=400, detail="Invalid remote video_url.")
        local_video_path = os.path.join(job.input_dir, "browser-recording.webm")
        async with httpx.AsyncClient(timeout=60.0) as client:
            resp = await client.get(video_url)
            if resp.status_code != 200:
                job_manager.cleanup_job(job.job_id)
                raise HTTPException(
                    status_code=400,
                    detail=f"Failed to download remote video ({resp.status_code}).",
                )
            with open(local_video_path, "wb") as out_f:
                out_f.write(resp.content)

    background_tasks.add_task(
        _run_job_background,
        job,
        script_text,
        voice,
        max(0.5, min(2.0, speaking_speed)),
        tts_provider,
        elevenlabs_voice_id,
        local_video_path,
    )

    return {
        "success": True,
        "job_id": job.job_id,
        "status": job.status,
        "stage": job.stage,
    }


@app.get(
    "/api/jobs/{job_id}",
    response_model=JobStatusResponse,
    dependencies=[Depends(verify_service_secret)],
)
async def get_job_status(job_id: str):
    # Check Redis-backed video/report jobs first, then in-memory narration jobs
    rjob = redis_store.get_job(job_id)
    if rjob:
        return JobStatusResponse(
            job_id=job_id,
            status=rjob.get("status", "queued"),
            stage=rjob.get("stage", "queued"),
            progress=float(rjob.get("progress", 0.0)),
            message=rjob.get("message", ""),
            current_action=rjob.get("current_action"),
            completed_actions=rjob.get("completed_actions") or [],
            segments=rjob.get("segments") or [],
            final_video_url=rjob.get("final_video_url"),
            error=rjob.get("error"),
        )

    job = job_manager.get_job(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Job not found.")

    return JobStatusResponse(
        job_id=job.job_id,
        status=job.status,
        stage=job.stage,
        progress=job.progress,
        message=job.message,
        segments=job.segments,
        master_audio_url=(
            f"/api/jobs/{job.job_id}/media/audio/master-voiceover.wav"
            if job.master_audio_path
            else None
        ),
        final_video_url=(
            f"/api/jobs/{job.job_id}/media/output/final-video.mp4"
            if job.final_video_path
            else None
        ),
        error=job.error,
    )


@app.get(
    "/api/jobs/{job_id}/result",
    response_model=JobResultResponse,
    dependencies=[Depends(verify_service_secret)],
)
async def get_job_result(job_id: str):
    rjob = redis_store.get_job(job_id)
    if rjob:
        if rjob.get("status") != "completed":
            raise HTTPException(
                status_code=409,
                detail=f"Job is not completed (current status: {rjob.get('status')}).",
            )
        return JobResultResponse(
            job_id=job_id,
            success=True,
            final_video_url=rjob.get("final_video_url"),
            segments=rjob.get("segments") or [],
            actions=rjob.get("actions") or [],
            demo_plan=rjob.get("demo_plan"),
            generated_speech_script=rjob.get("generated_speech_script"),
            feature_coverage=rjob.get("feature_coverage") or [],
            scene_results=rjob.get("scene_results") or [],
            report_analysis=rjob.get("report_analysis"),
            verification_results=rjob.get("verification_results") or [],
            missing_functionalities=rjob.get("missing_functionalities") or [],
            unverified_functionalities=rjob.get("unverified_functionalities") or [],
            requires_confirmation=bool(rjob.get("requires_confirmation")),
        )

    job = job_manager.get_job(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Job not found.")
    if job.status != "completed":
        raise HTTPException(
            status_code=409, detail=f"Job is not completed (current status: {job.status})."
        )

    return JobResultResponse(
        job_id=job.job_id,
        success=True,
        final_video_url=(
            f"/api/jobs/{job.job_id}/media/output/final-video.mp4"
            if job.final_video_path
            else None
        ),
        master_audio_url=(
            f"/api/jobs/{job.job_id}/media/audio/master-voiceover.wav"
            if job.master_audio_path
            else None
        ),
        segments=job.segments,
        total_audio_duration=job.total_audio_duration,
        final_video_duration=job.final_video_duration,
    )


@app.post(
    "/api/jobs/{job_id}/cancel",
    dependencies=[Depends(verify_service_secret)],
)
async def cancel_media_job(job_id: str):
    rjob = redis_store.get_job(job_id)
    if rjob:
        redis_store.update_job(
            job_id,
            cancelled=True,
            status="cancelled",
            stage="cancelled",
            message="Job cancelled by user.",
        )
        return {"success": True, "job_id": job_id, "status": "cancelled"}

    job = job_manager.cancel_job(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Job not found.")
    return {"success": True, "job_id": job.job_id, "status": job.status}


@app.get(
    "/api/jobs/{job_id}/media/{kind}/{filename}",
    dependencies=[Depends(verify_service_secret)],
)
async def download_job_media(job_id: str, kind: str, filename: str):
    job = job_manager.get_job(job_id)
    if job:
        dir_map = {"speech": job.speech_dir, "audio": job.audio_dir, "output": job.output_dir}
        base_dir = dir_map.get(kind)
    else:
        base_dir = os.path.abspath(os.path.join(settings.MEDIA_JOBS_DIR, job_id, kind))
        if kind not in ("speech", "audio", "output") or not os.path.exists(base_dir):
            base_dir = None

    if not base_dir:
        raise HTTPException(status_code=404, detail="Job or media folder not found.")

    safe_name = os.path.basename(filename)
    if safe_name != filename or ".." in safe_name:
        raise HTTPException(status_code=400, detail="Invalid filename.")

    target_path = os.path.abspath(os.path.join(base_dir, safe_name))
    if not target_path.startswith(os.path.abspath(base_dir) + os.sep):
        raise HTTPException(status_code=400, detail="Path traversal rejected.")

    if not os.path.exists(target_path):
        raise HTTPException(status_code=404, detail="Media file not found.")

    media_type = "application/octet-stream"
    if safe_name.endswith(".mp4"):
        media_type = "video/mp4"
    elif safe_name.endswith(".wav"):
        media_type = "audio/wav"
    elif safe_name.endswith(".mp3"):
        media_type = "audio/mpeg"

    return FileResponse(target_path, media_type=media_type, filename=safe_name)
