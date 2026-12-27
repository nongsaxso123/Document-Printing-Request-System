/**
 * FR-06 — Request Form PDF generation.
 *
 * Rather than duplicating the printable markup in a separate template, this
 * launches a headless Chromium (via puppeteer-core against the system
 * `chromium` package — see Dockerfile) and navigates it to the *real*,
 * already-built printable page (requester/request-submitted or
 * officer/request-form-view), forwarding the caller's session cookie so
 * that page's own fetch()+render() logic populates real data exactly like
 * it does in a normal browser. emulateMediaType("print") then applies the
 * same @media print CSS a browser's own print dialog would use — so the
 * PDF always matches what "Print Request Form" produces, with zero risk of
 * the two drifting apart over time.
 *
 * Resource limits (the app container has 1 GB of RAM and each Chromium
 * takes ~150-250 MB):
 * - pdfLimiter: 10 PDFs per minute per account (429 above that).
 * - At most PDF_CONCURRENCY Chromiums at once (default 2); further jobs
 *   wait in line. If PDF_MAX_WAITING jobs are already waiting, the caller
 *   gets 503 "busy" instead of piling up more.
 * - Every step has a 20 s timeout, so a stuck page can't hold a slot forever.
 */

const puppeteer = require("puppeteer-core");
const { createLimiter } = require("./rateLimit");

const CHROMIUM_PATH = process.env.CHROMIUM_PATH || "/usr/bin/chromium";
const PORT = process.env.PORT || 3000;
const ORIGIN = `http://localhost:${PORT}`;
const TIMEOUT_MS = 20000;

// One A4 page at 96 dpi (297 mm), and how far the form may be shrunk to fit
// on it. A request with a full sign-off history (approved, printed, picked
// up) or a long item list is taller than one page at 100%.
const A4_HEIGHT_PX = 1122;
const MIN_SCALE = 0.6;

function pdfPageCount(pdfData) {
  return (Buffer.from(pdfData).toString("latin1").match(/\/Type\s*\/Page[^s]/g) || []).length;
}
const CONCURRENCY = Math.max(1, Number.parseInt(process.env.PDF_CONCURRENCY || "2", 10) || 2);
const MAX_WAITING = 10;

// Shared by the requester and officer PDF routes, so one account gets one
// budget across both.
const pdfLimiter = createLimiter({
  windowMs: 60 * 1000,
  max: 10,
  key: (req) => req.user && req.user.email,
  name: "pdf"
});

// Tiny semaphore: run() waits for a free slot, then runs the job.
let running = 0;
const waiting = [];

function acquire() {
  if (running < CONCURRENCY) {
    running++;
    return Promise.resolve();
  }
  if (waiting.length >= MAX_WAITING) {
    const err = new Error("PDF generator busy");
    err.status = 503;
    return Promise.reject(err);
  }
  return new Promise((resolve) => waiting.push(resolve));
}

function release() {
  const next = waiting.shift();
  if (next) next(); // hand the slot straight to the next job
  else running--;
}

// Only the session cookie goes to the headless browser, never the user's
// other cookies.
function sessionCookieValue(cookieHeader) {
  for (const part of String(cookieHeader || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === "connect.sid") return part.slice(i + 1).trim();
  }
  return null;
}

async function renderOnce(path, cookieHeader) {
  const browser = await puppeteer.launch({
    executablePath: CHROMIUM_PATH,
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
    timeout: TIMEOUT_MS
  });

  try {
    const sid = sessionCookieValue(cookieHeader);
    if (sid) {
      // Scoped to localhost: the cookie can only ever go back to this app.
      await browser.setCookie({ name: "connect.sid", value: sid, domain: "localhost", path: "/", httpOnly: true });
    }
    const page = await browser.newPage();
    page.setDefaultTimeout(TIMEOUT_MS);
    // A4 width, so the height measured below matches the printed layout.
    await page.setViewport({ width: 794, height: A4_HEIGHT_PX });
    // The PDF only needs our own pages, scripts, styles and fonts (Sarabun
    // is self-hosted). Anything else (Google Fonts, avatars) is dropped.
    await page.setRequestInterception(true);
    page.on("request", (req) => {
      const url = req.url();
      if (url.startsWith(ORIGIN + "/") || url.startsWith("data:")) req.continue();
      else req.abort();
    });
    const navResponse = await page.goto(ORIGIN + path, { waitUntil: "networkidle0", timeout: TIMEOUT_MS });
    if (!navResponse || !navResponse.ok()) {
      throw new Error(`PDF source page ${path} returned ${navResponse ? navResponse.status() : "no response"}`);
    }
    // The page sizes the form to one A4 page after it renders (--pf-fit,
    // fitPrintDocToPage() in app.js); wait for that before printing.
    await page.evaluate(() => window.__pfFit || null);
    await page.emulateMediaType("print");
    const makePdf = (scale) => page.pdf({
      format: "A4",
      printBackground: true,
      timeout: TIMEOUT_MS,
      scale,
      // 0: the 15mm border is body padding in the @media print CSS (see
      // style.css), which also keeps the browser's own header/footer off.
      margin: { top: "0", bottom: "0", left: "0", right: "0" }
    });
    // The form must always be exactly one page. If it spills over, shrink
    // it (Chromium re-lays it out at the smaller scale, so it still uses the
    // full page width) and step down until it fits.
    let pdfData = await makePdf(1);
    if (pdfPageCount(pdfData) > 1) {
      const contentPx = await page.evaluate(() => document.documentElement.scrollHeight);
      let scale = Math.max(MIN_SCALE, Math.min(0.98, Math.floor((A4_HEIGHT_PX / contentPx) * 100) / 100));
      for (;;) {
        // At a smaller scale the page holds more layout height: let the form
        // stretch to it (297mm page minus 30mm padding, 2mm spare), or the
        // bottom of the sheet would be left blank.
        await page.evaluate((s) => {
          const doc = document.querySelector(".print-doc");
          if (doc) doc.style.minHeight = (297 / s - 32).toFixed(1) + "mm";
        }, scale);
        pdfData = await makePdf(scale);
        if (pdfPageCount(pdfData) <= 1 || scale <= MIN_SCALE) break;
        scale = Math.max(MIN_SCALE, Math.round((scale - 0.03) * 100) / 100);
      }
    }
    // page.pdf() returns a Uint8Array, not a true Node Buffer — Express's
    // res.send() only recognizes Buffer.isBuffer() as binary and otherwise
    // JSON-serializes it (as {"0":37,"1":80,...}), silently producing a
    // corrupt "PDF" many times the real size. Wrap explicitly.
    return Buffer.from(pdfData);
  } finally {
    await browser.close();
  }
}

async function renderPagePdf(path, cookieHeader) {
  await acquire();
  try {
    return await renderOnce(path, cookieHeader);
  } finally {
    release();
  }
}

// For the pages with the "Print request form" button. window.print() freezes
// the page while the print dialog is open. In Safari on a Mac, tabs of this
// site share one process, so a hidden tab (e.g. the history list the form was
// opened from) froze too; Safari took it for hung after about 3 seconds,
// killed the process, and the print dialog vanished. This header gives the
// form its own process (rel="noopener" does not).
function isolatePrintPage(res) {
  res.set("Cross-Origin-Opener-Policy", "same-origin");
}

module.exports = { renderPagePdf, pdfLimiter, isolatePrintPage };
