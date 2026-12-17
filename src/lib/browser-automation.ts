import { Browser, Page, BrowserContext, Locator, CDPSession } from "playwright";
import { execFile } from "child_process";
import path from "path";
import fs from "fs";
import { promisify } from "util";
import { generateScriptActions, generateSpeechSyncActions } from "./ai-agent";
import { launchBrowser } from "./browser-launcher";
import {
  BrowserAction,
  DemoPlan,
  FeatureCoverageItem,
  FeatureTrackingStatus,
  SceneExecutionResult,
  SpeechSegment,
} from "./demo-types";
import { isJobCancelled, markJobActionCompleted, updateJob } from "./job-manager";
import {
  acquireBrowserSlot,
  getVideoDir,
  isDestructiveOrFinancialLabel,
  isReadOnlyServerless,
  releaseBrowserSlot,
  toClientVideoUrl,
  validateBrowserActions,
  validatePublicUrl,
} from "./security";

const execFileAsync = promisify(execFile);
const MAX_EXECUTION_MS = 120_000;

export async function capturePageState(page: Page): Promise<string> {
  return await page.evaluate(() => {
    function isVisible(el: Element): boolean {
      const style = window.getComputedStyle(el);
      return (
        style.display !== "none" &&
        style.visibility !== "hidden" &&
        style.opacity !== "0"
      );
    }

    function cleanAttributes(el: Element): string {
      let str = `<${el.tagName.toLowerCase()}`;
      if (el.id) str += ` id="${el.id}"`;
      if (el.className && typeof el.className === "string") {
        const cls = el.className.split(" ").filter(Boolean).slice(0, 2).join(" ");
        if (cls) str += ` class="${cls}"`;
      }
      if (el.getAttribute("role")) str += ` role="${el.getAttribute("role")}"`;
      if (el.getAttribute("aria-label")) {
        str += ` aria-label="${el.getAttribute("aria-label")}"`;
      }
      if (el.getAttribute("name")) str += ` name="${el.getAttribute("name")}"`;
      if (el.getAttribute("placeholder")) {
        str += ` placeholder="${el.getAttribute("placeholder")}"`;
      }
      if (el.getAttribute("type")) str += ` type="${el.getAttribute("type")}"`;
      if (el.tagName === "A") str += ` href="${el.getAttribute("href")}"`;
      str += ">";
      return str;
    }

    function traverse(node: Element, depth: number): string {
      if (depth > 18 || !isVisible(node)) return "";

      if (
        node.children.length === 0 &&
        node.textContent &&
        node.textContent.trim().length > 0
      ) {
        const text = node.textContent.trim();
        if (text.length < 200) {
          return `${cleanAttributes(node)}${text}</${node.tagName.toLowerCase()}>`;
        }
      }

      let inner = "";
      for (const child of Array.from(node.children)) {
        inner += traverse(child, depth + 1);
      }

      const tag = node.tagName.toLowerCase();
      if (
        inner.length > 0 ||
        ["button", "a", "input", "select", "textarea"].includes(tag)
      ) {
        return `${cleanAttributes(node)}${inner}</${tag}>`;
      }

      return "";
    }

    return traverse(document.body, 0);
  });
}

const MAX_ACTION_RETRIES = isReadOnlyServerless() ? 1 : 2;
const ELEMENT_WAIT_MS = isReadOnlyServerless() ? 4000 : 8000;
const VERIFICATION_WAIT_MS = isReadOnlyServerless() ? 2500 : 5000;

function extractCandidateText(selector: string, description?: string): string | null {
  const hasText = selector.match(/:has-text\(["'](.+?)["']\)/i)?.[1];
  if (hasText) return hasText;
  const textSel = selector.match(/^text=(.+)$/i)?.[1];
  if (textSel) return textSel.replace(/^["']|["']$/g, "");
  const aria = selector.match(/aria-label=["'](.+?)["']/i)?.[1];
  if (aria) return aria;
  const placeholder = selector.match(/placeholder[*]?=["'](.+?)["']/i)?.[1];
  if (placeholder) return placeholder;
  return description?.trim() || null;
}

async function isLocatorOccluded(el: Locator): Promise<boolean> {
  return await el
    .evaluate((node) => {
      const rect = node.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return false;
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const hit = document.elementFromPoint(cx, cy);
      if (!hit) return false;
      return hit !== node && !node.contains(hit) && !hit.contains(node);
    })
    .catch(() => false);
}

/**
 * Resolves an interactive element using semantic priority:
 * 1. Accessible role + name
 * 2. Label
 * 3. Placeholder
 * 4. Visible text
 * 5. Test ID / DOM attribute
 * 6. CSS selector
 */
async function resolveLocator(
  page: Page,
  selector: string,
  description?: string,
  requireEnabled: boolean = false
): Promise<Locator> {
  const candidateText = extractCandidateText(selector, description);
  const candidates: Locator[] = [];

  if (candidateText) {
    candidates.push(
      page.getByRole("button", { name: candidateText }).first(),
      page.getByRole("link", { name: candidateText }).first(),
      page.getByRole("tab", { name: candidateText }).first(),
      page.getByRole("menuitem", { name: candidateText }).first(),
      page.getByLabel(candidateText, { exact: false }).first(),
      page.getByPlaceholder(candidateText, { exact: false }).first(),
      page.getByText(candidateText, { exact: false }).first()
    );
  }

  const testIdMatch = selector.match(/data-testid=["'](.+?)["']/i)?.[1];
  if (testIdMatch) {
    candidates.push(page.getByTestId(testIdMatch).first());
  }

  candidates.push(page.locator(selector).first());

  // Fast-path: check primary CSS/Playwright selector first if it's already visible
  const primary = page.locator(selector).first();
  try {
    await primary.waitFor({ state: "visible", timeout: Math.min(3500, ELEMENT_WAIT_MS) });
    if (!requireEnabled || (await primary.isEnabled().catch(() => true))) {
      return primary;
    }
  } catch {
    // Fall through to prioritized semantic candidates
  }

  const candidateTimeout = isReadOnlyServerless() ? 400 : 900;
  for (const loc of candidates) {
    try {
      const visible = await loc.isVisible({ timeout: candidateTimeout }).catch(() => false);
      if (!visible) continue;
      if (requireEnabled) {
        const enabled = await loc.isEnabled().catch(() => true);
        if (!enabled) continue;
      }
      await loc.scrollIntoViewIfNeeded({ timeout: 1500 }).catch(() => {});
      const occluded = await isLocatorOccluded(loc);
      if (!occluded) return loc;
    } catch {
      // Try next candidate
    }
  }

  // Final bounded wait on primary selector
  await primary.waitFor({ state: "visible", timeout: 2500 });
  return primary;
}

function isStateMutatingAction(action: BrowserAction): boolean {
  if (action.action === "type" || action.action === "select") return false;
  const text = `${action.selector || ""} ${action.description || ""} ${action.expectedOutcome || ""}`.toLowerCase();
  return /\b(submit|save|create|delete|remove|update|confirm|send|post|register|sign up|checkout|pay)\b/.test(
    text
  );
}

async function verifyActionOutcome(
  page: Page,
  action: BrowserAction,
  urlBefore: string,
  domLengthBefore: number
): Promise<{ verified: boolean; reason?: string }> {
  if (!action.expectedOutcome && action.action !== "navigate") {
    return { verified: true };
  }

  if (page.url() !== urlBefore) {
    return { verified: true };
  }

  if (action.expectedOutcome) {
    const keywords = action.expectedOutcome
      .split(/[^a-zA-Z0-9]+/)
      .filter((w) => w.length >= 4)
      .slice(0, 3);
    for (const kw of keywords) {
      const found = await page
        .getByText(kw, { exact: false })
        .first()
        .isVisible({ timeout: Math.min(1200, VERIFICATION_WAIT_MS) })
        .catch(() => false);
      if (found) return { verified: true };
    }
  }

  const domLengthAfter = await page
    .evaluate(() => document.body?.innerText?.length || 0)
    .catch(() => domLengthBefore);

  if (Math.abs(domLengthAfter - domLengthBefore) > 15) {
    return { verified: true };
  }

  // If no explicit keyword matched and URL didn't change, still treat navigationless UI updates as non-fatal
  // unless it was a navigate action that failed to move.
  if (action.action === "navigate" && action.value && !page.url().includes(action.value)) {
    return { verified: false, reason: `Navigation to ${action.value} did not complete.` };
  }
  return { verified: true };
}

async function withTemporaryHighlight(
  el: Locator,
  color: string,
  fn: () => Promise<void>
): Promise<void> {
  const prevShadow = await el
    .evaluate((node) => {
      const htmlEl = node as HTMLElement;
      const old = htmlEl.style.boxShadow;
      htmlEl.style.transition = "box-shadow 150ms ease";
      htmlEl.style.boxShadow = `0 0 0 3px ${color}`;
      return old;
    })
    .catch(() => "");

  try {
    await fn();
  } finally {
    await el
      .evaluate((node, oldShadow) => {
        (node as HTMLElement).style.boxShadow = oldShadow;
      }, prevShadow)
      .catch(() => {});
  }
}

/**
 * Renders a subtle, restrained circular ripple at (x, y) on click,
 * automatically cleaning up the DOM element after the animation completes.
 */
async function showClickRipple(page: Page, x: number, y: number): Promise<void> {
  await page
    .evaluate(
      ({ cx, cy }) => {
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
          position: fixed;
          left: ${cx}px;
          top: ${cy}px;
          width: 30px;
          height: 30px;
          border-radius: 9999px;
          border: 2px solid rgba(233, 149, 36, 0.85);
          background: rgba(255, 209, 102, 0.18);
          pointer-events: none;
          z-index: 2147483647;
          animation: autodemoRipple 420ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
        `;
        document.body.appendChild(ring);
        setTimeout(() => ring.remove(), 460);
      },
      { cx: Math.round(x), cy: Math.round(y) }
    )
    .catch(() => {});
}

async function waitForPageReady(page: Page): Promise<void> {
  await page
    .waitForLoadState("networkidle", {
      timeout: isReadOnlyServerless() ? 1200 : 2500,
    })
    .catch(() => {});
  await page
    .evaluate(async () => {
      if (document.fonts?.ready) {
        await Promise.race([
          document.fonts.ready,
          new Promise((r) => setTimeout(r, 1000)),
        ]);
      }
    })
    .catch(() => {});
}

export interface AgenticSessionOptions {
  jobId?: string;
  demoPlan?: DemoPlan;
  speechSegments?: SpeechSegment[];
  targetTotalDuration?: number;
  onProgress?: (message: string, currentAction?: string) => void;
}

export async function runAgenticSession(
  url: string,
  instructionsOrOptions: string | AgenticSessionOptions,
  maybeOptions?: AgenticSessionOptions
): Promise<{
  videoUrl: string;
  actionsTaken: BrowserAction[];
  featureCoverage: FeatureCoverageItem[];
  sceneResults: SceneExecutionResult[];
}> {
  const options: AgenticSessionOptions =
    typeof instructionsOrOptions === "string"
      ? maybeOptions || {}
      : instructionsOrOptions;
  const instructions =
    typeof instructionsOrOptions === "string" ? instructionsOrOptions : "";

  const parsedUrl = await validatePublicUrl(url);
  const videoDir = getVideoDir();
  acquireBrowserSlot();

  const sessionKey = options.jobId || `ts-${Date.now()}`;
  const jobTempDir = path.join(videoDir, `tmp-${sessionKey}`);
  fs.mkdirSync(jobTempDir, { recursive: true });

  const useCdpScreencast = isReadOnlyServerless();
  let browser: Browser | null = null;
  let context: BrowserContext | null = null;
  let page: Page | null = null;
  let cdpSession: CDPSession | null = null;
  let frameTimer: ReturnType<typeof setInterval> | null = null;
  let latestFrame: Buffer | null = null;
  const recordedFrames: Array<{ file: string; timeMs: number }> = [];
  let screencastStartMs = 0;
  const actionsTaken: BrowserAction[] = [];
  const sceneMeta = new Map<
    string,
    { featureId?: string; featureName: string; expectedOutcome?: string }
  >();
  const finalVideoName = useCdpScreencast
    ? `video-${sessionKey}.mp4`
    : `video-${sessionKey}.webm`;
  const finalVideoPath = path.join(videoDir, finalVideoName);

  const sessionStartMs = Date.now();
  try {
    const tLaunch = Date.now();
    options.onProgress?.("Launching browser session...");
    browser = await launchBrowser();
    const browserStartupMs = Date.now() - tLaunch;

    context = await browser.newContext(
      useCdpScreencast
        ? { viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 }
        : {
            viewport: { width: 1280, height: 720 },
            deviceScaleFactor: 1,
            recordVideo: {
              dir: jobTempDir,
              size: { width: 1280, height: 720 },
            },
          }
    );

    await context.route("**/*", async (route) => {
      const reqUrl = route.request().url();
      if (reqUrl.startsWith("http://") || reqUrl.startsWith("https://")) {
        try {
          await validatePublicUrl(reqUrl);
        } catch {
          await route.abort("blockedbyclient");
          return;
        }
      }
      await route.continue();
    });

    page = await context.newPage();

    const tLoad = Date.now();
    options.onProgress?.("Navigating to target website...");
    await page.goto(parsedUrl.toString(), {
      waitUntil: "domcontentloaded",
      timeout: useCdpScreencast ? 12000 : 25000,
    });
    await waitForPageReady(page);
    const pageLoadMs = Date.now() - tLoad;

    if (isJobCancelled(options.jobId)) {
      throw new Error("Demonstration cancelled by user.");
    }

    let plannedActions: BrowserAction[] = [];

    if (options.demoPlan) {
      plannedActions = options.demoPlan.steps.flatMap((step, sIdx) => {
        const sceneId = step.id || `scene-${sIdx + 1}`;
        sceneMeta.set(sceneId, {
          featureId: step.functionalityId,
          featureName: step.feature,
          expectedOutcome: step.expectedOutcome,
        });
        return step.actions.map((act, aIdx) => ({
          ...act,
          id: act.id || `${sceneId}-act-${aIdx + 1}`,
          sceneId,
          functionalityId: act.functionalityId || step.functionalityId,
          expectedOutcome: act.expectedOutcome || step.expectedOutcome,
          required: act.required ?? true,
          status: "planned" as FeatureTrackingStatus,
        }));
      });
    } else if (options.speechSegments && options.speechSegments.length > 0) {
      options.onProgress?.("Synchronizing browser actions with speech timeline...");
      const pageState = await capturePageState(page);
      plannedActions = await generateSpeechSyncActions(
        options.speechSegments,
        parsedUrl.toString(),
        pageState
      );
      plannedActions = plannedActions.map((act, idx) => ({
        ...act,
        id: act.id || `speech-act-${idx + 1}`,
        sceneId: act.sceneId || act.segmentId || `scene-${idx + 1}`,
        status: "planned" as FeatureTrackingStatus,
      }));
    } else {
      options.onProgress?.("Analyzing script and page structure...");
      const pageState = await capturePageState(page);
      plannedActions = await generateScriptActions(
        instructions,
        parsedUrl.toString(),
        pageState
      );
      plannedActions = plannedActions.map((act, idx) => ({
        ...act,
        id: act.id || `script-act-${idx + 1}`,
        sceneId: act.sceneId || `scene-${idx + 1}`,
        status: "planned" as FeatureTrackingStatus,
      }));
    }

    plannedActions = await validateBrowserActions(plannedActions);
    if (plannedActions.length === 0) {
      throw new Error("No valid browser actions were generated for execution.");
    }

    // Start CDP screencast AFTER page is loaded and plan is ready (avoids blank/loading frames)
    if (useCdpScreencast) {
      screencastStartMs = Date.now();
      cdpSession = await context.newCDPSession(page);
      cdpSession.on("Page.screencastFrame", async (ev) => {
        latestFrame = Buffer.from(ev.data, "base64");
        await cdpSession
          ?.send("Page.screencastFrameAck", { sessionId: ev.sessionId })
          .catch(() => {});
      });
      await cdpSession.send("Page.startScreencast", {
        format: "jpeg",
        quality: 85,
        maxWidth: 1280,
        maxHeight: 720,
        everyNthFrame: 1,
      });

      // Capture initial frame immediately
      const initShot = await page.screenshot({ type: "jpeg", quality: 85 }).catch(() => null);
      if (initShot) latestFrame = initShot;

      frameTimer = setInterval(() => {
        if (!latestFrame) return;
        const idx = recordedFrames.length;
        const frameFile = path.join(
          jobTempDir,
          `frame-${String(idx).padStart(5, "0")}.jpg`
        );
        try {
          fs.writeFileSync(frameFile, latestFrame);
          recordedFrames.push({
            file: frameFile,
            timeMs: Date.now() - screencastStartMs,
          });
        } catch {
          // Ignore write errors during cleanup
        }
      }, 80); // 12.5fps sampling -> exact duration via ffconcat -> normalized to 30fps CFR
    }

    const startTime = Date.now();
    const budgetRemaining = () =>
      useCdpScreencast
        ? Math.max(0, 38_000 - (Date.now() - sessionStartMs))
        : MAX_EXECUTION_MS - (Date.now() - startTime);
    let consecutiveFailures = 0;

    for (const rawAction of plannedActions) {
      if (isJobCancelled(options.jobId)) {
        throw new Error("Demonstration cancelled by user.");
      }
      if (budgetRemaining() <= 0) {
        console.warn("[Agent] Execution budget reached; finalizing recording.");
        break;
      }
      if (rawAction.action === "done") break;

      const action: BrowserAction = { ...rawAction, status: "executing" };

      if (typeof action.targetStartTime === "number" && action.targetStartTime > 0) {
        const targetMs = Math.min(action.targetStartTime * 1000, MAX_EXECUTION_MS - 2000);
        const elapsedMs = Date.now() - startTime;
        const maxWait = Math.max(0, Math.min(targetMs - elapsedMs, budgetRemaining() - 2000));
        if (maxWait > 0) {
          await page.waitForTimeout(maxWait);
        }
      }

      action.timestamp = Date.now() - startTime;
      const label =
        action.description ||
        `${action.action}${action.selector ? ` (${action.selector})` : ""}`;

      options.onProgress?.(`Executing: ${label}`, label);
      if (options.jobId) {
        updateJob(options.jobId, { currentAction: label });
      }

      const maxAttempts = isStateMutatingAction(action) ? 1 : 1 + MAX_ACTION_RETRIES;
      let lastErr: Error | null = null;
      let succeeded = false;

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (budgetRemaining() <= 0) break;
        const urlBeforeAttempt = page.url();
        const domBeforeAttempt = await page
          .evaluate(() => document.body?.innerText?.length || 0)
          .catch(() => 0);

        try {
          switch (action.action) {
          case "click": {
            if (!action.selector) throw new Error("Missing selector for click");
            if (isDestructiveOrFinancialLabel(`${action.selector} ${action.description || ""}`)) {
              throw new Error("Blocked potentially destructive or financial action.");
            }
            const el = await resolveLocator(page, action.selector, action.description);
            await el.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
            const box = await el.boundingBox();
            if (box) {
              action.coordinates = {
                x: box.x + box.width / 2,
                y: box.y + box.height / 2,
              };
              action.elementBounds = {
                x: Math.round(box.x),
                y: Math.round(box.y),
                width: Math.round(box.width),
                height: Math.round(box.height),
              };
            }
            const activePage = page;
            const urlBefore = activePage.url();
            await withTemporaryHighlight(el, "rgba(233, 149, 36, 0.85)", async () => {
              await activePage.waitForTimeout(180);
              if (action.coordinates) {
                await showClickRipple(activePage, action.coordinates.x, action.coordinates.y);
              }
              await el.click({ timeout: 5000 });
            });
            if (page.url() !== urlBefore) {
              await page.waitForLoadState("domcontentloaded", { timeout: 5000 }).catch(() => {});
              await waitForPageReady(page);
            } else {
              await page.waitForTimeout(250);
            }
            break;
          }

          case "type": {
            if (!action.selector || action.value === undefined) {
              throw new Error("Missing selector or value for type");
            }
            const el = await resolveLocator(page, action.selector, action.description);
            await el.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
            const box = await el.boundingBox();
            if (box) {
              action.coordinates = {
                x: box.x + box.width / 2,
                y: box.y + box.height / 2,
              };
              action.elementBounds = {
                x: Math.round(box.x),
                y: Math.round(box.y),
                width: Math.round(box.width),
                height: Math.round(box.height),
              };
            }
            await withTemporaryHighlight(el, "rgba(245, 166, 35, 0.85)", async () => {
              await el.fill(action.value!, { timeout: 5000 });
              const currentVal = await el.inputValue().catch(() => action.value);
              if (currentVal !== action.value) {
                await el.click({ timeout: 2000 });
                await el.fill("", { timeout: 2000 });
                await el.pressSequentially(action.value!, { delay: 20 });
              }
            });
            await page.waitForTimeout(200);
            break;
          }

          case "hover": {
            if (!action.selector) throw new Error("Missing selector for hover");
            const el = await resolveLocator(page, action.selector, action.description);
            await el.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
            const box = await el.boundingBox();
            if (box) {
              action.coordinates = {
                x: box.x + box.width / 2,
                y: box.y + box.height / 2,
              };
              action.elementBounds = {
                x: Math.round(box.x),
                y: Math.round(box.y),
                width: Math.round(box.width),
                height: Math.round(box.height),
              };
            }
            await el.hover({ timeout: 4000 });
            await page.waitForTimeout(250);
            break;
          }

          case "select": {
            if (!action.selector || action.value === undefined) {
              throw new Error("Missing selector or value for select");
            }
            const el = await resolveLocator(page, action.selector, action.description);
            await el.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
            const box = await el.boundingBox();
            if (box) {
              action.coordinates = {
                x: box.x + box.width / 2,
                y: box.y + box.height / 2,
              };
            }
            await el.selectOption(action.value, { timeout: 5000 });
            await page.waitForTimeout(250);
            break;
          }

          case "press": {
            if (!action.value) throw new Error("Missing key value for press");
            if (action.selector) {
              const el = await resolveLocator(page, action.selector, action.description);
              await el.press(action.value, { timeout: 4000 });
            } else {
              await page.keyboard.press(action.value);
            }
            await page.waitForTimeout(250);
            break;
          }

          case "scroll": {
            if (action.selector) {
              const targetEl = await resolveLocator(
                page,
                action.selector,
                action.description
              ).catch(() => null);
              if (targetEl) {
                await targetEl.evaluate((node: Element) => {
                  node.scrollIntoView({ behavior: "smooth", block: "start" });
                });
                await page.waitForTimeout(650);
                break;
              }
            }

            const direction = (action.value || "down").toLowerCase();
            await page.evaluate((dir) => {
              const step = Math.max(400, Math.round(window.innerHeight * 0.85));
              const canScrollWindow =
                document.documentElement.scrollHeight > window.innerHeight + 20 ||
                document.body.scrollHeight > window.innerHeight + 20;

              let container: HTMLElement | null = null;
              if (!canScrollWindow) {
                const candidates = Array.from(
                  document.querySelectorAll<HTMLElement>("main, [role='main'], div, section")
                );
                container =
                  candidates.find((el) => {
                    const style = window.getComputedStyle(el);
                    return (
                      (style.overflowY === "auto" || style.overflowY === "scroll") &&
                      el.scrollHeight > el.clientHeight + 20
                    );
                  }) || null;
              }

              const target: Window | HTMLElement = container || window;
              const maxScroll = container
                ? container.scrollHeight
                : Math.max(document.documentElement.scrollHeight, document.body.scrollHeight);

              if (dir === "bottom") {
                target.scrollTo({ top: maxScroll, behavior: "smooth" });
              } else if (dir === "top") {
                target.scrollTo({ top: 0, behavior: "smooth" });
              } else if (dir === "up") {
                target.scrollBy({ top: -step, behavior: "smooth" });
              } else {
                target.scrollBy({ top: step, behavior: "smooth" });
              }
            }, direction);
            await page.waitForTimeout(650);
            break;
          }

          case "wait": {
            const ms = Math.min(Math.max(parseInt(action.value || "800", 10), 100), 10000);
            await page.waitForTimeout(ms);
            break;
          }

          case "navigate": {
            if (!action.value) throw new Error("Missing URL for navigate");
            const target = await validatePublicUrl(action.value);
            await page.goto(target.toString(), {
              waitUntil: "domcontentloaded",
              timeout: 20000,
            });
            await waitForPageReady(page);
            break;
          }

          case "extract":
          case "screenshot": {
            await page.waitForTimeout(200);
            break;
          }
          }
          const verification = await verifyActionOutcome(
            page,
            action,
            urlBeforeAttempt,
            domBeforeAttempt
          );
          if (!verification.verified) {
            throw new Error(verification.reason || "Action outcome verification failed.");
          }

          succeeded = true;
          action.retryCount = attempt - 1;
          break;
        } catch (err: unknown) {
          lastErr = err instanceof Error ? err : new Error(String(err));
          if (attempt < maxAttempts) {
            console.warn(
              `[Agent] Attempt ${attempt}/${maxAttempts} failed (${label}): ${lastErr.message}. Rechecking state before retry...`
            );
            await waitForPageReady(page);
            const postWaitVerify = await verifyActionOutcome(
              page,
              action,
              urlBeforeAttempt,
              domBeforeAttempt
            );
            if (postWaitVerify.verified && page.url() !== urlBeforeAttempt) {
              succeeded = true;
              action.retryCount = attempt;
              break;
            }
          }
        }
      }

      if (succeeded) {
        action.success = true;
        action.status = "verified";
        action.duration = Date.now() - startTime - (action.timestamp || 0);
        actionsTaken.push(action);
        consecutiveFailures = 0;

        if (options.jobId) {
          markJobActionCompleted(options.jobId, label);
        }
      } else {
        const message = lastErr?.message || "Action failed.";
        console.error(`[Agent] Step failed (${label}): ${message}`);
        action.success = false;
        action.status = "failed";
        action.error = message;
        action.retryCount = maxAttempts - 1;
        action.duration = Date.now() - startTime - (action.timestamp || 0);
        actionsTaken.push(action);
        consecutiveFailures += 1;

        if (consecutiveFailures >= 3) {
          throw new Error(
            `Execution aborted after ${consecutiveFailures} consecutive action failures: ${message}`
          );
        }
      }
    }

    const elapsedTotal = Date.now() - startTime;
    const isScriptMode = !options.demoPlan && !options.speechSegments?.length;
    const postActionHoldMs = isScriptMode ? 2000 : 500;
    const minEndMs = options.targetTotalDuration
      ? Math.min(options.targetTotalDuration * 1000 + 300, MAX_EXECUTION_MS)
      : 0;
    const remainingMs = Math.min(
      Math.max(postActionHoldMs, minEndMs - elapsedTotal),
      Math.max(postActionHoldMs, budgetRemaining())
    );
    await page.waitForTimeout(remainingMs);
    const automationMs = Date.now() - startTime;

    if (useCdpScreencast) {
      if (frameTimer) {
        clearInterval(frameTimer);
        frameTimer = null;
      }
      if (cdpSession) {
        await cdpSession.send("Page.stopScreencast").catch(() => {});
      }
      if (recordedFrames.length === 0 && page) {
        const shot = await page.screenshot({ type: "jpeg", quality: 85 }).catch(() => null);
        if (shot) {
          const f = path.join(jobTempDir, "frame-00000.jpg");
          fs.writeFileSync(f, shot);
          recordedFrames.push({ file: f, timeMs: 0 });
        }
      }
      await context.close();
      context = null;

      if (recordedFrames.length > 0) {
        const endTimeMs = Math.max(
          Date.now() - screencastStartMs,
          recordedFrames[recordedFrames.length - 1].timeMs + 50
        );
        const concatLines: string[] = ["ffconcat version 1.0"];
        for (let i = 0; i < recordedFrames.length; i++) {
          const nextTime =
            i + 1 < recordedFrames.length ? recordedFrames[i + 1].timeMs : endTimeMs;
          const durSec = Math.max(0.033, (nextTime - recordedFrames[i].timeMs) / 1000);
          concatLines.push(`file '${recordedFrames[i].file.replace(/\\/g, "/")}'`);
          concatLines.push(`duration ${durSec.toFixed(4)}`);
        }
        concatLines.push(
          `file '${recordedFrames[recordedFrames.length - 1].file.replace(/\\/g, "/")}'`
        );

        const concatPath = path.join(jobTempDir, "frames.ffconcat");
        fs.writeFileSync(concatPath, concatLines.join("\n"), "utf8");

        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const ffmpegPath: string = require("@ffmpeg-installer/ffmpeg").path;
        await execFileAsync(ffmpegPath, [
          "-f",
          "concat",
          "-safe",
          "0",
          "-i",
          concatPath,
          "-vf",
          "scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,fps=30",
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-crf",
          "22",
          "-pix_fmt",
          "yuv420p",
          "-movflags",
          "+faststart",
          "-y",
          finalVideoPath,
        ]);
      }
    } else {
      const videoHandle = page.video();
      await context.close();
      context = null;

      if (videoHandle) {
        await videoHandle.saveAs(finalVideoPath);
      }
    }

    console.log(
      `[Perf] startup=${browserStartupMs}ms load=${pageLoadMs}ms automation=${automationMs}ms`
    );
  } finally {
    if (frameTimer) clearInterval(frameTimer);
    if (context) await context.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
    try {
      fs.rmSync(jobTempDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error
    }
    releaseBrowserSlot();
  }

  // Build feature coverage and scene execution summary
  const sceneGroups = new Map<string, BrowserAction[]>();
  for (const act of actionsTaken) {
    const sid = act.sceneId || "default-scene";
    const list = sceneGroups.get(sid) || [];
    list.push(act);
    sceneGroups.set(sid, list);
  }

  const sceneResults: SceneExecutionResult[] = [];
  const featureCoverage: FeatureCoverageItem[] = [];

  for (const [sceneId, acts] of sceneGroups.entries()) {
    const meta = sceneMeta.get(sceneId);
    const total = acts.length;
    const okCount = acts.filter((a) => a.success !== false).length;
    const status: FeatureTrackingStatus =
      okCount === total
        ? "verified"
        : okCount > 0
          ? "verified"
          : "failed";
    const startMs = acts[0]?.timestamp ?? 0;
    const lastAct = acts[acts.length - 1];
    const endMs = (lastAct?.timestamp ?? startMs) + (lastAct?.duration ?? 0);
    const reason =
      status === "failed"
        ? acts.find((a) => a.error)?.error || "Scene actions failed."
        : undefined;

    sceneResults.push({
      sceneId,
      featureId: meta?.featureId || acts[0]?.functionalityId,
      featureName: meta?.featureName || acts[0]?.description || sceneId,
      startMs,
      endMs,
      status,
      reason,
    });

    featureCoverage.push({
      featureId: meta?.featureId || acts[0]?.functionalityId || sceneId,
      featureName: meta?.featureName || acts[0]?.description || sceneId,
      sceneId,
      status,
      reason,
      actionsTotal: total,
      actionsSucceeded: okCount,
    });
  }

  if (!fs.existsSync(finalVideoPath)) {
    return { videoUrl: "", actionsTaken, featureCoverage, sceneResults };
  }

  return {
    videoUrl: toClientVideoUrl(finalVideoPath, finalVideoName),
    actionsTaken,
    featureCoverage,
    sceneResults,
  };
}
