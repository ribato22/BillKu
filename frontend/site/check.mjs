import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "@playwright/test";

const output = fileURLToPath(new URL("./out/", import.meta.url));
const fileNames = new Set((await readdir(output, { recursive: true })).map(file => file.split(path.sep).join("/")));
const pilot = "https://web-production-f92324ef.up.railway.app";
const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css",
  ".json": "application/json", ".woff2": "font/woff2", ".png": "image/png", ".svg": "image/svg+xml" };
const server = createServer(async (req, res) => {
  const route = new URL(req.url, "http://localhost").pathname.slice(1);
  const file = !route || route.endsWith("/") ? route + "index.html" : route;
  if (!fileNames.has(file)) { res.writeHead(404).end(); return; }
  try {
    const data = await readFile(path.join(output, file));
    res.writeHead(200, { "Content-Type": types[path.extname(file)] ?? "application/octet-stream" }).end(data);
  } catch { res.writeHead(404).end(); }
});

await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
let browser;
try {
  assert.ok(fileNames.has("404.html"), "Pages must return a real 404 for unknown routes");
  const redirects = await readFile(path.join(output, "_redirects"), "utf8");
  for (const route of ["/login", "/register"]) {
    assert.ok(redirects.split(/\r?\n/).some(line => line.trim().split(/\s+/).join(" ") === route + " " + pilot + route + " 302"));
  }
  const baseURL = "http://127.0.0.1:" + server.address().port;
  browser = await chromium.launch();
  const context = await browser.newContext({ baseURL, viewport: { width: 360, height: 800 }, reducedMotion: "reduce" });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("response", response => { if (response.status() >= 400) errors.push(response.status() + " " + response.url()); });
  await context.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin === baseURL && !url.pathname.startsWith("/api/")) return route.continue();
    errors.push("Unexpected network dependency: " + url.origin + url.pathname);
    return route.abort();
  });
  await page.goto("/");
  for (const locale of ["id", "en"]) {
    await expect(page.locator("html")).toHaveAttribute("lang", locale);
    const english = locale === "en";
    await expect(page.locator('link[rel="canonical"]')).toHaveAttribute("href", english ? "https://billku.id/en/" : "https://billku.id/");
    const nav = page.getByRole("navigation");
    await expect(nav.getByRole("link", { name: english ? /^sign in$/i : /^masuk$/i })).toHaveAttribute("href", pilot + "/login");
    await expect(nav.getByRole("link", { name: english ? /^sign up$/i : /^daftar$/i })).toHaveAttribute("href", pilot + "/register");
    const online = page.getByRole("link", { name: english ? /use billku online/i : /gunakan billku online/i });
    const selfHost = page.getByRole("link", { name: english ? /install on your own/i : /pasang di server/i });
    await expect(online).toBeInViewport();
    await expect(online).toHaveAttribute("href", pilot + "/register");
    await expect(online).toHaveAccessibleDescription(english ? /pilot.+monthly quota/i : /pilot.+kuota bulanan/i);
    await expect(selfHost).toBeInViewport();
    await expect(selfHost).toHaveAttribute("href", "/panduan/");
    await expect(selfHost).toHaveAccessibleDescription(english ? /Docker Compose.+backups/i : /Docker Compose.+cadangan/i);
    await expect(page.getByRole("link", { name: /github/i })).toHaveAttribute("href", "https://github.com/ribato22/BillKu");

    const figure = page.getByRole("figure");
    const partial = figure.getByRole("button", { name: english ? /partial payment|installment/i : /cicilan/i });
    const paid = figure.getByRole("button", { name: english ? /paid in full/i : /lunas/i });
    const balance = figure.locator('[aria-live="polite"]');
    const receipt = figure.locator("[data-receipt-amount]");
    const stamp = figure.locator(".bk-stamp");
    await page.evaluate(() => document.fonts.ready);
    await expect(stamp).toHaveCSS("animation-name", "none");

    // A receipt shows only the current payment, even after the invoice is settled.
    async function checkPayment(settled) {
      await expect(partial).toHaveAttribute("aria-pressed", String(!settled));
      await expect(paid).toHaveAttribute("aria-pressed", String(settled));
      await expect(figure.getByText(/^Rp\s*1\.250\.000$/).first()).toBeVisible();
      await expect(balance).toContainText(settled ? /Rp\s*0\b/ : /Rp\s*750\.000\b/);
      await expect(receipt).toContainText(settled ? /Rp\s*750\.000\b/ : /Rp\s*500\.000\b/);
      await expect(stamp).toHaveText(settled ? (english ? /paid in full/i : /lunas/i) : (english ? /received/i : /diterima/i));
    }
    await checkPayment(false);
    await partial.focus();
    await page.keyboard.press("Tab");
    await expect(paid).toBeFocused();
    await page.keyboard.press("Enter");
    await checkPayment(true);
    await page.keyboard.press("Shift+Tab");
    await expect(partial).toBeFocused();
    await page.keyboard.press("Space");
    await checkPayment(false);

    for (const width of [320, 390, 768, 1024, 1280, 360]) {
      await page.setViewportSize({ width, height: 800 });
      for (const settled of [true, false]) {
        await (settled ? paid : partial).click();
        await checkPayment(settled);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width, `${locale} overflow at ${width}px`);
        const clipped = await figure.evaluate(el => {
          const desk = el.getBoundingClientRect();
          return Array.from(el.querySelectorAll("button, [aria-live], [data-receipt-amount], .bk-stamp")).filter(item => {
            const box = item.getBoundingClientRect();
            return !box.width || box.left < desk.left - 1 || box.right > desk.right + 1 || item.scrollWidth > item.clientWidth + 1;
          }).map(item => item.textContent);
        });
        assert.deepEqual(clipped, [], `${locale} clipped controls or amounts at ${width}px`);
        const clearance = await figure.evaluate(el => {
          const amount = el.querySelector("[aria-live] dd").getBoundingClientRect();
          const slip = el.querySelector(".bk-tear").getBoundingClientRect();
          return slip.top - amount.bottom;
        });
        assert.ok(clearance >= 0, `${locale} receipt overlaps the balance at ${width}px`);
      }
    }
    const language = nav.getByRole("link", { name: english ? "Read in Indonesian" : "Baca dalam bahasa Inggris" });
    await expect(language).toHaveAttribute("href", english ? "/" : "/en/");
    if (!english) await language.click();
  }
  await page.getByRole("link", { name: "Install on your own server" }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "id");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Pasang BillKu di server sendiri");
  await expect(page.getByRole("link", { name: "Masuk ke BillKu online" })).toHaveAttribute("href", pilot + "/login");
  await expect(page.locator("article")).toContainText("install.ps1");
  await expect(page.locator("article")).toContainText("install.sh");
  await expect(page.getByRole("link", { name: "pendaftaran di komputer ini" })).toHaveAttribute("href", "http://localhost:4001/register");
  for (const id of await page.locator("aside nav a").evaluateAll(items => items.map(item => item.hash.slice(1)))) {
    assert.ok(await page.evaluate(id => Boolean(document.getElementById(id)), id), "Missing heading: " + id);
  }
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  assert.deepEqual(errors, []);
  console.log("PASS Indonesian and English homepage, pilot links and limits, self-hosting guide, invoice balances and receipts, keyboard, reduced motion, 320–1280px, assets and no API dependency");
} finally {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
}
