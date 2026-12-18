import asyncio
import json
import re
from typing import Any, Dict, List, Optional

from google import genai
from google.genai import types

from ..config import settings

MODELS_TO_TRY = [
    "gemini-3.5-flash-lite",
    "gemini-flash-latest",
]
PER_MODEL_TIMEOUT_SEC = 30.0

ALLOWED_ACTIONS = {
    "click",
    "type",
    "scroll",
    "wait",
    "navigate",
    "hover",
    "select",
    "press",
    "screenshot",
    "extract",
    "done",
}


def _get_client() -> genai.Client:
    if not settings.GEMINI_API_KEY:
        raise RuntimeError("GEMINI_API_KEY is not configured in Python backend.")
    return genai.Client(api_key=settings.GEMINI_API_KEY)


async def call_gemini_json(prompt: str) -> Any:
    """Calls Gemini with automatic model fallback and strict JSON extraction."""
    client = _get_client()
    last_error: Optional[Exception] = None

    for model_name in MODELS_TO_TRY:
        try:
            resp = await asyncio.wait_for(
                asyncio.to_thread(
                    client.models.generate_content,
                    model=model_name,
                    contents=prompt,
                    config=types.GenerateContentConfig(
                        response_mime_type="application/json"
                    ),
                ),
                timeout=PER_MODEL_TIMEOUT_SEC,
            )
            text = (resp.text or "").strip()
            match = re.search(r"(\[[\s\S]*\]|\{[\s\S]*\})", text)
            if not match:
                raise ValueError(f"Model {model_name} did not return valid JSON.")
            return json.loads(match.group(1))
        except Exception as exc:
            msg = str(exc)
            if "ACCESS_TOKEN_TYPE_UNSUPPORTED" in msg or "API key not valid" in msg:
                raise RuntimeError(
                    "GEMINI_API_KEY was rejected by the Gemini API (invalid or unsupported token type)."
                ) from exc
            is_404 = "404" in msg or "is no longer available" in msg
            if last_error is None or not is_404:
                last_error = exc

    raise RuntimeError(f"AI request failed: {last_error or 'Unknown error'}")


def _normalize_action_array(raw: Any) -> List[Dict[str, Any]]:
    if isinstance(raw, list):
        return [x for x in raw if isinstance(x, dict)]
    if isinstance(raw, dict):
        if isinstance(raw.get("actions"), list):
            return [x for x in raw["actions"] if isinstance(x, dict)]
        if isinstance(raw.get("steps"), list):
            return [x for x in raw["steps"] if isinstance(x, dict)]
        return [raw]
    return []


def validate_browser_actions(actions: Any, max_actions: int = 35) -> List[Dict[str, Any]]:
    if not isinstance(actions, list):
        raise ValueError("Action plan must be an array.")

    sanitized: List[Dict[str, Any]] = []
    for raw in actions[:max_actions]:
        if not isinstance(raw, dict):
            continue
        action_type = str(raw.get("action") or "").lower()
        if action_type not in ALLOWED_ACTIONS:
            continue

        raw_val = (
            raw.get("value")
            if isinstance(raw.get("value"), str)
            else raw.get("text")
            if isinstance(raw.get("text"), str)
            else raw.get("input")
            if isinstance(raw.get("input"), str)
            else raw.get("url")
            if isinstance(raw.get("url"), str)
            else None
        )
        selector = raw.get("selector")
        selector = selector.strip()[:500] if isinstance(selector, str) else None
        value = raw_val[:2000] if raw_val is not None else None

        if action_type in ("click", "hover") and not selector:
            continue
        if action_type in ("type", "select") and (not selector or not value):
            continue
        if action_type == "navigate" and not value:
            continue

        if action_type == "wait" and value:
            try:
                ms = min(max(int(value), 100), 10000)
            except ValueError:
                ms = 500
            value = str(ms)

        clean: Dict[str, Any] = {
            "action": action_type,
            "selector": selector,
            "value": value,
            "description": raw["description"][:500]
            if isinstance(raw.get("description"), str)
            else None,
            "expectedOutcome": raw["expectedOutcome"][:500]
            if isinstance(raw.get("expectedOutcome"), str)
            else None,
            "functionalityId": raw["functionalityId"][:120]
            if isinstance(raw.get("functionalityId"), str)
            else None,
            "segmentId": raw["segmentId"][:120]
            if isinstance(raw.get("segmentId"), str)
            else None,
            "sceneId": raw["sceneId"][:120]
            if isinstance(raw.get("sceneId"), str)
            else None,
            "id": raw["id"][:120] if isinstance(raw.get("id"), str) else None,
            "required": raw["required"] if isinstance(raw.get("required"), bool) else None,
            "targetStartTime": min(float(raw["targetStartTime"]), 600.0)
            if isinstance(raw.get("targetStartTime"), (int, float))
            and raw["targetStartTime"] >= 0
            else None,
        }
        sanitized.append({k: v for k, v in clean.items() if v is not None})

    return sanitized


async def generate_script_actions(
    script: str, current_url: str, page_state: str
) -> List[Dict[str, Any]]:
    prompt = f"""
You are an expert browser automation director for AutoDemo.ai.
Convert the user's step-by-step demonstration script into an exact sequence of Playwright browser actions.

TARGET URL: {current_url}

USER DEMONSTRATION SCRIPT:
{script}

INITIAL PAGE STATE (Simplified visible DOM):
{page_state[:12000]}

STRICT RULES:
1. Follow the user's specified sequence strictly in order.
2. Do NOT add unrelated features, extra exploration, or unnecessary navigation.
3. Resolve ambiguous steps sensibly without changing the user's intended outcome.
4. Identify dependencies between steps (e.g., opening a menu before clicking an item inside it).
5. Use specific selectors from INITIAL PAGE STATE when visible, or robust text/Playwright selectors (e.g., button:has-text("Add to Cart"), a:has-text("Products"), input[placeholder*="Search"]).
6. Return ONLY a JSON Array of action objects.

Available Actions:
- {{ "action": "click", "selector": "...", "description": "...", "expectedOutcome": "..." }}
- {{ "action": "type", "selector": "...", "value": "...", "description": "...", "expectedOutcome": "..." }}
- {{ "action": "select", "selector": "...", "value": "...", "description": "...", "expectedOutcome": "..." }}
- {{ "action": "hover", "selector": "...", "description": "...", "expectedOutcome": "..." }}
- {{ "action": "press", "selector": "...", "value": "Enter", "description": "...", "expectedOutcome": "..." }}
- {{ "action": "scroll", "value": "down" | "up" | "bottom" | "top", "description": "..." }}
- {{ "action": "wait", "value": "1500", "description": "..." }}
- {{ "action": "navigate", "value": "https://...", "description": "..." }}
- {{ "action": "done", "description": "Finish demonstration" }}
"""
    raw = await call_gemini_json(prompt)
    return validate_browser_actions(_normalize_action_array(raw))


async def generate_speech_sync_actions(
    segments: List[Dict[str, Any]], current_url: str, page_state: str
) -> List[Dict[str, Any]]:
    timeline = [
        {
            "segmentId": s.get("id"),
            "startTimeSeconds": s.get("startTime"),
            "endTimeSeconds": s.get("endTime"),
            "functionality": s.get("functionality") or None,
            "narrationText": s.get("text"),
        }
        for s in segments
    ]
    prompt = f"""
You are an expert browser automation & narration choreographer for AutoDemo.ai.
Generate a sequence of Playwright browser actions synchronized with the user's timestamped speech narration segments.

TARGET URL: {current_url}

SPEECH NARRATION TIMELINE:
{json.dumps(timeline, indent=2)}

INITIAL PAGE STATE (Simplified visible DOM):
{page_state[:12000]}

RULES:
1. For each narration segment, generate 1-3 visual browser actions that demonstrate what the narrator is describing during [startTimeSeconds, endTimeSeconds].
2. Include "segmentId" and "targetStartTime" (in seconds) on each action.
3. For introductory/overview narration segments where no click is needed, use gentle "scroll", "hover", or "wait" actions.
4. Return ONLY a JSON Array of BrowserAction objects.
"""
    raw = await call_gemini_json(prompt)
    return validate_browser_actions(_normalize_action_array(raw))


async def analyze_functionality_report(
    report_content: str, current_url: str
) -> Dict[str, Any]:
    prompt = f"""
You are a senior software QA & product analyst for AutoDemo.ai.
Read the entire functionality report for {current_url} and extract structured functionality records.

FUNCTIONALITY REPORT:
{report_content[:40000]}

RULES:
1. Identify EVERY functionality described in the report.
2. Distinguish clearly between functional/behavioural capabilities vs. internal implementation/technology details.
3. Do NOT invent functionalities not described in the report.
4. Return ONLY a JSON object matching:
{{
  "summary": "Brief 1-2 sentence overview of the website/application",
  "technologies": ["Next.js", "React"],
  "functionalities": [
    {{
      "id": "func-1",
      "name": "Short clear feature name",
      "description": "What this functionality allows users to do",
      "expectedBehaviour": "Observable UI/behavioural outcome when used",
      "dependencies": ["func-id or prerequisite feature name"],
      "userJourney": ["Step 1...", "Step 2..."],
      "technologyDetails": ["Specific framework/API/DB mentioned for this feature"],
      "implementationDetails": "Reported internal mechanism, preserved as report-provided",
      "demonstrationPriority": "high" | "medium" | "low"
    }}
  ]
}}
"""
    raw = await call_gemini_json(prompt)
    raw_funcs = raw.get("functionalities") if isinstance(raw, dict) else []
    functionalities: List[Dict[str, Any]] = []
    for idx, f in enumerate(raw_funcs or []):
        if not isinstance(f, dict):
            continue
        prio = f.get("demonstrationPriority")
        if prio not in ("high", "medium", "low"):
            prio = "medium"
        functionalities.append(
            {
                "id": str(f.get("id") or f"func-{idx + 1}"),
                "name": str(f.get("name") or f"Functionality {idx + 1}").strip(),
                "description": str(f.get("description") or "").strip(),
                "expectedBehaviour": str(f.get("expectedBehaviour") or "").strip(),
                "dependencies": f.get("dependencies") if isinstance(f.get("dependencies"), list) else [],
                "userJourney": f.get("userJourney") if isinstance(f.get("userJourney"), list) else [],
                "technologyDetails": f.get("technologyDetails") if isinstance(f.get("technologyDetails"), list) else [],
                "implementationDetails": str(f.get("implementationDetails") or "").strip(),
                "demonstrationPriority": prio,
                "verificationStatus": "pending",
                "verificationEvidence": [],
            }
        )

    return {
        "summary": str(raw.get("summary") or "Functionality report analyzed.").strip()
        if isinstance(raw, dict)
        else "Functionality report analyzed.",
        "technologies": raw.get("technologies")
        if isinstance(raw, dict) and isinstance(raw.get("technologies"), list)
        else [],
        "functionalities": functionalities,
    }


async def generate_demo_plan(
    functionalities: List[Dict[str, Any]],
    verification_results: List[Dict[str, Any]],
    target_url: str,
) -> Dict[str, Any]:
    prio_rank = {"high": 0, "medium": 1, "low": 2}
    status_by_id = {v["functionalityId"]: v["status"] for v in verification_results}
    excluded_set = set()
    excluded_names: List[str] = []

    for fn in functionalities:
        st = status_by_id.get(fn["id"], fn.get("verificationStatus"))
        if st != "present":
            excluded_set.add(fn["id"])
            excluded_set.add(fn["name"].lower())
            excluded_names.append(fn["name"])

    verified_funcs = sorted(
        [fn for fn in functionalities if fn["id"] not in excluded_set],
        key=lambda f: prio_rank.get(f.get("demonstrationPriority", "medium"), 1),
    )

    if not verified_funcs:
        return {
            "title": "Report-Based Website Demonstration",
            "mode": "report",
            "steps": [],
            "excludedFunctionalities": excluded_names,
            "estimatedDuration": 0,
        }

    evidence_map = {
        v["functionalityId"]: v.get("evidence", []) for v in verification_results
    }
    payload = [
        {
            "id": f["id"],
            "name": f["name"],
            "description": f["description"],
            "expectedBehaviour": f["expectedBehaviour"],
            "userJourney": f.get("userJourney", []),
            "observedEvidence": evidence_map.get(f["id"], []),
        }
        for f in verified_funcs
    ]

    prompt = f"""
You are an expert demo video director for AutoDemo.ai.
Generate a focused, accurate Playwright demonstration plan for ONLY the verified PRESENT functionalities below on {target_url}.

VERIFIED FUNCTIONALITIES:
{json.dumps(payload, indent=2)}

RULES:
1. Do NOT include any excluded/missing/unverified features.
2. Do NOT invent features not listed above.
3. Preserve logical dependency order and keep steps concise and visual.
4. Use robust Playwright selectors (text, aria-label, role, id, placeholder, or CSS).
5. Every action MUST include "selector" for click/type/hover/select and "value" for type/select/navigate.
6. Return ONLY a JSON object matching:
{{
  "title": "Concise demo title",
  "steps": [
    {{
      "id": "step-1",
      "functionalityId": "func-1",
      "feature": "Feature name",
      "description": "What this step demonstrates",
      "expectedOutcome": "Observable result in the UI",
      "actions": [
        {{ "action": "click", "selector": "...", "description": "..." }}
      ]
    }}
  ]
}}
"""
    ai_plan = await call_gemini_json(prompt)
    steps: List[Dict[str, Any]] = []
    for i, raw_step in enumerate(ai_plan.get("steps") or []):
        validated = validate_browser_actions(raw_step.get("actions") or [], 10)
        if not validated:
            continue
        func_id = raw_step.get("functionalityId")
        steps.append(
            {
                "id": raw_step.get("id") or f"step-{i + 1}",
                "functionalityId": func_id,
                "feature": raw_step.get("feature") or f"Step {i + 1}",
                "description": raw_step.get("description") or "",
                "actions": [{**a, "functionalityId": func_id} for a in validated],
                "expectedOutcome": raw_step.get("expectedOutcome") or "",
            }
        )

    total_actions = sum(len(s["actions"]) for s in steps)
    return {
        "title": (ai_plan.get("title") or "").strip() or "Report-Based Website Demonstration",
        "mode": "report",
        "steps": steps,
        "excludedFunctionalities": excluded_names,
        "estimatedDuration": max(5, total_actions * 2),
    }


def _estimate_speech_duration(text: str, speaking_speed: float = 1.0) -> float:
    words = len([w for w in text.strip().split() if w])
    wps = 2.4 * max(0.6, min(1.6, speaking_speed))
    return max(2.5, round((words / wps) + 0.05, 1))


async def generate_auto_speech_script(
    website_url: str,
    demo_plan: Dict[str, Any],
    verified_functionalities: List[Dict[str, Any]],
    report_summary: str = "",
    technologies: Optional[List[str]] = None,
    speaking_speed: float = 1.0,
) -> List[Dict[str, Any]]:
    steps = demo_plan.get("steps") or []
    step_payload = [
        {
            "stepId": s["id"],
            "functionalityId": s.get("functionalityId"),
            "feature": s["feature"],
            "description": s.get("description", ""),
            "expectedOutcome": s.get("expectedOutcome", ""),
            "actions": [
                a.get("description") or f"{a.get('action')} {a.get('selector') or ''}".strip()
                for a in s.get("actions", [])
            ],
        }
        for s in steps
    ]
    prompt = f"""
You are a professional SaaS product demo narrator for AutoDemo.ai.
Write a natural, concise, factual voiceover narration script synchronized to the finalized browser demonstration plan below.

WEBSITE URL: {website_url}
REPORT SUMMARY: {report_summary or 'Web application demonstration'}
TECHNOLOGIES: {', '.join(technologies or []) or 'Web technologies'}

FINALIZED DEMONSTRATION STEPS (in exact execution order):
{json.dumps(step_payload, indent=2)}

STRICT RULES:
1. Generate narration in the EXACT order of the demonstration steps above.
2. Describe ONLY verified features that are actually demonstrated in the steps above.
3. Keep each segment concise (1-2 sentences, ~15-30 words).
4. Return ONLY a JSON object matching:
{{
  "introduction": "Brief welcoming intro",
  "steps": [
    {{
      "stepId": "step-1",
      "functionalityId": "func-1",
      "feature": "Feature name",
      "narration": "Clear narration describing this demonstration step"
    }}
  ],
  "conclusion": "Brief closing wrap-up"
}}
"""
    ai_resp = await call_gemini_json(prompt)
    segments: List[Dict[str, Any]] = []
    intro = (ai_resp.get("introduction") or "").strip() or f"Welcome to {website_url}."
    segments.append(
        {
            "id": "intro",
            "kind": "intro",
            "feature": "Introduction",
            "text": intro,
            "estimatedDurationSec": _estimate_speech_duration(intro, speaking_speed),
        }
    )

    ai_steps_by_id = {
        s.get("stepId"): s for s in (ai_resp.get("steps") or []) if isinstance(s, dict)
    }
    for s in steps:
        matched = ai_steps_by_id.get(s["id"], {})
        text = (matched.get("narration") or "").strip() or f"Demonstrating {s['feature']}."
        segments.append(
            {
                "id": f"nar-{s['id']}",
                "kind": "step",
                "stepId": s["id"],
                "functionalityId": s.get("functionalityId"),
                "feature": s["feature"],
                "text": text,
                "estimatedDurationSec": _estimate_speech_duration(text, speaking_speed),
            }
        )

    outro = (ai_resp.get("conclusion") or "").strip() or "That concludes our walkthrough."
    segments.append(
        {
            "id": "outro",
            "kind": "outro",
            "feature": "Conclusion",
            "text": outro,
            "estimatedDurationSec": _estimate_speech_duration(outro, speaking_speed),
        }
    )
    return segments
