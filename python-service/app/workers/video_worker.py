import asyncio
import os
import shutil
import threading
import time
from typing import Any, Dict, List, Optional

from ..config import settings
from ..job_manager import MediaJob, job_manager
from ..models import JobStage, VideoJobStatus
from ..pipeline import process_narration_job
from ..script_parser import format_seconds, parse_script_text
from ..services.browser_automation import run_agentic_session, verify_functionalities
from ..services.gemini_agent import (
    analyze_functionality_report,
    generate_auto_speech_script,
)
from ..services.redis_store import redis_store
from ..services.storage import upload_video_to_storage
from ..services.video_refiner import edit_and_polish_video


def _job_dirs(job_id: str) -> Dict[str, str]:
    root = os.path.abspath(os.path.join(settings.MEDIA_JOBS_DIR, job_id))
    dirs = {
        "root": root,
        "input": os.path.join(root, "input"),
        "speech": os.path.join(root, "speech"),
        "audio": os.path.join(root, "audio"),
        "output": os.path.join(root, "output"),
    }
    for d in dirs.values():
        os.makedirs(d, exist_ok=True)
    return dirs


def _shift_segments_for_trim(
    segments: List[Dict[str, Any]], trim_offset: float
) -> List[Dict[str, Any]]:
    if not trim_offset or trim_offset <= 0:
        return segments
    cursor = 0.0
    shifted: List[Dict[str, Any]] = []
    for seg in segments:
        dur = max(1.5, float(seg["endTime"]) - float(seg["startTime"]))
        s = max(cursor, float(seg["startTime"]) - trim_offset)
        e = max(s + dur, float(seg["endTime"]) - trim_offset)
        cursor = e
        shifted.append({**seg, "startTime": round(s, 2), "endTime": round(e, 2)})
    return shifted


def _reconcile_narration(
    auto_segments: List[Dict[str, Any]], actions_taken: List[Dict[str, Any]]
) -> Dict[str, Any]:
    stats: Dict[str, Dict[str, Any]] = {}
    for act in actions_taken:
        key = act.get("segmentId") or act.get("functionalityId") or ""
        if not key:
            continue
        entry = stats.setdefault(key, {"ok": 0, "fail": 0, "first_sec": None})
        if act.get("success") is not False:
            entry["ok"] += 1
            sec = float(act.get("timestamp", 0)) / 1000.0
            if entry["first_sec"] is None or sec < entry["first_sec"]:
                entry["first_sec"] = sec
        else:
            entry["fail"] += 1

    final_segs: List[Dict[str, Any]] = []
    cursor = 0.0
    for seg in auto_segments:
        if seg.get("kind") == "step":
            st = (
                stats.get(seg["id"])
                or stats.get(seg.get("stepId") or "")
                or stats.get(seg.get("functionalityId") or "")
            )
            if st and st["ok"] == 0 and st["fail"] > 0:
                continue
            start = (
                max(cursor, float(int(st["first_sec"])))
                if st and st["first_sec"] is not None
                else cursor
            )
        else:
            start = cursor

        dur = max(2.0, float(int(seg.get("estimatedDurationSec", 3)) + 1))
        end = start + dur
        final_segs.append(
            {
                "id": seg["id"],
                "startTime": start,
                "endTime": end,
                "text": seg["text"],
                "functionality": seg.get("feature"),
            }
        )
        cursor = end

    lines = []
    for s in final_segs:
        header = f"{format_seconds(s['startTime'])} - {format_seconds(s['endTime'])}"
        tag = f"\n[Functionality: {s['functionality']}]" if s.get("functionality") else ""
        lines.append(f"{header}{tag}\n{s['text']}")
    return {"segments": final_segs, "script_text": "\n\n".join(lines)}


async def _run_video_job_async(job_id: str, payload: Dict[str, Any]) -> None:
    job = redis_store.get_job(job_id)
    if not job:
        return
    dirs = _job_dirs(job_id)
    mode = payload.get("mode", "script")
    url = payload["url"]

    try:
        if redis_store.is_cancelled(job_id):
            return

        redis_store.update_job(
            job_id,
            status=VideoJobStatus.ANALYZING.value,
            stage=VideoJobStatus.ANALYZING.value,
            progress=12.0,
            message="Preparing demonstration and inspecting website...",
        )

        demo_plan = payload.get("demo_plan")
        speech_segments = payload.get("segments")
        instructions = payload.get("instructions") or payload.get("content") or ""
        auto_segments: List[Dict[str, Any]] = []
        target_dur: Optional[float] = None

        if mode == "report" and demo_plan:
            auto_segments = await generate_auto_speech_script(
                website_url=url,
                demo_plan=demo_plan,
                verified_functionalities=payload.get("verified_functionalities") or [],
                report_summary=payload.get("report_summary") or "",
                technologies=payload.get("technologies") or [],
                speaking_speed=float(payload.get("speaking_speed") or 1.0),
            )
            cursor = 1.5
            for s_idx, step in enumerate(demo_plan.get("steps") or []):
                matched = next(
                    (s for s in auto_segments if s.get("stepId") == step.get("id")), None
                )
                seg_dur = matched["estimatedDurationSec"] if matched else 3.0
                for a_idx, act in enumerate(step.get("actions") or []):
                    act["segmentId"] = matched["id"] if matched else step.get("id")
                    if a_idx == 0:
                        act["targetStartTime"] = round(cursor, 1)
                cursor += max(2.5, seg_dur)
            target_dur = cursor + 2.5
        elif mode == "speech" and speech_segments:
            target_dur = max(
                [float(s.get("endTime", 5)) for s in speech_segments] + [5.0]
            )

        redis_store.update_job(
            job_id,
            status=VideoJobStatus.RECORDING.value,
            stage=VideoJobStatus.RECORDING.value,
            progress=30.0,
            message="Launching Chromium and recording demonstration...",
        )

        def _on_progress(msg: str, current_action: Optional[str]) -> None:
            redis_store.update_job(
                job_id,
                message=msg,
                current_action=current_action,
            )

        rec = await run_agentic_session(
            url=url,
            job_dir=dirs["root"],
            instructions=instructions,
            demo_plan=demo_plan,
            speech_segments=speech_segments,
            target_total_duration=target_dur,
            is_cancelled_cb=lambda: redis_store.is_cancelled(job_id),
            on_progress=_on_progress,
        )

        raw_video_path = rec.get("raw_video_path") or ""
        if not raw_video_path or not os.path.exists(raw_video_path):
            raise RuntimeError("Playwright failed to save raw recording.")

        redis_store.update_job(
            job_id,
            status=VideoJobStatus.REFINING.value,
            stage=VideoJobStatus.REFINING.value,
            progress=65.0,
            message="Polishing video with FFmpeg...",
        )

        polished_path = os.path.join(dirs["output"], "polished.mp4")
        edited = edit_and_polish_video(
            input_path=raw_video_path,
            output_path=polished_path,
            actions=rec["actions_taken"],
        )

        final_output_path = edited["output_path"]
        generated_speech_script: Optional[str] = None
        segments_out: List[Dict[str, Any]] = speech_segments or []

        include_audio = payload.get("include_audio", True)
        if mode == "report":
            reconciled = _reconcile_narration(auto_segments, rec["actions_taken"])
            segments_out = _shift_segments_for_trim(
                reconciled["segments"], edited["trim_offset_seconds"]
            )
            generated_speech_script = "\n\n".join(
                f"{format_seconds(s['startTime'])} - {format_seconds(s['endTime'])}\n{s['text']}"
                for s in segments_out
            )
        elif mode == "speech" and speech_segments:
            segments_out = _shift_segments_for_trim(
                speech_segments, edited["trim_offset_seconds"]
            )
            generated_speech_script = "\n\n".join(
                f"{format_seconds(s['startTime'])} - {format_seconds(s['endTime'])}\n{s['text']}"
                for s in segments_out
            )

        need_tts = (mode == "speech" and bool(segments_out)) or (
            mode == "report" and include_audio is not False and bool(segments_out)
        )
        if need_tts and generated_speech_script:
            redis_store.update_job(
                job_id,
                progress=78.0,
                message="Generating narration audio and merging...",
            )
            mjob = MediaJob(
                job_id=job_id,
                job_dir=dirs["root"],
                input_dir=dirs["input"],
                speech_dir=dirs["speech"],
                audio_dir=dirs["audio"],
                output_dir=dirs["output"],
            )
            parsed_segs = parse_script_text(generated_speech_script)
            await process_narration_job(
                job=mjob,
                segments=parsed_segs,
                voice=payload.get("voice") or "en-US-GuyNeural",
                speaking_speed=float(payload.get("speaking_speed") or 1.0),
                tts_provider=payload.get("tts_provider") or "edge",
                elevenlabs_voice_id=payload.get("elevenlabs_voice_id"),
                video_path=edited["output_path"],
                progress_cb=lambda _st, msg, pct: redis_store.update_job(
                    job_id, message=msg, progress=round(78.0 + (pct * 0.14), 1)
                ),
            )
            if mjob.final_video_path and os.path.exists(mjob.final_video_path):
                final_output_path = mjob.final_video_path
        else:
            # Ensure canonical output filename exists in output_dir for fallback streaming
            canonical = os.path.join(dirs["output"], "final-video.mp4")
            if final_output_path != canonical:
                shutil.copy2(final_output_path, canonical)
                final_output_path = canonical

        redis_store.update_job(
            job_id,
            status=VideoJobStatus.UPLOADING.value,
            stage=VideoJobStatus.UPLOADING.value,
            progress=94.0,
            message="Uploading final video...",
        )

        object_key = f"videos/{job_id}/final-video.mp4"
        remote_url = upload_video_to_storage(final_output_path, object_key, "video/mp4")
        final_video_url = remote_url or f"/api/jobs/{job_id}/media/output/final-video.mp4"

        if remote_url:
            shutil.rmtree(dirs["input"], ignore_errors=True)
            shutil.rmtree(dirs["speech"], ignore_errors=True)
            shutil.rmtree(dirs["audio"], ignore_errors=True)
            shutil.rmtree(dirs["output"], ignore_errors=True)

        redis_store.update_job(
            job_id,
            status=VideoJobStatus.COMPLETED.value,
            stage=VideoJobStatus.COMPLETED.value,
            progress=100.0,
            message="Completed.",
            final_video_url=final_video_url,
            actions=edited["adjusted_actions"],
            demo_plan=demo_plan,
            generated_speech_script=generated_speech_script,
            segments=segments_out,
            feature_coverage=rec["feature_coverage"],
            scene_results=rec["scene_results"],
        )
    except Exception as exc:
        if redis_store.is_cancelled(job_id):
            redis_store.update_job(
                job_id,
                status=VideoJobStatus.CANCELLED.value,
                stage=VideoJobStatus.CANCELLED.value,
                message="Cancelled by user.",
            )
        else:
            redis_store.update_job(
                job_id,
                status=VideoJobStatus.FAILED.value,
                stage=VideoJobStatus.FAILED.value,
                error=str(exc),
                message=f"Failed: {exc}",
            )


async def _run_report_analysis_async(job_id: str, url: str, report_content: str) -> None:
    try:
        redis_store.update_job(
            job_id,
            status=VideoJobStatus.ANALYZING.value,
            stage=VideoJobStatus.ANALYZING.value,
            progress=25.0,
            message="Analyzing functionality report...",
        )
        analysis = await analyze_functionality_report(report_content, url)

        redis_store.update_job(
            job_id,
            progress=55.0,
            message="Inspecting website and verifying functionalities...",
            report_analysis=analysis,
        )
        verifications = await verify_functionalities(url, analysis["functionalities"])

        by_id = {v["functionalityId"]: v for v in verifications}
        for fn in analysis["functionalities"]:
            v = by_id.get(fn["id"])
            fn["verificationStatus"] = v["status"] if v else "unverified"
            fn["verificationEvidence"] = v["evidence"] if v else []

        missing = [v for v in verifications if v["status"] == "missing"]
        unverified = [v for v in verifications if v["status"] == "unverified"]

        redis_store.update_job(
            job_id,
            status=VideoJobStatus.COMPLETED.value,
            stage=VideoJobStatus.COMPLETED.value,
            progress=100.0,
            message="Report analysis complete.",
            report_analysis=analysis,
            verification_results=verifications,
            missing_functionalities=missing,
            unverified_functionalities=unverified,
            requires_confirmation=len(missing) > 0,
        )
    except Exception as exc:
        redis_store.update_job(
            job_id,
            status=VideoJobStatus.FAILED.value,
            stage=VideoJobStatus.FAILED.value,
            error=str(exc),
            message=f"Report analysis failed: {exc}",
        )


def process_video_job(job_id: str, payload: Dict[str, Any]) -> None:
    """RQ worker entrypoint for video generation jobs."""
    asyncio.run(_run_video_job_async(job_id, payload))


def process_report_analysis_job(job_id: str, url: str, report_content: str) -> None:
    """RQ worker entrypoint for report analysis + verification jobs."""
    asyncio.run(_run_report_analysis_async(job_id, url, report_content))


async def _run_refine_async(
    job_id: str, video_url: str, actions: List[Dict[str, Any]]
) -> None:
    import httpx
    dirs = _job_dirs(job_id)
    try:
        redis_store.update_job(
            job_id,
            status=VideoJobStatus.REFINING.value,
            stage=VideoJobStatus.REFINING.value,
            progress=30.0,
            message="Refining video with dynamic zoom...",
        )
        in_path = os.path.join(dirs["input"], "refine-source.mp4")
        if video_url.startswith("data:video/"):
            import base64
            _, b64 = video_url.split(",", 1)
            with open(in_path, "wb") as f:
                f.write(base64.b64decode(b64))
        else:
            headers = (
                {"x-service-secret": settings.PYTHON_BACKEND_SECRET}
                if settings.PYTHON_BACKEND_SECRET
                else {}
            )
            async with httpx.AsyncClient(timeout=120.0) as client:
                resp = await client.get(video_url, headers=headers)
                if resp.status_code != 200:
                    raise RuntimeError(f"Failed to download video for refinement ({resp.status_code}).")
                with open(in_path, "wb") as f:
                    f.write(resp.content)

        out_path = os.path.join(dirs["output"], "final-video.mp4")
        edit_and_polish_video(
            input_path=in_path,
            output_path=out_path,
            actions=actions,
            trim_start_seconds=0.0,
        )
        remote_url = upload_video_to_storage(
            out_path, f"videos/{job_id}/refined-video.mp4", "video/mp4"
        )
        final_url = remote_url or f"/api/jobs/{job_id}/media/output/final-video.mp4"
        redis_store.update_job(
            job_id,
            status=VideoJobStatus.COMPLETED.value,
            stage=VideoJobStatus.COMPLETED.value,
            progress=100.0,
            message="Refined video ready.",
            final_video_url=final_url,
        )
    except Exception as exc:
        redis_store.update_job(
            job_id,
            status=VideoJobStatus.FAILED.value,
            stage=VideoJobStatus.FAILED.value,
            error=str(exc),
            message=f"Refinement failed: {exc}",
        )


def process_refine_job(
    job_id: str, video_url: str, actions: List[Dict[str, Any]]
) -> None:
    """RQ worker entrypoint for video refinement jobs."""
    asyncio.run(_run_refine_async(job_id, video_url, actions))


_worker_started = False
_worker_lock = threading.Lock()


def start_embedded_worker_if_needed() -> None:
    """Starts an in-process RQ worker thread when EMBEDDED_WORKER=true and REDIS_URL is set."""
    global _worker_started
    if not settings.EMBEDDED_WORKER or not settings.REDIS_URL:
        return
    with _worker_lock:
        if _worker_started:
            return
        _worker_started = True

        def _run():
            import redis as sync_redis
            from rq import Queue, SimpleWorker

            conn = sync_redis.from_url(settings.REDIS_URL, decode_responses=False)
            q = Queue(settings.QUEUE_NAME, connection=conn)
            worker = SimpleWorker([q], connection=conn)
            worker.work(with_scheduler=False)

        t = threading.Thread(target=_run, daemon=True, name="autodemo-embedded-rq-worker")
        t.start()


def dispatch_video_job(job_id: str, payload: Dict[str, Any]) -> None:
    if redis_store.redis_enabled:
        redis_store.enqueue("app.workers.video_worker.process_video_job", job_id, payload)
    else:
        threading.Thread(
            target=process_video_job, args=(job_id, payload), daemon=True
        ).start()


def dispatch_report_analysis_job(job_id: str, url: str, report_content: str) -> None:
    if redis_store.redis_enabled:
        redis_store.enqueue(
            "app.workers.video_worker.process_report_analysis_job",
            job_id,
            url,
            report_content,
        )
    else:
        threading.Thread(
            target=process_report_analysis_job,
            args=(job_id, url, report_content),
            daemon=True,
        ).start()


def dispatch_refine_job(
    job_id: str, video_url: str, actions: List[Dict[str, Any]]
) -> None:
    if redis_store.redis_enabled:
        redis_store.enqueue(
            "app.workers.video_worker.process_refine_job",
            job_id,
            video_url,
            actions,
        )
    else:
        threading.Thread(
            target=process_refine_job,
            args=(job_id, video_url, actions),
            daemon=True,
        ).start()
