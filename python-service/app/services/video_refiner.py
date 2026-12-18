import os
import subprocess
from typing import Any, Dict, List, Optional

from ..config import settings
from ..pipeline import get_ffmpeg_exe, probe_media_duration


def _compute_restrained_zoom_gain(bounds: Optional[Dict[str, Any]]) -> float:
    if not bounds:
        return 0.24
    area = float(bounds.get("width", 0)) * float(bounds.get("height", 0))
    if area < 5000:
        return 0.28
    if area < 20000:
        return 0.24
    return 0.18


def _build_focus_windows(actions: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    raw: List[Dict[str, Any]] = []
    for a in actions:
        if a.get("success") is False or a.get("action") != "click":
            continue
        coords = a.get("coordinates")
        ts = a.get("timestamp")
        if not coords or not isinstance(ts, (int, float)):
            continue
        bounds = a.get("elementBounds")
        if bounds:
            w = bounds.get("width", 0)
            h = bounds.get("height", 0)
            if w < 10 or h < 10 or w > 520 or h > 220:
                continue

        start = max(0.0, (ts - 250.0) / 1000.0)
        end = (ts + 1150.0) / 1000.0
        if end <= 0.15:
            continue
        raw.append(
            {
                "start": start,
                "end": end,
                "x": max(0.0, min(1280.0, float(coords.get("x", 640)))),
                "y": max(0.0, min(720.0, float(coords.get("y", 360)))),
                "zoomGain": _compute_restrained_zoom_gain(bounds),
            }
        )

    raw.sort(key=lambda w: w["start"])
    merged: List[Dict[str, Any]] = []
    for win in raw:
        if merged and win["start"] <= merged[-1]["end"] + 0.35:
            prev = merged[-1]
            prev["end"] = max(prev["end"], win["end"])
            prev["x"] = round((prev["x"] + win["x"]) / 2)
            prev["y"] = round((prev["y"] + win["y"]) / 2)
            prev["zoomGain"] = max(prev["zoomGain"], win["zoomGain"])
        else:
            merged.append(dict(win))
    return merged


def compute_smart_trim_start(
    actions: List[Dict[str, Any]],
    raw_duration: float,
    requested_trim: Optional[float] = None,
) -> float:
    first_ts = None
    for a in actions:
        if a.get("success") is not False and isinstance(a.get("timestamp"), (int, float)):
            ts = float(a["timestamp"])
            if first_ts is None or ts < first_ts:
                first_ts = ts

    safe_max_trim = max(0.0, first_ts / 1000.0 - 0.6) if first_ts is not None else 0.0
    if requested_trim is not None and requested_trim > 0:
        capped = min(requested_trim, safe_max_trim)
        return round(capped, 2) if raw_duration > capped + 1.5 else 0.0

    if first_ts is not None:
        lead_sec = first_ts / 1000.0
        if lead_sec > 1.8 and raw_duration > lead_sec + 1.2:
            return round(max(0.0, lead_sec - 0.6), 2)
    return 0.0


def edit_and_polish_video(
    input_path: str,
    output_path: str,
    actions: List[Dict[str, Any]],
    trim_start_seconds: Optional[float] = None,
) -> Dict[str, Any]:
    if not os.path.exists(input_path):
        raise FileNotFoundError(f"Video file not found: {input_path}")

    raw_dur = probe_media_duration(input_path)
    trim_offset = compute_smart_trim_start(actions, raw_dur, trim_start_seconds)
    edited_dur = max(0.5, raw_dur - trim_offset)

    adjusted_actions: List[Dict[str, Any]] = []
    for a in actions:
        copy_a = dict(a)
        if isinstance(copy_a.get("timestamp"), (int, float)):
            copy_a["timestamp"] = max(0, round(copy_a["timestamp"] - trim_offset * 1000))
        adjusted_actions.append(copy_a)

    windows = _build_focus_windows(adjusted_actions)
    fade_filter = (
        f",fade=t=in:st=0:d=0.35,fade=t=out:st={max(0.5, edited_dur - 0.4):.2f}:d=0.40"
        if edited_dur > 1.8
        else ",fade=t=in:st=0:d=0.25"
    )

    if windows:
        ramp = 0.30
        z_terms: List[str] = []
        x_terms: List[str] = []
        y_terms: List[str] = []
        for w in windows:
            s = f"{w['start']:.2f}"
            e = f"{w['end']:.2f}"
            e_ramp = f"{max(w['start'] + ramp, w['end'] - ramp):.2f}"
            env = f"(gte(on/30,{s})*lte(on/30,{e})*min(1,min((on/30-{s})/{ramp},({e}-on/30)/{ramp})))"
            safe_env = (
                env
                if (w["end"] - w["start"]) > ramp * 2
                else f"(gte(on/30,{s})*lte(on/30,{e})*min(1,(on/30-{s})/{ramp})*min(1,({e_ramp}-on/30+{ramp})/{ramp}))"
            )
            z_terms.append(f"({w['zoomGain']:.2f}*{safe_env})")
            x_terms.append(f"({round(w['x'] - 640)}*{safe_env})")
            y_terms.append(f"({round(w['y'] - 360)}*{safe_env})")

        zoom_expr = f"min(1+{'+'.join(z_terms)},1.30)"
        x_expr = f"max(0,min(iw-iw/zoom,(iw/2)-(iw/zoom/2)+{'+'.join(x_terms)}))"
        y_expr = f"max(0,min(ih-ih/zoom,(ih/2)-(ih/zoom/2)+{'+'.join(y_terms)}))"
        vf = (
            f"[0:v]fps=30,setpts=PTS-STARTPTS[norm];"
            f"[norm]zoompan=z='{zoom_expr}':x='{x_expr}':y='{y_expr}':d=1:s=1280x720:fps=30{fade_filter}[vout]"
        )
    else:
        vf = (
            f"[0:v]fps=30,setpts=PTS-STARTPTS,scale=1280:720:force_original_aspect_ratio=decrease,"
            f"pad=1280:720:(ow-iw)/2:(oh-ih)/2{fade_filter}[vout]"
        )

    ffmpeg_exe = get_ffmpeg_exe()
    preset = "ultrafast" if settings.MAX_CONCURRENT_JOBS <= 1 else "veryfast"
    cmd = [ffmpeg_exe]
    if trim_offset > 0:
        cmd.extend(["-ss", f"{trim_offset:.2f}"])
    cmd.extend(
        [
            "-i",
            input_path,
            "-filter_complex",
            vf,
            "-map",
            "[vout]",
            "-map",
            "0:a?",
            "-c:v",
            "libx264",
            "-preset",
            preset,
            "-crf",
            "22",
            "-threads",
            "2",
            "-pix_fmt",
            "yuv420p",
            "-movflags",
            "+faststart",
            "-c:a",
            "aac",
            "-b:a",
            "160k",
            "-y",
            output_path,
        ]
    )
    res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    if res.returncode != 0 or not os.path.exists(output_path):
        raise RuntimeError(f"FFmpeg editing failed: {res.stderr[-800:]}")

    final_dur = probe_media_duration(output_path)
    if final_dur < 0.3 or os.path.getsize(output_path) < 1024:
        raise RuntimeError("Rendered output failed integrity validation.")

    return {
        "output_path": output_path,
        "trim_offset_seconds": trim_offset,
        "edited_duration": final_dur,
        "adjusted_actions": adjusted_actions,
    }
