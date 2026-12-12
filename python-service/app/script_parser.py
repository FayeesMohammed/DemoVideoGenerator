import re
from typing import Any, Dict, List


def parse_time_to_seconds(time_str: str) -> float:
    """
    Parses time strings like '0:06', '00:06', '1:30', '01:30:15', or '12' into seconds.
    """
    cleaned = time_str.strip().strip("[]()")
    parts = cleaned.split(":")
    if len(parts) == 2:
        minutes = int(parts[0])
        seconds = float(parts[1])
        if minutes < 0 or seconds < 0 or seconds >= 60:
            raise ValueError(f"Invalid MM:SS timestamp: {time_str}")
        return minutes * 60 + seconds
    if len(parts) == 3:
        hours = int(parts[0])
        minutes = int(parts[1])
        seconds = float(parts[2])
        if hours < 0 or minutes < 0 or minutes >= 60 or seconds < 0 or seconds >= 60:
            raise ValueError(f"Invalid HH:MM:SS timestamp: {time_str}")
        return hours * 3600 + minutes * 60 + seconds
    if len(parts) == 1:
        val = float(parts[0])
        if val < 0:
            raise ValueError(f"Negative timestamp: {time_str}")
        return val
    raise ValueError(f"Unknown time format: {time_str}")


def parse_script_text(raw_text: str) -> List[Dict[str, Any]]:
    """
    Adapted from Video-audio-merging-and-text-to-speech/script_parser.py.
    Supports:
      00:00 - 00:06
      Welcome to the website.

      [00:00 - 00:05]
      [Functionality: Homepage]
      Welcome to the website.

      0:00 - 0:06: Welcome to the website.
    Preserves original narration wording and validates segment timestamps.
    """
    if not raw_text or not raw_text.strip():
        raise ValueError("Speech script text cannot be empty.")

    lines = raw_text.strip().splitlines()
    segments: List[Dict[str, Any]] = []

    pattern_time = re.compile(
        r"^\s*\[?\s*(\d{1,2}:\d{2}(?::\d{2})?|\d+(?:\.\d+)?)\s*[-–—~to]+\s*(\d{1,2}:\d{2}(?::\d{2})?|\d+(?:\.\d+)?)\s*\]?\s*[:\-]?\s*(.*)$",
        re.IGNORECASE,
    )
    pattern_func = re.compile(r"^\[(?:Functionality|Feature)\s*:\s*(.+?)\]$", re.IGNORECASE)

    current_seg: Dict[str, Any] | None = None

    def finalize_current() -> None:
        nonlocal current_seg
        if not current_seg:
            return
        text = current_seg["text"].strip()
        if text:
            current_seg["text"] = text
            segments.append(current_seg)
        current_seg = None

    for line in lines:
        line_clean = line.strip()
        if not line_clean:
            continue

        match = pattern_time.match(line_clean)
        if match:
            finalize_current()
            start_str, end_str, inline_text = match.groups()
            start_sec = parse_time_to_seconds(start_str)
            end_sec = parse_time_to_seconds(end_str)

            if end_sec <= start_sec:
                raise ValueError(
                    f"Invalid segment '{start_str} - {end_str}': end time must be greater than start time."
                )

            current_seg = {
                "id": len(segments) + 1,
                "label": f"{start_str} – {end_str}",
                "start": start_sec,
                "end": end_sec,
                "start_ms": int(round(start_sec * 1000)),
                "end_ms": int(round(end_sec * 1000)),
                "slot": max(0.5, end_sec - start_sec),
                "functionality": None,
                "text": inline_text.strip() if inline_text else "",
            }
        elif current_seg is not None:
            func_match = pattern_func.match(line_clean)
            if func_match and current_seg["functionality"] is None:
                current_seg["functionality"] = func_match.group(1).strip()
            else:
                if current_seg["text"]:
                    current_seg["text"] += " " + line_clean
                else:
                    current_seg["text"] = line_clean

    finalize_current()

    if not segments:
        raise ValueError(
            "Could not detect any valid timestamped segments. Use format like '00:00 - 00:06' followed by narration text."
        )

    segments.sort(key=lambda s: s["start"])
    for idx, seg in enumerate(segments, 1):
        seg["id"] = idx

    return segments
