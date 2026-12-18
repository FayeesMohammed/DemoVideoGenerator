import ipaddress
import os
import socket
from urllib.parse import urlparse

from playwright.async_api import Browser, BrowserContext, Page, Playwright, async_playwright

BLOCKED_HOSTNAMES = {
    "localhost",
    "localhost.localdomain",
    "ip6-localhost",
    "ip6-loopback",
    "metadata.google.internal",
    "169.254.169.254",
}


def validate_public_url(raw_url: str) -> str:
    parsed = urlparse(raw_url.strip())
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise ValueError("URL must be a valid http:// or https:// address.")

    host = parsed.hostname.lower()
    if host in BLOCKED_HOSTNAMES or host.endswith(".local") or host.endswith(".internal"):
        raise ValueError("Access to local or internal network hosts is not allowed.")

    try:
        infos = socket.getaddrinfo(host, None)
        for info in infos:
            ip_str = info[4][0]
            ip = ipaddress.ip_address(ip_str)
            if (
                ip.is_private
                or ip.is_loopback
                or ip.is_link_local
                or ip.is_reserved
                or ip.is_multicast
            ):
                raise ValueError("URL resolves to a restricted private or internal IP address.")
    except socket.gaierror:
        pass

    return parsed.geturl()


async def launch_chromium(pw: Playwright) -> Browser:
    """Launches headless Chromium tuned for Linux / Render 512MB RAM."""
    return await pw.chromium.launch(
        headless=True,
        args=[
            "--no-sandbox",
            "--disable-setuid-sandbox",
            "--disable-dev-shm-usage",
            "--disable-gpu",
            "--disable-extensions",
            "--no-first-run",
        ],
    )


async def create_recording_context(
    browser: Browser, record_dir: str
) -> BrowserContext:
    os.makedirs(record_dir, exist_ok=True)
    ctx = await browser.new_context(
        viewport={"width": 1280, "height": 720},
        device_scale_factor=1,
        record_video_dir=record_dir,
        record_video_size={"width": 1280, "height": 720},
    )

    async def _route_guard(route):
        req_url = route.request.url
        if req_url.startswith("http://") or req_url.startswith("https://"):
            try:
                validate_public_url(req_url)
            except ValueError:
                await route.abort("blockedbyclient")
                return
        await route.continue_()

    await ctx.route("**/*", _route_guard)
    return ctx


async def wait_for_page_ready(page: Page) -> None:
    try:
        await page.wait_for_load_state("networkidle", timeout=2500)
    except Exception:
        pass
    try:
        await page.evaluate(
            """async () => {
                if (document.fonts && document.fonts.ready) {
                    await Promise.race([
                        document.fonts.ready,
                        new Promise((r) => setTimeout(r, 1000))
                    ]);
                }
            }"""
        )
    except Exception:
        pass


async def capture_page_state(page: Page) -> str:
    return await page.evaluate(
        """() => {
            function isVisible(el) {
                const style = window.getComputedStyle(el);
                return style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0";
            }
            function cleanAttrs(el) {
                let s = "<" + el.tagName.toLowerCase();
                if (el.id) s += ' id="' + el.id + '"';
                if (el.className && typeof el.className === "string") {
                    const cls = el.className.split(" ").filter(Boolean).slice(0, 2).join(" ");
                    if (cls) s += ' class="' + cls + '"';
                }
                for (const attr of ["role", "aria-label", "name", "placeholder", "type"]) {
                    const v = el.getAttribute(attr);
                    if (v) s += ' ' + attr + '="' + v + '"';
                }
                if (el.tagName === "A") {
                    const href = el.getAttribute("href");
                    if (href) s += ' href="' + href + '"';
                }
                return s + ">";
            }
            function traverse(node, depth) {
                if (depth > 18 || !isVisible(node)) return "";
                if (node.children.length === 0 && node.textContent && node.textContent.trim()) {
                    const text = node.textContent.trim();
                    if (text.length < 200) {
                        return cleanAttrs(node) + text + "</" + node.tagName.toLowerCase() + ">";
                    }
                }
                let inner = "";
                for (const child of Array.from(node.children)) {
                    inner += traverse(child, depth + 1);
                }
                const tag = node.tagName.toLowerCase();
                if (inner.length > 0 || ["button", "a", "input", "select", "textarea"].includes(tag)) {
                    return cleanAttrs(node) + inner + "</" + tag + ">";
                }
                return "";
            }
            return traverse(document.body, 0);
        }"""
    )
