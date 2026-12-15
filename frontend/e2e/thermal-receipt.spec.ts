import { expect, test } from "@playwright/test";

const receipt = {
  status: "active", publicId: "thermal", invoicePublicId: "invoice-thermal",
  receiptNumber: "KWT-2026-0091", invoiceNumber: "INV-2026-" + "9".repeat(36),
  businessName: "Studio Cetak Kemasan Nusantara", customerName: "Pelanggan" + "A".repeat(60),
  date: "2026-12-12", method: "transfer", currencyCode: "IDR", currencyMinorUnit: 0,
  amount: "500000", invoiceTotal: "1250000", remainingAfter: "750000", currentRemaining: "0",
};

test("thermal rolls print the installment and both balances without clipping long names or printing controls", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  await page.setViewportSize({ width: 320, height: 640 });
  await page.route("**/api/v1/receipts/public/thermal", route => route.fulfill({ json: { data: receipt } }));
  await page.goto("/r/thermal");
  const paper = page.getByRole("combobox", { name: "Ukuran kertas" });
  const print = page.getByRole("button", { name: "Cetak kuitansi" });
  const article = page.getByRole("article");
  await expect(paper).toHaveValue("A4");
  await page.evaluate(() => {
    document.documentElement.classList.add("dark");
    window.print = () => { document.title = "print-requested"; };
  });
  for (const width of [58, 80]) {
    await paper.selectOption({ label: "Termal " + width + " mm" });
    await expect(paper).toHaveAccessibleDescription(new RegExp(width + " mm"));
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
    await print.click();
    await expect(page).toHaveTitle("print-requested");
    await page.emulateMedia({ media: "print" });
    await page.evaluate(() => document.fonts.ready);
    await expect(print).toHaveCount(0);
    await expect(paper).toHaveCount(0);
    await expect(page.getByRole("link")).toHaveCount(0);
    await expect(article).toHaveCSS("background-color", "rgb(255, 255, 255)");
    await expect(article.locator(".bk-stamp")).toHaveCSS("color", "rgb(0, 0, 0)");
    await expect(article.locator(".bk-stamp")).toHaveText("Diterima");
    await expect(article.getByText("Jumlah diterima").locator("+ dd")).toHaveText(/Rp\s?500\.000/);
    await expect(article.getByText("Sisa setelah pembayaran ini").locator("+ dd")).toHaveText(/Rp\s?750\.000/);
    await expect(article.getByText("Sisa tagihan saat ini").locator("+ dd")).toHaveText(/Rp\s?0$/);
    const layout = await article.evaluate(el => {
      const bounds = el.getBoundingClientRect();
      const body = el.querySelector("header")!.getBoundingClientRect();
      const clipped = Array.from(el.querySelectorAll("h1, p, dt, dd, footer")).filter(node => {
        const box = node.getBoundingClientRect();
        return box.left < body.left - 1 || box.right > body.right + 1 || node.scrollWidth > node.clientWidth + 1;
      });
      return { width: bounds.width, ink: body.width, clipped: clipped.map(node => node.textContent) };
    });
    expect(layout.width * 25.4 / 96).toBeCloseTo(width, 1);
    expect(layout.ink * 25.4 / 96).toBeCloseTo(width === 58 ? 48 : 72, 1);
    expect(layout.clipped).toEqual([]);
    const pdf = await page.pdf({ width: width + "mm", height: "250mm", preferCSSPageSize: true });
    expect(pdf.toString("latin1").match(/\/Type\s*\/Page\b/g)).toHaveLength(1);
    await page.emulateMedia({ media: "screen" });
  }
  await paper.selectOption("A4");
  await page.emulateMedia({ media: "print" });
  expect(await article.evaluate(el => el.getBoundingClientRect().width)).toBeGreaterThan(80 * 96 / 25.4);
});

test("a pending receipt prints a warning instead of a paid stamp and a cancellation removes print options", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "en", url: baseURL! }]);
  let data = { ...receipt, remainingAfter: "0", pendingPosting: true, cancelledAt: "2026-12-13" };
  await page.route("**/api/v1/receipts/public/thermal", route => route.fulfill({ json: { data } }));
  await page.goto("/r/thermal");
  const paper = page.getByRole("combobox", { name: "Paper size" });
  await paper.selectOption({ label: "Thermal 58 mm" });
  await page.emulateMedia({ media: "print" });
  await expect(page.getByText(/Do not pay again/)).toBeVisible();
  await expect(page.getByText("Current invoice balance")).toHaveCount(0);
  await expect(page.locator(".bk-stamp")).toHaveCount(0);
  await page.emulateMedia({ media: "screen" });
  data = { ...data, pendingPosting: false, status: "cancelled" };
  await page.getByRole("button", { name: "Refresh balance" }).click();
  await expect(page.getByRole("heading", { name: "Receipt cancelled" })).toBeVisible();
  await expect(paper).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Print receipt" })).toHaveCount(0);
});
