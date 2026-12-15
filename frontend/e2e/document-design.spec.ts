import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

test("a receipt distinguishes a partial payment from settlement in both themes and print", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 320, height: 640 });
  const receipt = {
    status: "active", receiptNumber: "KWT-2026-0091", invoiceNumber: "INV-2026-0128",
    publicId: "receipt-visual", invoicePublicId: "invoice-visual", date: "2026-12-12", method: "transfer",
    businessName: "Karsa Cetak", customerName: "Kedai Sore", currencyCode: "IDR", currencyMinorUnit: 0,
    amount: "500000", invoiceTotal: "1250000", remainingAfter: "750000", currentRemaining: "750000",
    pendingPosting: false, cancelledAt: "2026-12-13",
  };
  await page.route("**/api/v1/receipts/public/receipt-visual", route => route.fulfill({ json: { data: receipt } }));
  await page.goto("/r/receipt-visual");
  const stamp = page.locator(".bk-stamp");
  await expect(page.getByRole("heading", { name: /kuitansi pembayaran/i })).toBeVisible();
  await expect(stamp).toHaveText(/diterima/i, { timeout: 3000 });
  await expect(page.getByText(/500[.]000/).first()).toBeVisible();
  await expect(page.getByText(/750[.]000/).first()).toBeVisible();
  await expect(stamp).toHaveCSS("animation-name", "none");
  for (const width of [320, 390, 768, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    await page.evaluate(dark => document.documentElement.classList.toggle("dark", dark), width === 390 || width === 768);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await expect(stamp).toBeVisible();
  }
  // Settling later does not turn this earlier receipt into the final installment.
  receipt.currentRemaining = "0";
  await page.reload();
  await expect(stamp).toHaveText(/diterima/i);
  receipt.amount = "750000";
  receipt.remainingAfter = "0";
  await page.reload();
  await expect(stamp).toHaveText(/lunas/i);
  await page.evaluate(() => document.documentElement.classList.add("dark"));
  await page.emulateMedia({ media: "print" });
  await expect(page.locator("article")).toHaveCSS("background-color", "rgb(255, 255, 255)");
  await expect(stamp).toHaveCSS("color", "rgb(0, 0, 0)");
  await expect(page.getByRole("button", { name: /cetak/i })).toHaveCount(0);
  await expect(stamp).toBeVisible();
  await page.emulateMedia({ media: "screen" });
  receipt.pendingPosting = true;
  await page.reload();
  await expect(page.getByRole("heading", { name: /kuitansi pembayaran/i })).toBeVisible();
  await expect(page.getByText(/lunas/i)).toHaveCount(0);
  receipt.pendingPosting = false;
  receipt.status = "cancelled";
  await page.reload();
  await expect(page.getByRole("heading", { name: /kuitansi dibatalkan/i })).toBeVisible();
  await expect(page.getByText(/^(diterima|lunas)$/i)).toHaveCount(0);
});

test("the business menu switches theme and a large quotation fits narrow summaries", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  const account = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "Design-menu-test", businessName: "Karsa Cetak",
  } });
  expect(account.ok()).toBeTruthy();
  const headers = { Authorization: "Bearer " + (await account.json()).data.accessToken };
  const customer = await page.request.post("/api/v1/customers", { headers, data: { name: "Kedai Sore" } });
  expect(customer.ok()).toBeTruthy();
  const quotation = await page.request.post("/api/v1/quotations", { headers, data: {
    customerId: (await customer.json()).data.id, issueDate: "2026-12-01", validUntil: "2099-01-01",
    currencyCode: "IDR", items: [{ description: "Cetak katalog", qty: 1000, unitPrice: 1250000 }],
  } });
  expect(quotation.ok()).toBeTruthy();
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.goto("/dashboard");
  const business = page.getByRole("button", { name: /Karsa Cetak/ });
  await business.focus();
  await business.press("Enter");
  await page.getByRole("menuitem", { name: /gunakan tema gelap/i }).click();
  await expect(page.locator("html")).toHaveClass(/dark/);
  await page.goto("/dashboard/quotations");
  await expect(page.locator("html")).toHaveClass(/dark/);
  const total = page.locator(".bk-summary .bk-amount").filter({ hasText: "1.250.000.000" });
  await expect(total).toBeVisible();
  for (const width of [1024, 1280, 390, 320]) {
    await page.setViewportSize({ width, height: 768 });
    expect(await total.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  }
  await page.getByRole("button", { name: /buka atau tutup menu/i }).click();
  await business.click();
  await page.getByRole("menuitem", { name: /gunakan tema terang/i }).click();
  await expect(page.locator("html")).toHaveClass(/light/);
});
