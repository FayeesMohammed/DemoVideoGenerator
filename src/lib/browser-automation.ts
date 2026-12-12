import { Browser, Page, BrowserContext, Locator, CDPSession } from "playwright";
import { execFile } from "child_process";
import path from "path";
import fs from "fs";
import { promisify } from "util";
import { generateScriptActions, generateSpeechSyncActions } from "./ai-agent";
import { launchBrowser } from "./browser-launcher";
import { BrowserAction, DemoPlan, SpeechSegment } from "./demo-types";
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

/**
 * Resolves a Playwright locator with bounded semantic fallback if the primary
 * CSS/Playwright selector is not immediately visible.
 */
async function resolveLocator(
  page: Page,
  selector: string,
  description?: string
): Promise<Locator> {
  const primary = page.locator(selector).first();
  try {
    await primary.waitFor({ state: "visible", timeout: 5000 });
    return primary;
  } catch {
    // Bounded semantic fallback using quoted text or description keywords
    const textMatch = selector.match(/:has-text\(["'](.+?)["']\)/i);
    const labelCandidate = textMatch?.[1] || description;
    if (labelCandidate) {
      const byRoleBtn = page
        .getByRole("button", { name: labelCandidate })
        .first();
      if (await byRoleBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
        return byRoleBtn;
      }
      const byRoleLink = page
        .getByRole("link", { name: labelCandidate })
        .first();
      if (await byRoleLink.isVisible({ timeout: 1500 }).catch(() => false)) {
        return byRoleLink;
      }
      const byText = page.getByText(labelCandidate, { exact: false }).first();
      if (await byText.isVisible({ timeout: 1500 }).catch(() => false)) {
        return byText;
      }
    }
    // Re-throw via primary wait so caller receives a clear selector error
    await primary.waitFor({ state: "visible", timeout: 2000 });
    return primary;
  }
}

export interface AgenticSessionOptions {
  jobId?: string;
  demoPlan?: DemoPlan;
  speechSegments?: SpeechSegment[];
  targetTotalDuration?: number; // seconds
  onProgress?: (message: string, currentAction?: string) => void;
}

export async function runAgenticSession(
  url: string,
  instructionsOrOptions: string | AgenticSessionOptions,
  maybeOptions?: AgenticSessionOptions
): Promise<{ videoUrl: string; actionsTaken: BrowserAction[] }> {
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
  let frameCount = 0;
  const actionsTaken: BrowserAction[] = [];
  const finalVideoName = useCdpScreencast
    ? `video-${sessionKey}.mp4`
    : `video-${sessionKey}.webm`;
  const finalVideoPath = path.join(videoDir, finalVideoName);

  try {
    options.onProgress?.("Launching browser session...");

    browser = await launchBrowser();

    context = await browser.newContext(
      useCdpScreencast
        ? { viewport: { width: 1280, height: 720 } }
        : {
            viewport: { width: 1280, height: 720 },
            recordVideo: {
              dir: jobTempDir,
              size: { width: 1280, height: 720 },
            },
          }
    );

    // SSRF protection for all outgoing requests & redirects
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

    if (useCdpScreencast) {
      cdpSession = await context.newCDPSession(page);
      cdpSession.on("Page.screencastFrame", async (ev) => {
        latestFrame = Buffer.from(ev.data, "base64");
        await cdpSession
          ?.send("Page.screencastFrameAck", { sessionId: ev.sessionId })
          .catch(() => {});
      });
      await cdpSession.send("Page.startScreencast", {
        format: "jpeg",
        quality: 80,
        maxWidth: 1280,
        maxHeight: 720,
        everyNthFrame: 1,
      });
      frameTimer = setInterval(() => {
        if (!latestFrame) return;
        const frameFile = path.join(
          jobTempDir,
          `frame-${String(frameCount++).padStart(5, "0")}.jpg`
        );
        try {
          fs.writeFileSync(frameFile, latestFrame);
        } catch {
          // Ignore write failure if cleaning up
        }
      }, 100);
    }

    options.onProgress?.("Navigating to target website...");
    await page.goto(parsedUrl.toString(), {
      waitUntil: "domcontentloaded",
      timeout: 30000,
    });
    // Condition-based readiness instead of fixed 3000ms wait
    await page.waitForLoadState("networkidle", { timeout: 3500 }).catch(() => {});

    if (isJobCancelled(options.jobId)) {
      throw new Error("Demonstration cancelled by user.");
    }

    // Determine actions: from approved DemoPlan, SpeechSegments, or script planner
    let plannedActions: BrowserAction[] = [];
    if (options.demoPlan) {
      plannedActions = options.demoPlan.steps.flatMap((step) => step.actions);
    } else if (options.speechSegments && options.speechSegments.length > 0) {
      options.onProgress?.("Synchronizing browser actions with speech timeline...");
      const pageState = await capturePageState(page);
      plannedActions = await generateSpeechSyncActions(
        options.speechSegments,
        parsedUrl.toString(),
        pageState
      );
    } else {
      options.onProgress?.("Analyzing script and page structure...");
      const pageState = await capturePageState(page);
      plannedActions = await generateScriptActions(
        instructions,
        parsedUrl.toString(),
        pageState
      );
    }

    plannedActions = await validateBrowserActions(plannedActions);
    if (plannedActions.length === 0) {
      throw new Error("No valid browser actions were generated for execution.");
    }

    const startTime = Date.now();
    let consecutiveFailures = 0;

    for (const rawAction of plannedActions) {
      if (isJobCancelled(options.jobId)) {
        throw new Error("Demonstration cancelled by user.");
      }
      if (Date.now() - startTime > MAX_EXECUTION_MS) {
        console.warn("[Agent] Execution timeout reached; finalizing recording.");
        break;
      }
      if (rawAction.action === "done") break;

      const action: BrowserAction = { ...rawAction };

      // Synchronize with targetStartTime when executing Speech Script Mode
      if (typeof action.targetStartTime === "number" && action.targetStartTime > 0) {
        const targetMs = Math.min(action.targetStartTime * 1000, MAX_EXECUTION_MS - 2000);
        const elapsedMs = Date.now() - startTime;
        if (targetMs > elapsedMs) {
          await page.waitForTimeout(targetMs - elapsedMs);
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

      try {
        switch (action.action) {
          case "click": {
            if (!action.selector) throw new Error("Missing selector for click");
            if (isDestructiveOrFinancialLabel(`${action.selector} ${action.description || ""}`)) {
              throw new Error("Blocked potentially destructive or financial action.");
            }
            const el = await resolveLocator(page, action.selector, action.description);
            const box = await el.boundingBox();
            if (box) {
              action.coordinates = {
                x: box.x + box.width / 2,
                y: box.y + box.height / 2,
              };
            }
            await el.evaluate((node) => {
              (node as HTMLElement).style.outline = "2px solid #ef4444";
            }).catch(() => {});
            await page.waitForTimeout(250);
            const urlBefore = page.url();
            await el.click({ timeout: 5000 });
            // Wait briefly for navigation or DOM settle
            if (page.url() !== urlBefore) {
              await page.waitForLoadState("domcontentloaded", { timeout: 5000 }).catch(() => {});
            } else {
              await page.waitForTimeout(400);
            }
            break;
          }

          case "type": {
            if (!action.selector || action.value === undefined) {
              throw new Error("Missing selector or value for type");
            }
            const el = await resolveLocator(page, action.selector, action.description);
            const box = await el.boundingBox();
            if (box) {
              action.coordinates = {
                x: box.x + box.width / 2,
                y: box.y + box.height / 2,
              };
            }
            await el.evaluate((node) => {
              (node as HTMLElement).style.outline = "2px solid #3b82f6";
            }).catch(() => {});
            await el.fill(action.value, { timeout: 5000 });
            await page.waitForTimeout(300);
            break;
          }

          case "hover": {
            if (!action.selector) throw new Error("Missing selector for hover");
            const el = await resolveLocator(page, action.selector, action.description);
            const box = await el.boundingBox();
            if (box) {
              action.coordinates = {
                x: box.x + box.width / 2,
                y: box.y + box.height / 2,
              };
            }
            await el.hover({ timeout: 4000 });
            await page.waitForTimeout(350);
            break;
          }

          case "select": {
            if (!action.selector || action.value === undefined) {
              throw new Error("Missing selector or value for select");
            }
            const el = await resolveLocator(page, action.selector, action.description);
            const box = await el.boundingBox();
            if (box) {
              action.coordinates = {
                x: box.x + box.width / 2,
                y: box.y + box.height / 2,
              };
            }
            await el.selectOption(action.value, { timeout: 5000 });
            await page.waitForTimeout(300);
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
            await page.waitForTimeout(350);
            break;
          }

          case "scroll": {
            if (action.value === "bottom") {
              await page.evaluate(() =>
                window.scrollTo({ top: document.body.scrollHeight, behavior: "smooth" })
              );
            } else if (action.value === "top") {
              await page.evaluate(() =>
                window.scrollTo({ top: 0, behavior: "smooth" })
              );
            } else if (action.value === "up") {
              await page.mouse.wheel(0, -500);
            } else {
              await page.mouse.wheel(0, 500);
            }
            await page.waitForTimeout(450);
            break;
          }

          case "wait": {
            const ms = Math.min(Math.max(parseInt(action.value || "1000", 10), 100), 10000);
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
            await page.waitForLoadState("networkidle", { timeout: 2500 }).catch(() => {});
            break;
          }

          case "extract":
          case "screenshot": {
            await page.waitForTimeout(250);
            break;
          }
        }

        action.success = true;
        action.duration = Date.now() - startTime - (action.timestamp || 0);
        actionsTaken.push(action);
        consecutiveFailures = 0;

        if (options.jobId) {
          markJobActionCompleted(options.jobId, label);
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[Agent] Step failed (${label}): ${message}`);
        action.success = false;
        action.error = message;
        action.duration = Date.now() - startTime - (action.timestamp || 0);
        actionsTaken.push(action);
        consecutiveFailures += 1;

        // Avoid blindly continuing after repeated critical failures
        if (consecutiveFailures >= 3) {
          throw new Error(`Execution aborted after ${consecutiveFailures} consecutive action failures: ${message}`);
        }
      }
    }

    // Ensure recording covers target narration duration or brief settle wait
    const elapsedTotal = Date.now() - startTime;
    const minEndMs = options.targetTotalDuration
      ? Math.min(options.targetTotalDuration * 1000 + 500, MAX_EXECUTION_MS)
      : 0;
    const remainingMs = Math.max(1500, minEndMs - elapsedTotal);
    await page.waitForTimeout(remainingMs);

    if (useCdpScreencast) {
      if (frameTimer) {
        clearInterval(frameTimer);
        frameTimer = null;
      }
      if (cdpSession) {
        await cdpSession.send("Page.stopScreencast").catch(() => {});
      }
      if (frameCount === 0 && page) {
        const shot = await page.screenshot({ type: "jpeg", quality: 80 }).catch(() => null);
        if (shot) {
          fs.writeFileSync(path.join(jobTempDir, "frame-00000.jpg"), shot);
          frameCount = 1;
        }
      }
      await context.close();
      context = null;

      if (frameCount > 0) {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const ffmpegPath: string = require("@ffmpeg-installer/ffmpeg").path;
        await execFileAsync(ffmpegPath, [
          "-framerate",
          "10",
          "-i",
          path.join(jobTempDir, "frame-%05d.jpg"),
          "-vf",
          "scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2",
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-crf",
          "24",
          "-pix_fmt",
          "yuv420p",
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

  if (!fs.existsSync(finalVideoPath)) {
    return { videoUrl: "", actionsTaken };
  }

  return { videoUrl: toClientVideoUrl(finalVideoPath, finalVideoName), actionsTaken };
}
