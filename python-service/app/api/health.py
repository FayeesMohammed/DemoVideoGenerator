import shutil

import imageio_ffmpeg
from fastapi import APIRouter

from ..config import settings
from ..job_manager import job_manager
from ..services.redis_store import redis_store

router = APIRouter()


@router.get("/health")
async def health():
    ffmpeg_path = shutil.which("ffmpeg") or imageio_ffmpeg.get_ffmpeg_exe()
    return {
        "status": "ok",
        "active_narration_jobs": job_manager.active_count(),
        "redis_configured": redis_store.redis_enabled,
        "redis_connected": redis_store.ping() if redis_store.redis_enabled else False,
        "storage_configured": settings.storage_configured,
        "embedded_worker": settings.EMBEDDED_WORKER,
        "ffmpeg_available": bool(ffmpeg_path),
    }
