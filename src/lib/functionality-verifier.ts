import { Browser, BrowserContext, Page } from "playwright";
import { callGeminiJson } from "./ai-agent";
import { launchBrowser } from "./browser-launcher";
import {
  Functionality,
  FunctionalityVerification,
} from "./demo-types";
import { isJobCancelled } from "./job-manager";
import {
  acquireBrowserSlot,
  isDestructiveOrFinancialLabel,
  releaseBrowserSlot,
  validatePublicUrl,
} from "./security";

interface InspectedPageSnapshot {
  url: string;
  title: string;
  navigationLinks: Array<{ text: string; href: string }>;
  interactiveControls: Array<{
    tag: string;
    type?: string;
    text: string;
    ariaLabel?: string;
    placeholder?: string;
    id?: string;
  }>;
  visibleTextSample: string;
  safeInteractionObservations: string[];
}

interface GeminiVerificationResponse {
  results?: Array<{
    functionalityId?: string;
    name?: string;
    status?: "present" | "missing" | "unverified";
    reason?: string;
    evidence?: string[];
    verificationMethod?: string;
  }>;
}

async function inspectCurrentPage(page: Page): Promise<InspectedPageSnapshot> {
  return await page.evaluate(() => {
    const isVisible = (el: Element): boolean => {
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return (
        style.display !== "none" &&
        style.visibility !== "hidden" &&
        style.opacity !== "0" &&
        rect.width > 0 &&
        rect.height > 0
      );
    };

    const navigationLinks = Array.from(document.querySelectorAll("a[href]"))
      .filter(isVisible)
      .slice(0, 40)
      .map((a) => ({
        text: (a.textContent || "").trim().replace(/\s+/g, " ").slice(0, 80),
        href: (a as HTMLAnchorElement).href,
      }))
      .filter((l) => l.text.length > 0 || l.href.length > 0);

    const interactiveControls = Array.from(
      document.querySelectorAll(
        'button, input, select, textarea, [role="button"], [role="tab"], [role="menuitem"]'
      )
    )
      .filter(isVisible)
      .slice(0, 60)
      .map((el) => ({
        tag: el.tagName.toLowerCase(),
        type: el.getAttribute("type") || undefined,
        text: (el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 80),
        ariaLabel: el.getAttribute("aria-label") || undefined,
        placeholder: el.getAttribute("placeholder") || undefined,
        id: el.id || undefined,
      }));

    const visibleTextSample = (document.body?.innerText || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 3500);

    return {
      url: window.location.href,
      title: document.title,
      navigationLinks,
      interactiveControls,
      visibleTextSample,
      safeInteractionObservations: [],
    };
  });
}

function scoreLinkRelevance(
  linkText: string,
  href: string,
  functionalities: Functionality[]
): number {
  const target = `${linkText} ${href}`.toLowerCase();
  let score = 0;
  for (const fn of functionalities) {
    const words = `${fn.name} ${fn.description}`
      .toLowerCase()
      .split(/\W+/)
      .filter((w) => w.length > 3);
    for (const w of words) {
      if (target.includes(w)) score += 1;
    }
  }
  return score;
}

async function performSafeProbeInteractions(
  page: Page,
  snapshot: InspectedPageSnapshot
): Promise<string[]> {
  const observations: string[] = [];

  // Check for auth/captcha/paywall signals
  const lowerText = snapshot.visibleTextSample.toLowerCase();
  if (
    /\b(sign in|log in|login required|verify you are human|captcha|recaptcha|turnstile)\b/.test(
      lowerText
    )
  ) {
    observations.push(
      "Page contains authentication or anti-bot/CAPTCHA indicators that may restrict unauthenticated verification."
    );
  }

  // Safely test non-destructive UI controls (tabs, search inputs, etc.)
  const tabControls = snapshot.interactiveControls.filter(
    (c) =>
      (c.tag === "button" || c.type === "button") &&
      c.text.length > 0 &&
      !isDestructiveOrFinancialLabel(c.text)
  );

  for (const ctrl of tabControls.slice(0, 2)) {
    try {
      const locator = ctrl.id
        ? page.locator(`#${CSS.escape(ctrl.id)}`).first()
        : page.getByRole("button", { name: ctrl.text }).first();

      if (await locator.isVisible({ timeout: 1500 })) {
        const beforeUrl = page.url();
        await locator.click({ timeout: 2000 });
        await page.waitForTimeout(400);
        const afterUrl = page.url();
        observations.push(
          `Clicked safe control "${ctrl.text}" (${
            beforeUrl !== afterUrl ? `navigated to ${afterUrl}` : "DOM updated in-place"
          }).`
        );
      }
    } catch {
      // Non-fatal probe failure
    }
  }

  return observations;
}

/**
 * Inspects the live website using Playwright and verifies each reported
 * functionality as "present", "missing", or "unverified".
 */
export async function verifyFunctionalities(
  rawUrl: string,
  functionalities: Functionality[],
  jobId?: string,
  onProgress?: (message: string) => void
): Promise<FunctionalityVerification[]> {
  const parsedUrl = await validatePublicUrl(rawUrl);
  acquireBrowserSlot();

  let browser: Browser | null = null;
  let context: BrowserContext | null = null;

  try {
    onProgress?.("Inspecting website...");
    browser = await launchBrowser();

    context = await browser.newContext({
      viewport: { width: 1280, height: 720 },
    });

    // SSRF guard on all browser requests & redirects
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

    const page = await context.newPage();
    await page.goto(parsedUrl.toString(), {
      waitUntil: "domcontentloaded",
      timeout: 12000,
    });
    await page.waitForLoadState("networkidle", { timeout: 1500 }).catch(() => {});

    if (isJobCancelled(jobId)) {
      throw new Error("Verification cancelled by user.");
    }

    const snapshots: InspectedPageSnapshot[] = [];
    const homeSnapshot = await inspectCurrentPage(page);
    homeSnapshot.safeInteractionObservations =
      homeSnapshot.interactiveControls.length > 0
        ? await performSafeProbeInteractions(page, homeSnapshot)
        : [];
    snapshots.push(homeSnapshot);

    // Explore up to 2 relevant same-origin navigation links
    onProgress?.("Verifying functionalities across relevant pages...");
    const sameOriginLinks = homeSnapshot.navigationLinks
      .filter((l) => {
        try {
          const u = new URL(l.href);
          return (
            u.origin === parsedUrl.origin &&
            u.href !== parsedUrl.toString() &&
            !isDestructiveOrFinancialLabel(l.text)
          );
        } catch {
          return false;
        }
      })
      .map((l) => ({
        ...l,
        score: scoreLinkRelevance(l.text, l.href, functionalities),
      }))
      .sort((a, b) => b.score - a.score);

    const visitedUrls = new Set<string>([parsedUrl.toString()]);
    for (const link of sameOriginLinks.slice(0, 2)) {
      if (isJobCancelled(jobId)) {
        throw new Error("Verification cancelled by user.");
      }
      if (visitedUrls.has(link.href)) continue;
      visitedUrls.add(link.href);

      try {
        await page.goto(link.href, {
          waitUntil: "domcontentloaded",
          timeout: 8000,
        });
        await page.waitForLoadState("networkidle", { timeout: 1000 }).catch(() => {});
        const snap = await inspectCurrentPage(page);
        snapshots.push(snap);
      } catch {
        // Ignore individual subpage load failure
      }
    }

    const prompt = `
You are a strict QA verification engine for AutoDemo.ai.
Compare the functionalities extracted from the user's report against the ACTUAL website evidence captured by Playwright.

FUNCTIONALITIES TO VERIFY:
${JSON.stringify(
  functionalities.map((f) => ({
    id: f.id,
    name: f.name,
    description: f.description,
    expectedBehaviour: f.expectedBehaviour,
    userJourney: f.userJourney,
  })),
  null,
  2
)}

CAPTURED WEBSITE EVIDENCE (${snapshots.length} page(s) inspected):
${JSON.stringify(snapshots, null, 2).slice(0, 32000)}

CLASSIFICATION RULES:
1. "present": The functionality was clearly identified on the inspected pages with matching controls/flows/content.
2. "missing": Relevant pages and navigation were inspected, and no corresponding UI, route, or implementation exists on the website.
3. "unverified": Cannot be reliably confirmed due to authentication/login wall, CAPTCHA, external payment gate, missing interaction access, or insufficient evidence. Do NOT mark something "missing" if it is simply behind login or not yet reachable.
4. Do NOT claim to verify backend databases or server-side internals from visible HTML alone.

Return ONLY a JSON object with this schema:
{
  "results": [
    {
      "functionalityId": "func-1",
      "name": "Functionality name",
      "status": "present" | "missing" | "unverified",
      "reason": "Clear, concise explanation referencing observed evidence",
      "evidence": ["Observed element or page fact 1", "..."],
      "verificationMethod": "DOM inspection & navigation check"
    }
  ]
}
`;

    const aiResp = await callGeminiJson<GeminiVerificationResponse>(prompt);
    const resultMap = new Map(
      (aiResp.results || []).map((r) => [r.functionalityId, r])
    );

    return functionalities.map((fn) => {
      const matched = resultMap.get(fn.id);
      const status =
        matched?.status === "present" ||
        matched?.status === "missing" ||
        matched?.status === "unverified"
          ? matched.status
          : "unverified";

      return {
        functionalityId: fn.id,
        name: fn.name,
        status,
        reason:
          matched?.reason ||
          "Insufficient observable evidence during automated inspection.",
        evidence: Array.isArray(matched?.evidence)
          ? matched.evidence.map(String)
          : [],
        verificationMethod:
          matched?.verificationMethod || "Playwright DOM & navigation inspection",
      };
    });
  } finally {
    if (context) await context.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
    releaseBrowserSlot();
  }
}
