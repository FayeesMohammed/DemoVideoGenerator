import json
import os
import re
import shutil
import time
from typing import Any, Callable, Dict, List, Optional

from playwright.async_api import Locator, Page, async_playwright

from .gemini_agent import (
    call_gemini_json,
    generate_script_actions,
    generate_speech_sync_actions,
    validate_browser_actions,
)
from .video_recorder import (
    capture_page_state,
    create_recording_context,
    launch_chromium,
    validate_public_url,
    wait_for_page_ready,
)

MAX_EXECUTION_MS = 120_000
MAX_ACTION_RETRIES = 2
ELEMENT_WAIT_MS = 8000
VERIFICATION_WAIT_MS = 5000

DESTRUCTIVE_RE = re.compile(
    r"\b(pay|purchase|checkout|buy now|place order|confirm order|delete account|remove account|transfer|withdraw|subscribe|billing|charge)\b",
    re.I,
)
MUTATING_RE = re.compile(
    r"\b(submit|save|create|delete|remove|update|confirm|send|post|register|sign up|checkout|pay)\b",
    re.I,
)


def _extract_candidate_text(selector: str, description: Optional[str]) -> Optional[str]:
    for pat in (
        r':has-text\(["\'](.+?)["\']\)',
        r"^text=(.+)$",
        r'aria-label=["\'](.+?)["\']',
        r'placeholder[*]?=["\'](.+?)["\']',
    ):
        m = re.search(pat, selector, re.I)
        if m:
            return m.group(1).strip().strip("\"'")
    return description.strip() if description and description.strip() else None


async def _is_occluded(el: Locator) -> bool:
    try:
        return bool(
            await el.evaluate(
                """(node) => {
                    const r = node.getBoundingClientRect();
                    if (r.width === 0 || r.height === 0) return false;
                    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
                    if (!hit) return false;
                    return hit !== node && !node.contains(hit) && !hit.contains(node);
                }"""
            )
        )
    except Exception:
        return False


async def resolve_locator(
    page: Page,
    selector: str,
    description: Optional[str] = None,
    require_enabled: bool = False,
) -> Locator:
    primary = page.locator(selector).first
    try:
        await primary.waitFor(state="visible", timeout=3500)
        if not require_enabled or await primary.is_enabled():
            return primary
    except Exception:
        pass

    candidate_text = _extract_candidate_text(selector, description)
    candidates: List[Locator] = []
    if candidate_text:
        candidates.extend(
            [
                page.get_by_role("button", name=candidate_text).first,
                page.get_by_role("link", name=candidate_text).first,
                page.get_by_role("tab", name=candidate_text).first,
                page.get_by_role("menuitem", name=candidate_text).first,
                page.get_by_label(candidate_text, exact=False).first,
                page.get_by_placeholder(candidate_text, exact=False).first,
                page.get_by_text(candidate_text, exact=False).first,
            ]
        )

    testid_m = re.search(r'data-testid=["\'](.+?)["\']', selector, re.I)
    if testid_m:
        candidates.append(page.get_by_test_id(testid_m.group(1)).first)
    candidates.append(primary)

    for loc in candidates:
        try:
            if not await loc.is_visible(timeout=700):
                continue
            if require_enabled and not await loc.is_enabled():
                continue
            await loc.scroll_into_view_if_needed(timeout=1500)
            if not await _is_occluded(loc):
                return loc
        except Exception:
            continue

    await primary.wait_for(state="visible", timeout=ELEMENT_WAIT_MS)
    return primary


async def _with_temporary_highlight(el: Locator, color: str, fn) -> None:
    prev_shadow = ""
    try:
        prev_shadow = await el.evaluate(
            """(node, col) => {
                const old = node.style.boxShadow || "";
                node.style.transition = "box-shadow 150ms ease";
                node.style.boxShadow = "0 0 0 3px " + col;
                return old;
            }""",
            color,
        )
    except Exception:
        pass
    try:
        await fn()
    finally:
        try:
            await el.evaluate(
                "(node, old) => { node.style.boxShadow = old; }", prev_shadow
            )
        except Exception:
            pass


async def _show_click_ripple(page: Page, x: float, y: float) -> None:
    try:
        await page.evaluate(
            """({cx, cy}) => {
                const id = "autodemo-click-ripple-style";
                if (!document.getElementById(id)) {
                    const style = document.createElement("style");
                    style.id = id;
                    style.textContent = `
                      @keyframes autodemoRipple {
                        0% { transform: translate(-50%, -50%) scale(0.45); opacity: 0.75; }
                        100% { transform: translate(-50%, -50%) scale(1.6); opacity: 0; }
                      }
                    `;
                    document.head.appendChild(style);
                }
                const ring = document.createElement("div");
                ring.style.cssText = `
                  position: fixed; left: ${cx}px; top: ${cy}px;
                  width: 30px; height: 30px; border-radius: 9999px;
                  border: 2px solid rgba(233, 149, 36, 0.85);
                  background: rgba(255, 209, 102, 0.18);
                  pointer-events: none; z-index: 2147483647;
                  animation: autodemoRipple 420ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
                `;
                document.body.appendChild(ring);
                setTimeout(() => ring.remove(), 460);
            }""",
            {"cx": round(x), "cy": round(y)},
        )
    except Exception:
        pass


async def _verify_action_outcome(
    page: Page, action: Dict[str, Any], url_before: str, dom_before: int
) -> Dict[str, Any]:
    if page.url != url_before:
        return {"verified": True}

    expected = action.get("expectedOutcome") or ""
    if expected:
        keywords = [w for w in re.split(r"[^a-zA-Z0-9]+", expected) if len(w) >= 4][:3]
        for kw in keywords:
            try:
                if await page.get_by_text(kw, exact=False).first.is_visible(
                    timeout=min(1200, VERIFICATION_WAIT_MS)
                ):
                    return {"verified": True}
            except Exception:
                pass

    if action.get("action") == "navigate" and action.get("value"):
        if action["value"] not in page.url:
            return {"verified": False, "reason": f"Navigation to {action['value']} failed."}

    return {"verified": True}


async def run_agentic_session(
    url: str,
    job_dir: str,
    instructions: str = "",
    demo_plan: Optional[Dict[str, Any]] = None,
    speech_segments: Optional[List[Dict[str, Any]]] = None,
    target_total_duration: Optional[float] = None,
    is_cancelled_cb: Optional[Callable[[], bool]] = None,
    on_progress: Optional[Callable[[str, Optional[str]], None]] = None,
) -> Dict[str, Any]:
    safe_url = validate_public_url(url)
    record_dir = os.path.join(job_dir, "raw_video")
    os.makedirs(record_dir, exist_ok=True)
    final_video_path = os.path.join(job_dir, "input", "raw-recording.webm")
    os.makedirs(os.path.dirname(final_video_path), exist_ok=True)

    actions_taken: List[Dict[str, Any]] = []
    scene_meta: Dict[str, Dict[str, Any]] = {}

    async with async_playwright() as pw:
        browser = await launch_chromium(pw)
        context = await create_recording_context(browser, record_dir)
        try:
            page = await context.new_page()
            if on_progress:
                on_progress("Navigating to target website...", None)
            await page.goto(safe_url, wait_until="domcontentloaded", timeout=25000)
            await wait_for_page_ready(page)

            if is_cancelled_cb and is_cancelled_cb():
                raise RuntimeError("Demonstration cancelled by user.")

            planned_actions: List[Dict[str, Any]] = []
            if demo_plan:
                for s_idx, step in enumerate(demo_plan.get("steps") or []):
                    scene_id = step.get("id") or f"scene-{s_idx + 1}"
                    scene_meta[scene_id] = {
                        "featureId": step.get("functionalityId"),
                        "featureName": step.get("feature") or scene_id,
                        "expectedOutcome": step.get("expectedOutcome"),
                    }
                    for a_idx, act in enumerate(step.get("actions") or []):
                        planned_actions.append(
                            {
                                **act,
                                "id": act.get("id") or f"{scene_id}-act-{a_idx + 1}",
                                "sceneId": scene_id,
                                "functionalityId": act.get("functionalityId")
                                or step.get("functionalityId"),
                                "expectedOutcome": act.get("expectedOutcome")
                                or step.get("expectedOutcome"),
                                "required": act.get("required", True),
                            }
                        )
            elif speech_segments:
                if on_progress:
                    on_progress("Synchronizing browser actions with speech timeline...", None)
                page_state = await capture_page_state(page)
                planned_actions = await generate_speech_sync_actions(
                    speech_segments, page.url, page_state
                )
                for idx, act in enumerate(planned_actions):
                    act.setdefault("id", f"speech-act-{idx + 1}")
                    act.setdefault("sceneId", act.get("segmentId") or f"scene-{idx + 1}")
            else:
                if on_progress:
                    on_progress("Analyzing script and page structure...", None)
                page_state = await capture_page_state(page)
                planned_actions = await generate_script_actions(
                    instructions, page.url, page_state
                )
                for idx, act in enumerate(planned_actions):
                    act.setdefault("id", f"script-act-{idx + 1}")
                    act.setdefault("sceneId", f"scene-{idx + 1}")

            planned_actions = validate_browser_actions(planned_actions)
            if not planned_actions:
                raise RuntimeError("No valid browser actions were generated for execution.")

            start_ms = time.time() * 1000.0
            consecutive_failures = 0

            for raw_action in planned_actions:
                if is_cancelled_cb and is_cancelled_cb():
                    raise RuntimeError("Demonstration cancelled by user.")
                if (time.time() * 1000.0 - start_ms) > MAX_EXECUTION_MS:
                    break
                if raw_action.get("action") == "done":
                    break

                action = dict(raw_action)
                target_start = action.get("targetStartTime")
                if isinstance(target_start, (int, float)) and target_start > 0:
                    target_ms = min(target_start * 1000.0, MAX_EXECUTION_MS - 2000)
                    elapsed_ms = time.time() * 1000.0 - start_ms
                    if target_ms > elapsed_ms:
                        await page.wait_for_timeout(int(target_ms - elapsed_ms))

                action["timestamp"] = round(time.time() * 1000.0 - start_ms)
                label = action.get("description") or (
                    f"{action['action']} ({action['selector']})"
                    if action.get("selector")
                    else action["action"]
                )
                if on_progress:
                    on_progress(f"Executing: {label}", label)

                text_blob = f"{action.get('selector', '')} {action.get('description', '')}"
                is_mutating = action.get("action") not in ("type", "select") and bool(
                    MUTATING_RE.search(text_blob)
                )
                max_attempts = 1 if is_mutating else 1 + MAX_ACTION_RETRIES
                last_err: Optional[Exception] = None
                succeeded = False

                for attempt in range(1, max_attempts + 1):
                    url_before = page.url
                    try:
                        dom_before = int(
                            await page.evaluate("() => (document.body && document.body.innerText ? document.body.innerText.length : 0)")
                        )
                    except Exception:
                        dom_before = 0

                    try:
                        atype = action["action"]
                        sel = action.get("selector") or ""
                        val = action.get("value")

                        if atype == "click":
                            if not sel:
                                raise ValueError("Missing selector for click")
                            if DESTRUCTIVE_RE.search(text_blob):
                                raise ValueError("Blocked potentially destructive or financial action.")
                            el = await resolve_locator(page, sel, action.get("description"), True)
                            await el.scroll_into_view_if_needed(timeout=3000)
                            box = await el.bounding_box()
                            if box:
                                action["coordinates"] = {
                                    "x": box["x"] + box["width"] / 2,
                                    "y": box["y"] + box["height"] / 2,
                                }
                                action["elementBounds"] = {
                                    "x": round(box["x"]),
                                    "y": round(box["y"]),
                                    "width": round(box["width"]),
                                    "height": round(box["height"]),
                                }

                            async def _do_click():
                                await page.wait_for_timeout(180)
                                if action.get("coordinates"):
                                    await _show_click_ripple(
                                        page,
                                        action["coordinates"]["x"],
                                        action["coordinates"]["y"],
                                    )
                                await el.click(timeout=5000)

                            await _with_temporary_highlight(el, "rgba(233, 149, 36, 0.85)", _do_click)
                            if page.url != url_before:
                                try:
                                    await page.wait_for_load_state("domcontentloaded", timeout=5000)
                                except Exception:
                                    pass
                                await wait_for_page_ready(page)
                            else:
                                await page.wait_for_timeout(250)

                        elif atype == "type":
                            if not sel or val is None:
                                raise ValueError("Missing selector or value for type")
                            el = await resolve_locator(page, sel, action.get("description"), True)
                            await el.scroll_into_view_if_needed(timeout=3000)
                            box = await el.bounding_box()
                            if box:
                                action["coordinates"] = {
                                    "x": box["x"] + box["width"] / 2,
                                    "y": box["y"] + box["height"] / 2,
                                }
                                action["elementBounds"] = {
                                    "x": round(box["x"]),
                                    "y": round(box["y"]),
                                    "width": round(box["width"]),
                                    "height": round(box["height"]),
                                }

                            async def _do_type():
                                await el.fill(val, timeout=5000)
                                cur = await el.input_value()
                                if cur != val:
                                    await el.click(timeout=2000)
                                    await el.fill("", timeout=2000)
                                    await el.press_sequentially(val, delay=20)

                            await _with_temporary_highlight(el, "rgba(245, 166, 35, 0.85)", _do_type)
                            await page.wait_for_timeout(200)

                        elif atype == "hover":
                            if not sel:
                                raise ValueError("Missing selector for hover")
                            el = await resolve_locator(page, sel, action.get("description"))
                            await el.scroll_into_view_if_needed(timeout=3000)
                            box = await el.bounding_box()
                            if box:
                                action["coordinates"] = {
                                    "x": box["x"] + box["width"] / 2,
                                    "y": box["y"] + box["height"] / 2,
                                }
                                action["elementBounds"] = {
                                    "x": round(box["x"]),
                                    "y": round(box["y"]),
                                    "width": round(box["width"]),
                                    "height": round(box["height"]),
                                }
                            await el.hover(timeout=4000)
                            await page.wait_for_timeout(250)

                        elif atype == "select":
                            if not sel or val is None:
                                raise ValueError("Missing selector or value for select")
                            el = await resolve_locator(page, sel, action.get("description"), True)
                            await el.scroll_into_view_if_needed(timeout=3000)
                            await el.select_option(val, timeout=4000)
                            await page.wait_for_timeout(250)

                        elif atype == "press":
                            if not val:
                                raise ValueError("Missing key for press")
                            if sel:
                                el = await resolve_locator(page, sel, action.get("description"))
                                await el.press(val, timeout=4000)
                            else:
                                await page.keyboard.press(val)
                            await page.wait_for_timeout(250)

                        elif atype == "scroll":
                            direction = (val or "down").lower()
                            await page.evaluate(
                                """(dir) => {
                                    const step = Math.max(400, Math.round(window.innerHeight * 0.85));
                                    const maxH = Math.max(document.documentElement.scrollHeight, document.body.scrollHeight);
                                    if (dir === "bottom") window.scrollTo({ top: maxH, behavior: "smooth" });
                                    else if (dir === "top") window.scrollTo({ top: 0, behavior: "smooth" });
                                    else if (dir === "up") window.scrollBy({ top: -step, behavior: "smooth" });
                                    else window.scrollBy({ top: step, behavior: "smooth" });
                                }""",
                                direction,
                            )
                            await page.wait_for_timeout(650)

                        elif atype == "wait":
                            ms = min(max(int(val or "800"), 100), 10000)
                            await page.wait_for_timeout(ms)

                        elif atype == "navigate":
                            if not val:
                                raise ValueError("Missing URL for navigate")
                            target = validate_public_url(val)
                            await page.goto(target, wait_until="domcontentloaded", timeout=20000)
                            await wait_for_page_ready(page)

                        elif atype in ("extract", "screenshot"):
                            await page.wait_for_timeout(200)

                        ver = await _verify_action_outcome(page, action, url_before, dom_before)
                        if not ver["verified"]:
                            raise RuntimeError(ver.get("reason") or "Outcome verification failed")

                        succeeded = True
                        action["retryCount"] = attempt - 1
                        break
                    except Exception as exc:
                        last_err = exc
                        if attempt < max_attempts:
                            await wait_for_page_ready(page)
                            if page.url != url_before:
                                succeeded = True
                                action["retryCount"] = attempt
                                break

                if succeeded:
                    action["success"] = True
                    action["status"] = "verified"
                    action["duration"] = round(time.time() * 1000.0 - start_ms - action["timestamp"])
                    actions_taken.append(action)
                    consecutive_failures = 0
                else:
                    msg = str(last_err or "Action failed.")
                    action["success"] = False
                    action["status"] = "failed"
                    action["error"] = msg
                    action["retryCount"] = max_attempts - 1
                    action["duration"] = round(time.time() * 1000.0 - start_ms - action["timestamp"])
                    actions_taken.append(action)
                    consecutive_failures += 1
                    if consecutive_failures >= 3:
                        raise RuntimeError(
                            f"Execution aborted after {consecutive_failures} consecutive action failures: {msg}"
                        )

            elapsed_total = time.time() * 1000.0 - start_ms
            is_script_mode = not demo_plan and not speech_segments
            hold_ms = 2000 if is_script_mode else 500
            min_end_ms = (
                min(target_total_duration * 1000.0 + 300, MAX_EXECUTION_MS)
                if target_total_duration
                else 0
            )
            remaining = max(hold_ms, int(min_end_ms - elapsed_total))
            await page.wait_for_timeout(remaining)

            video_handle = page.video
            await context.close()
            if video_handle:
                await video_handle.save_as(final_video_path)
        finally:
            try:
                await context.close()
            except Exception:
                pass
            try:
                await browser.close()
            except Exception:
                pass
            shutil.rmtree(record_dir, ignore_errors=True)

    # Build feature coverage & scene results
    scene_groups: Dict[str, List[Dict[str, Any]]] = {}
    for act in actions_taken:
        sid = act.get("sceneId") or "default-scene"
        scene_groups.setdefault(sid, []).append(act)

    scene_results: List[Dict[str, Any]] = []
    feature_coverage: List[Dict[str, Any]] = []
    for sid, acts in scene_groups.items():
        meta = scene_meta.get(sid, {})
        total = len(acts)
        ok = sum(1 for a in acts if a.get("success") is not False)
        status = "verified" if ok > 0 else "failed"
        start_t = acts[0].get("timestamp", 0)
        last_a = acts[-1]
        end_t = last_a.get("timestamp", start_t) + last_a.get("duration", 0)
        reason = (
            next((a.get("error") for a in acts if a.get("error")), "Scene actions failed.")
            if status == "failed"
            else None
        )
        feat_id = meta.get("featureId") or acts[0].get("functionalityId") or sid
        feat_name = meta.get("featureName") or acts[0].get("description") or sid
        scene_results.append(
            {
                "sceneId": sid,
                "featureId": feat_id,
                "featureName": feat_name,
                "startMs": start_t,
                "endMs": end_t,
                "status": status,
                "reason": reason,
            }
        )
        feature_coverage.append(
            {
                "featureId": feat_id,
                "featureName": feat_name,
                "sceneId": sid,
                "status": status,
                "reason": reason,
                "actionsTotal": total,
                "actionsSucceeded": ok,
            }
        )

    return {
        "raw_video_path": final_video_path if os.path.exists(final_video_path) else "",
        "actions_taken": actions_taken,
        "feature_coverage": feature_coverage,
        "scene_results": scene_results,
    }


async def verify_functionalities(
    website_url: str, functionalities: List[Dict[str, Any]]
) -> List[Dict[str, Any]]:
    if not functionalities:
        return []
    safe_url = validate_public_url(website_url)
    snapshots: List[Dict[str, Any]] = []

    async with async_playwright() as pw:
        browser = await launch_chromium(pw)
        context = await browser.new_context(viewport={"width": 1280, "height": 720})
        try:
            page = await context.new_page()
            await page.goto(safe_url, wait_until="domcontentloaded", timeout=20000)
            await wait_for_page_ready(page)

            snap = await page.evaluate(
                """() => ({
                    url: location.href,
                    title: document.title,
                    headings: Array.from(document.querySelectorAll('h1,h2,h3')).slice(0,15).map(h => (h.textContent||'').trim()).filter(Boolean),
                    links: Array.from(document.querySelectorAll('a[href]')).slice(0,30).map(a => ({ text: (a.textContent||'').trim().slice(0,60), href: a.getAttribute('href')||'' })),
                    buttons: Array.from(document.querySelectorAll('button,[role=button],input[type=submit]')).slice(0,30).map(b => (b.textContent || b.getAttribute('aria-label') || '').trim().slice(0,60)).filter(Boolean),
                    visibleText: (document.body ? document.body.innerText : '').replace(/\\s+/g,' ').trim().slice(0,3500)
                })"""
            )
            snapshots.append(snap)
        finally:
            await context.close()
            await browser.close()

    prompt = f"""
You are a strict QA verification engine for AutoDemo.ai.
Compare each reported functionality against the actual Playwright-inspected website evidence below.

REPORTED FUNCTIONALITIES:
{json.dumps([{"id": f["id"], "name": f["name"], "description": f["description"], "expectedBehaviour": f["expectedBehaviour"]} for f in functionalities], indent=2)}

OBSERVED WEBSITE SNAPSHOTS:
{json.dumps(snapshots, indent=2)[:24000]}

RULES:
- Classify each functionality strictly as "present", "missing", or "unverified".
- Return ONLY JSON:
{{
  "results": [
    {{
      "functionalityId": "func-1",
      "name": "...",
      "status": "present" | "missing" | "unverified",
      "reason": "Concrete explanation based on observed website evidence",
      "evidence": ["Specific observed link, text, or behavior"],
      "verificationMethod": "DOM & interactive inspection"
    }}
  ]
}}
"""
    ai_resp = await call_gemini_json(prompt)
    raw_results = ai_resp.get("results") if isinstance(ai_resp, dict) else []
    by_id = {r.get("functionalityId"): r for r in (raw_results or []) if isinstance(r, dict)}

    results: List[Dict[str, Any]] = []
    for fn in functionalities:
        r = by_id.get(fn["id"], {})
        st = r.get("status")
        if st not in ("present", "missing", "unverified"):
            st = "unverified"
        results.append(
            {
                "functionalityId": fn["id"],
                "name": fn["name"],
                "status": st,
                "reason": str(r.get("reason") or "Could not confirm in observed DOM."),
                "evidence": r.get("evidence") if isinstance(r.get("evidence"), list) else [],
                "verificationMethod": str(r.get("verificationMethod") or "DOM inspection"),
            }
        )
    return results
