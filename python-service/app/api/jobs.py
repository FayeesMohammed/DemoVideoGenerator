import hmac
import time
import uuid
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, Header, HTTPException
from pydantic import BaseModel

from ..config import settings
from ..models import VideoJobStatus
from ..services.gemini_agent import generate_demo_plan
from ..services.redis_store import redis_store
from ..services.video_recorder import validate_public_url
from ..workers.video_worker import (
    dispatch_refine_job,
    dispatch_report_analysis_job,
    dispatch_video_job,
)

router = APIRouter()


def verify_service_secret(
    authorization: Optional[str] = Header(default=None),
    x_service_secret: Optional[str] = Header(default=None),
) -> None:
    configured = settings.PYTHON_BACKEND_SECRET
    if not configured:
        return
    token = x_service_secret or ""
    if authorization and authorization.lower().startswith("bearer "):
        token = authorization[7:].strip()
    if not hmac.compare_digest(token, configured):
        raise HTTPException(status_code=401, detail="Unauthorized service request.")


class CreateVideoJobRequest(BaseModel):
    url: str
    mode: str = "script"
    instructions: Optional[str] = None
    content: Optional[str] = None
    segments: Optional[List[Dict[str, Any]]] = None
    raw_script: Optional[str] = None
    voice: str = "en-US-GuyNeural"
    speaking_speed: float = 1.0
    tts_provider: str = "edge"
    elevenlabs_voice_id: Optional[str] = None
    include_audio: Optional[bool] = True
    report_job_id: Optional[str] = None
    demo_plan: Optional[Dict[str, Any]] = None


class CreateReportJobRequest(BaseModel):
    url: str
    report_content: str


class ConfirmReportRequest(BaseModel):
    decision: str


class CreateRefineJobRequest(BaseModel):
    video_url: str
    actions: List[Dict[str, Any]] = []


@router.post("/api/refine-jobs", dependencies=[Depends(verify_service_secret)])
async def create_refine_job(req: CreateRefineJobRequest):
    if not req.video_url:
        raise HTTPException(status_code=400, detail="video_url is required.")
    job_id = uuid.uuid4().hex
    redis_store.save_job(
        job_id,
        {
            "job_id": job_id,
            "kind": "refine",
            "status": VideoJobStatus.QUEUED.value,
            "stage": VideoJobStatus.QUEUED.value,
            "progress": 0.0,
            "message": "Queued for refinement...",
            "cancelled": False,
            "created_at": time.time(),
        },
    )
    dispatch_refine_job(job_id, req.video_url, req.actions)
    return {"success": True, "job_id": job_id, "status": VideoJobStatus.QUEUED.value}


@router.post("/api/video-jobs", dependencies=[Depends(verify_service_secret)])
async def create_video_job(req: CreateVideoJobRequest):
    payload = req.model_dump()
    safe_url = ""
    if req.url:
        try:
            safe_url = validate_public_url(req.url)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    if req.mode == "report" and req.report_job_id:
        report_job = redis_store.get_job(req.report_job_id)
        if not report_job:
            raise HTTPException(status_code=404, detail="Report analysis job not found.")
        if not safe_url:
            safe_url = report_job.get("website_url") or ""
        if not safe_url:
            raise HTTPException(status_code=400, detail="Website URL missing from report job.")
        analysis = report_job.get("report_analysis") or {}
        verifications = report_job.get("verification_results") or []
        demo_plan = req.demo_plan or report_job.get("demo_plan")
        if not demo_plan:
            demo_plan = await generate_demo_plan(
                analysis.get("functionalities") or [],
                verifications,
                safe_url,
            )
        verified_ids = {
            v["functionalityId"] for v in verifications if v.get("status") == "present"
        }
        payload["demo_plan"] = demo_plan
        payload["verified_functionalities"] = [
            f for f in (analysis.get("functionalities") or []) if f.get("id") in verified_ids
        ]
        payload["report_summary"] = analysis.get("summary") or ""
        payload["technologies"] = analysis.get("technologies") or []
    elif not safe_url:
        raise HTTPException(status_code=400, detail="Website URL is required.")

    payload["url"] = safe_url

    job_id = uuid.uuid4().hex
    redis_store.save_job(
        job_id,
        {
            "job_id": job_id,
            "kind": "video",
            "status": VideoJobStatus.QUEUED.value,
            "stage": VideoJobStatus.QUEUED.value,
            "progress": 0.0,
            "message": "Queued for processing...",
            "cancelled": False,
            "created_at": time.time(),
        },
    )
    dispatch_video_job(job_id, payload)
    return {"success": True, "job_id": job_id, "status": VideoJobStatus.QUEUED.value}


@router.post("/api/report-jobs", dependencies=[Depends(verify_service_secret)])
async def create_report_job(req: CreateReportJobRequest):
    try:
        safe_url = validate_public_url(req.url)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))

    if not req.report_content.strip():
        raise HTTPException(status_code=400, detail="report_content cannot be empty.")

    job_id = uuid.uuid4().hex
    redis_store.save_job(
        job_id,
        {
            "job_id": job_id,
            "kind": "report_analysis",
            "website_url": safe_url,
            "status": VideoJobStatus.QUEUED.value,
            "stage": VideoJobStatus.QUEUED.value,
            "progress": 0.0,
            "message": "Queued for report analysis...",
            "cancelled": False,
            "created_at": time.time(),
        },
    )
    dispatch_report_analysis_job(job_id, safe_url, req.report_content)
    return {"success": True, "job_id": job_id, "status": VideoJobStatus.QUEUED.value}


@router.post("/api/video-jobs/{job_id}/confirm", dependencies=[Depends(verify_service_secret)])
async def confirm_report_job(job_id: str, req: ConfirmReportRequest):
    job = redis_store.get_job(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Report job not found.")

    if req.decision == "stop":
        redis_store.update_job(
            job_id,
            status=VideoJobStatus.CANCELLED.value,
            stage=VideoJobStatus.CANCELLED.value,
            cancelled=True,
            message="Video generation stopped by user.",
        )
        return {"success": True, "job_id": job_id, "decision": "stop", "status": "cancelled"}

    if req.decision != "continue":
        raise HTTPException(status_code=400, detail="decision must be 'continue' or 'stop'.")

    analysis = job.get("report_analysis") or {}
    verifications = job.get("verification_results") or []
    demo_plan = await generate_demo_plan(
        analysis.get("functionalities") or [],
        verifications,
        job.get("website_url") or "",
    )
    redis_store.update_job(job_id, demo_plan=demo_plan)
    return {"success": True, "job_id": job_id, "decision": "continue", "demo_plan": demo_plan}
