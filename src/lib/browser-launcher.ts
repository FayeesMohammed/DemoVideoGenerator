import { Browser, chromium } from "playwright";
import { isReadOnlyServerless } from "./security";

/**
 * Launches headless Chromium using standard Playwright locally, or
 * @sparticuz/chromium on read-only serverless runtimes such as Vercel.
 */
export async function launchBrowser(): Promise<Browser> {
  if (isReadOnlyServerless()) {
    const sparticuz = (await import("@sparticuz/chromium")).default;
    const executablePath = await sparticuz.executablePath();
    return await chromium.launch({
      args: sparticuz.args,
      executablePath,
      headless: true,
    });
  }

  return await chromium.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  });
}
