import asyncio
import json
import os
import shutil
import subprocess
import urllib.request
import wave
from typing import Any, Callable, Dict, List, Optional

import edge_tts
import imageio_ffmpeg
import miniaudio

from .job_manager import MediaJob
from .models import JobStage, SegmentMetadata

SAMPLE_RATE = 44100
CHANNELS = 2
BYTES_PER_FRAME = 4  # 16-bit stereo PCM


def get_ffmpeg_exe() -> str:
    system_ffmpeg = shutil.which("ffmpeg")
    return system_ffmpeg or imageio_ffmpeg.get_ffmpeg_exe()


def get_ffprobe_exe() -> Optional[str]:
    return shutil.which("ffprobe")


def probe_media_duration(file_path: str) -> float:
    """Measures media duration in seconds using ffprobe or ffmpeg -i."""
    ffprobe = get_ffprobe_exe()
    if ffprobe:
        res = subprocess.run(
            [
                ffprobe,
                "-v",
                "error",
                "-show_entries",
                "format=duration",
                "-of",
                "default=noprint_wrappers=1:nokey=1",
                file_path,
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        try:
            val = float(res.stdout.strip())
            if val > 0:
                return val
        except ValueError:
            pass

    ffmpeg_exe = get_ffmpeg_exe()
    probe = subprocess.run(
        [ffmpeg_exe, "-i", file_path],
        stderr=subprocess.PIPE,
        stdout=subprocess.PIPE,
        text=True,
    )
    for line in probe.stderr.splitlines():
        if "Duration:" in line:
            try:
                dur_str = line.split("Duration:")[1].split(",")[0].strip()
                parts = dur_str.split(":")
                return float(parts[0]) * 3600 + float(parts[1]) * 60 + float(parts[2])
            except Exception:
                pass
    return 0.0


def probe_video_codec(file_path: str) -> str:
    ffprobe = get_ffprobe_exe()
    if not ffprobe:
        return ""
    res = subprocess.run(
        [
            ffprobe,
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=codec_name",
            "-of",
            "default=noprint_wrappers=1:nokey=1",
            file_path,
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    return res.stdout.strip().lower()


async def synthesize_elevenlabs(text: str, voice_id: str, api_key: str) -> bytes:
    url = f"https://api.elevenlabs.io/v1/text-to-speech/{voice_id}?output_format=pcm_44100"
    headers = {
        "xi-api-key": api_key,
        "Content-Type": "application/json",
    }
    payload = {
        "text": text,
        "model_id": "eleven_multilingual_v2",
        "voice_settings": {"stability": 0.5, "similarity_boost": 0.75},
    }
    req = urllib.request.Request(
        url, data=json.dumps(payload).encode("utf-8"), headers=headers, method="POST"
    )
    loop = asyncio.get_running_loop()

    def _fetch() -> bytes:
        with urllib.request.urlopen(req, timeout=30) as resp:
            return resp.read()

    return await loop.run_in_executor(None, _fetch)


async def synthesize_edge(
    text: str, voice: str, rate: str = "+0%"
) -> tuple[bytes, float, bytes]:
    """
    Synthesizes speech with Edge Neural TTS and returns (stereo_pcm_44100, duration_sec, mp3_bytes).
    Retries transient network errors up to 2 times.
    """
    last_err: Optional[Exception] = None
    for attempt in range(3):
        try:
            comm = edge_tts.Communicate(text, voice, rate=rate)
            mp3_chunks = []
            async for chunk in comm.stream():
                if chunk["type"] == "audio":
                    mp3_chunks.append(chunk["data"])
            mp3_data = b"".join(mp3_chunks)
            if not mp3_data:
                raise RuntimeError("Edge TTS returned empty audio.")

            dec = miniaudio.decode(
                mp3_data,
                output_format=miniaudio.SampleFormat.SIGNED16,
                nchannels=CHANNELS,
                sample_rate=SAMPLE_RATE,
            )
            frames = len(dec.samples) // dec.nchannels
            duration = frames / dec.sample_rate
            raw_pcm = bytes(dec.samples)
            return raw_pcm, duration, mp3_data
        except Exception as exc:
            last_err = exc
            if attempt < 2:
                await asyncio.sleep(1.0 * (attempt + 1))

    raise RuntimeError(f"Edge TTS synthesis failed: {last_err}")


def format_rate_percentage(speed_multiplier: float) -> str:
    pct = int(round((speed_multiplier - 1.0) * 100))
    pct = max(-50, min(80, pct))
    return f"+{pct}%" if pct >= 0 else f"{pct}%"


async def process_narration_job(
    job: MediaJob,
    segments: List[Dict[str, Any]],
    voice: str = "en-US-GuyNeural",
    speaking_speed: float = 1.0,
    tts_provider: str = "edge",
    elevenlabs_voice_id: Optional[str] = None,
    video_path: Optional[str] = None,
    progress_cb: Optional[Callable[[JobStage, str, float], None]] = None,
) -> Dict[str, Any]:
    """
    Adapted from Video-audio-merging-and-text-to-speech/pipeline.py.
    Uses isolated per-job directories, prevents overlapping or truncated speech,
    and merges master WAV audio into the recorded video cleanly.
    """
    if not segments:
        raise ValueError("No narration segments provided.")

    def report(stage: JobStage, msg: str, pct: float) -> None:
        if progress_cb:
            progress_cb(stage, msg, pct)

    elevenlabs_key = os.environ.get("ELEVENLABS_API_KEY", "").strip() or None
    use_elevenlabs = (
        tts_provider == "elevenlabs" and bool(elevenlabs_key) and bool(elevenlabs_voice_id)
    )

    if tts_provider == "elevenlabs" and not elevenlabs_key:
        raise RuntimeError(
            "ElevenLabs provider selected, but ELEVENLABS_API_KEY is not configured on the server."
        )

    max_end = max(float(s["end"]) for s in segments)
    total_timeline_sec = max(max_end, 1.0)

    if video_path and os.path.exists(video_path):
        report(JobStage.PREPARING_VIDEO, "Inspecting video input...", 10.0)
        vid_dur = probe_media_duration(video_path)
        if vid_dur > 0:
            total_timeline_sec = max(total_timeline_sec, vid_dur)

    master_buffer = bytearray(int(total_timeline_sec * SAMPLE_RATE) * BYTES_PER_FRAME)
    results: List[SegmentMetadata] = []
    total_segs = len(segments)
    last_written_end_frame = 0

    for idx, seg in enumerate(segments, 1):
        if job.cancelled:
            raise RuntimeError("Job cancelled by user.")

        seg_id = int(seg["id"])
        label = str(seg["label"])
        start_sec = float(seg["start"])
        end_sec = float(seg["end"])
        slot_sec = float(seg["slot"])
        text = str(seg["text"])
        functionality = seg.get("functionality")

        pct = 15.0 + (idx / total_segs) * 50.0
        report(
            JobStage.GENERATING_SPEECH,
            f"Generating speech segment {idx}/{total_segs} ({label})...",
            pct,
        )

        if use_elevenlabs and elevenlabs_key and elevenlabs_voice_id:
            clip_filename = f"segment-{seg_id:02d}.wav"
            clip_filepath = os.path.join(job.speech_dir, clip_filename)
            pcm_mono = await synthesize_elevenlabs(text, elevenlabs_voice_id, elevenlabs_key)
            duration = len(pcm_mono) / (SAMPLE_RATE * 2)
            stereo_buf = bytearray(len(pcm_mono) * 2)
            for i in range(0, len(pcm_mono), 2):
                sample = pcm_mono[i : i + 2]
                stereo_buf[i * 2 : i * 2 + 2] = sample
                stereo_buf[i * 2 + 2 : i * 2 + 4] = sample
            raw_pcm = bytes(stereo_buf)
            with wave.open(clip_filepath, "wb") as wf:
                wf.setnchannels(CHANNELS)
                wf.setsampwidth(2)
                wf.setframerate(SAMPLE_RATE)
                wf.writeframes(raw_pcm)
        else:
            clip_filename = f"segment-{seg_id:02d}.mp3"
            clip_filepath = os.path.join(job.speech_dir, clip_filename)
            base_rate = format_rate_percentage(speaking_speed)
            raw_pcm, duration, mp3_data = await synthesize_edge(text, voice, rate=base_rate)

            # Auto-fit slightly overlong speech without truncating words
            if duration > (slot_sec + 0.2) and slot_sec >= 1.0:
                needed_speed = speaking_speed * (duration / slot_sec)
                fitted_rate = format_rate_percentage(min(needed_speed, 1.55))
                if fitted_rate != base_rate:
                    raw_pcm, duration, mp3_data = await synthesize_edge(
                        text, voice, rate=fitted_rate
                    )

            with open(clip_filepath, "wb") as f:
                f.write(mp3_data)

        report(
            JobStage.MEASURING,
            f"Measured segment {idx}/{total_segs}: {duration:.2f}s",
            pct + 2.0,
        )

        # Prevent accidental overlap with previous segment without truncating speech
        intended_start_frame = int(start_sec * SAMPLE_RATE)
        actual_start_frame = max(intended_start_frame, last_written_end_frame)
        start_byte = actual_start_frame * BYTES_PER_FRAME
        end_byte = start_byte + len(raw_pcm)

        if end_byte > len(master_buffer):
            master_buffer.extend(bytearray(end_byte - len(master_buffer)))

        master_buffer[start_byte:end_byte] = raw_pcm
        last_written_end_frame = actual_start_frame + (len(raw_pcm) // BYTES_PER_FRAME)

        results.append(
            SegmentMetadata(
                id=seg_id,
                label=label,
                start=round(actual_start_frame / SAMPLE_RATE, 3),
                end=round(last_written_end_frame / SAMPLE_RATE, 3),
                start_ms=int((actual_start_frame / SAMPLE_RATE) * 1000),
                end_ms=int((last_written_end_frame / SAMPLE_RATE) * 1000),
                slot_seconds=round(slot_sec, 2),
                actual_duration=round(duration, 2),
                text=text,
                functionality=functionality,
                clip_url=f"/api/jobs/{job.job_id}/media/speech/{clip_filename}",
            )
        )

    if job.cancelled:
        raise RuntimeError("Job cancelled by user.")

    report(JobStage.CONSTRUCTING_AUDIO, "Constructing master WAV audio...", 72.0)
    master_wav_path = os.path.join(job.audio_dir, "master-voiceover.wav")
    with wave.open(master_wav_path, "wb") as wf:
        wf.setnchannels(CHANNELS)
        wf.setsampwidth(2)
        wf.setframerate(SAMPLE_RATE)
        wf.writeframes(bytes(master_buffer))

    total_audio_duration = len(master_buffer) / (SAMPLE_RATE * BYTES_PER_FRAME)
    job.master_audio_path = master_wav_path
    job.total_audio_duration = round(total_audio_duration, 2)
    job.segments = results

    final_video_path: Optional[str] = None
    final_video_duration = 0.0

    if video_path:
        if not os.path.exists(video_path):
            raise FileNotFoundError(f"Source video not found: {video_path}")

        report(JobStage.MERGING, "Merging narration audio and video with FFmpeg...", 84.0)
        final_video_path = os.path.join(job.output_dir, "final-video.mp4")

        vid_dur = probe_media_duration(video_path)
        vid_codec = probe_video_codec(video_path)
        ffmpeg_exe = get_ffmpeg_exe()

        # If audio is longer than video, extend last video frame with tpad so narration is never cut off
        pad_seconds = max(0.0, total_audio_duration - vid_dur)
        if pad_seconds > 0.1:
            cmd = [
                ffmpeg_exe,
                "-i",
                video_path,
                "-i",
                master_wav_path,
                "-vf",
                f"tpad=stop_mode=clone:stop_duration={pad_seconds:.2f}",
                "-c:v",
                "libx264",
                "-preset",
                "fast",
                "-crf",
                "22",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "aac",
                "-b:a",
                "192k",
                "-map",
                "0:v:0",
                "-map",
                "1:a:0",
                "-y",
                final_video_path,
            ]
        elif vid_codec == "h264" and video_path.lower().endswith(".mp4"):
            cmd = [
                ffmpeg_exe,
                "-i",
                video_path,
                "-i",
                master_wav_path,
                "-c:v",
                "copy",
                "-c:a",
                "aac",
                "-b:a",
                "192k",
                "-map",
                "0:v:0",
                "-map",
                "1:a:0",
                "-y",
                final_video_path,
            ]
        else:
            cmd = [
                ffmpeg_exe,
                "-i",
                video_path,
                "-i",
                master_wav_path,
                "-c:v",
                "libx264",
                "-preset",
                "fast",
                "-crf",
                "22",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "aac",
                "-b:a",
                "192k",
                "-map",
                "0:v:0",
                "-map",
                "1:a:0",
                "-y",
                final_video_path,
            ]

        res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        if res.returncode != 0 or not os.path.exists(final_video_path):
            raise RuntimeError(f"FFmpeg merge failed: {res.stderr[-800:]}")

        report(JobStage.FINALIZING, "Finalizing MP4...", 95.0)
        final_video_duration = probe_media_duration(final_video_path)
        job.final_video_path = final_video_path
        job.final_video_duration = round(final_video_duration, 2)

    report(JobStage.COMPLETED, "Completed", 100.0)

    return {
        "job_id": job.job_id,
        "success": True,
        "segments": results,
        "total_audio_duration": job.total_audio_duration,
        "final_video_duration": job.final_video_duration,
    }
