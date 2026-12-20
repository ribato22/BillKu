import { expect, test, type Page } from "@playwright/test";

const checkoutPath = "/pay/mobile-checkout";
const invoicePath = "/i/mobile-customer-invoice";
const payButton = /bayar sekarang|pay now/i;
const invoiceAction = /(?:lihat|buka|kembali ke) faktur|(?:view|open|back to) invoice/i;
const items = Array.from({ length: 24 }, (_, i) => ({
  description: "Barang " + (i + 1), qty: "1", unitPrice: "10000", total: "10000",
}));

type State = "unpaid" | "partial" | "paid" | "expired";

async function serveCheckout(page: Page, state: State, expiresAt?: string, refunded = false) {
  const paid = state === "paid";
  const expired = state === "expired";
  const partial = state === "partial";
  const amount = partial || paid ? "175000" : "240000";
  await page.route("**/api/v1/pay/mobile-checkout", route => route.fulfill({ json: {
    id: "mobile-checkout", status: paid ? "PAID" : expired ? "EXPIRED" : "ACTIVE",
    paymentUrl: paid || expired ? null : "https://payments.example.test/checkout",
    amount, expiresAt: expiresAt ?? (expired ? "2020-01-01T00:00:00Z" : "2099-01-01T00:00:00Z"),
    paidAt: paid ? "2026-12-01T10:00:00Z" : null, receiptPublicId: paid ? "mobile-receipt" : null,
    provider: "MIDTRANS", isSandbox: true,
    invoice: {
      publicId: paid ? "mobile-customer-invoice" : null, invoiceNumber: "INV-MOB-24",
      issueDate: "2026-11-20", dueDate: "2026-12-20", status: paid ? "paid" : partial ? "partial" : "sent",
      subtotal: "240000", total: "240000", totalPaid: paid ? "240000" : partial ? "65000" : "0",
      ...(refunded ? { refundAmount: "60000", netPaid: "180000" } : {}),
      totalCredited: "0", remaining: paid ? "0" : amount, currencyCode: "IDR", currencyMinorUnit: 0, items,
    },
    business: { name: "Toko Contoh" }, customer: { name: "Pelanggan Contoh" },
  } }));
}

// The gateway only exposes a checkout for the current balance. After a partial payment,
// use the replacement link issued for that balance, rather than the original full amount.
for (const scenario of [
  { state: "unpaid", width: 390, height: 844, amount: /^Rp\s*240[.,]000$/ },
  { state: "partial", width: 360, height: 640, amount: /^Rp\s*175[.,]000$/ },
] as const) {
  test(`a mobile customer can see the ${scenario.state} checkout amount and pay without scrolling`, async ({ page }) => {
    await page.setViewportSize({ width: scenario.width, height: scenario.height });
    await serveCheckout(page, scenario.state);
    await page.goto(checkoutPath);

    await expect(page.getByRole("button", { name: payButton })).toBeInViewport({ ratio: 1 });
    for (const label of [/nominal tautan ini|amount on this link/i, /sisa tagihan|amount outstanding/i]) {
      const row = page.getByText(label).locator("..");
      await expect(row.getByText(scenario.amount)).toBeInViewport({ ratio: 1 });
    }
    if (scenario.state === "partial") {
      await expect(page.getByText(/^Rp\s*65[.,]000$/)).toBeInViewport({ ratio: 1 });
    }
    const lastItem = page.getByRole("row").filter({ hasText: /Barang 24/ });
    await expect(lastItem).toBeVisible();
    await expect(lastItem).not.toBeInViewport();
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(scenario.width);
    if (scenario.state === "partial") {
      const simulator = "https://payments.example.test/checkout";
      await page.route(simulator, route => route.fulfill({ contentType: "text/html", body: "Checkout simulator" }));
      await page.getByRole("button", { name: payButton }).click();
      await expect(page).toHaveURL(simulator);
    }
  });
}

test.use({ viewport: { width: 390, height: 844 } });

test("a discounted checkout prints the issued breakdown separately from its remaining balance", async ({ page, baseURL }) => {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  await page.setViewportSize({ width: 360, height: 640 });
  await page.route("**/api/v1/pay/mobile-checkout", route => route.fulfill({ json: {
    id: "mobile-checkout", status: "ACTIVE", provider: "MIDTRANS", isSandbox: true,
    paymentUrl: "https://payments.example.test/checkout", amount: "69900", expiresAt: "2099-01-01T00:00:00Z",
    invoice: {
      invoiceNumber: "INV-DISKON", issueDate: "2026-12-01", dueDate: "2026-12-20", status: "partial",
      subtotal: "100000", discountAmount: "10000", subtotalAfterDiscount: "90000", taxAmount: "9900", total: "99900",
      totalPaid: "30000", totalCredited: "0", remaining: "69900", currencyCode: "IDR", currencyMinorUnit: 0,
      items: [{ description: "Cetak", qty: "2", unitPrice: "50000", total: "100000" }],
    },
    business: { name: "Studio Cetak" }, customer: { name: "Toko" },
  } }));
  await page.goto(checkoutPath);
  const pay = page.getByRole("button", { name: payButton });
  await expect(pay).toBeInViewport({ ratio: 1 });
  const value = (name: string) => page.locator("dt").filter({ hasText: new RegExp("^" + name + "$") }).locator("+ dd");
  for (const media of ["screen", "print"] as const) {
    await page.emulateMedia({ media });
    for (const [label, amount] of [
      ["Subtotal", /^Rp\s*100\.000$/], ["Diskon", /^-Rp\s*10\.000$/],
      ["Subtotal setelah diskon", /^Rp\s*90\.000$/], ["Pajak", /^Rp\s*9\.900$/],
      ["Total", /^Rp\s*99\.900$/], ["Pembayaran diterima", /^Rp\s*30\.000$/],
      ["Sisa tagihan", /^Rp\s*69\.900$/],
    ] as const) {
      await expect(value(label)).toBeVisible();
      await expect(value(label)).toHaveText(amount);
    }
  }
  await expect(pay).toBeHidden();
});

test("printing a sandbox checkout retains the simulation label", async ({ page }) => {
  await serveCheckout(page, "paid");
  await page.goto(checkoutPath);
  const notice = page.getByText(/sandbox/i);
  await expect(notice).toBeVisible();
  await page.emulateMedia({ media: "print" });
  await expect(notice).toBeVisible({ timeout: 2000 });
});

test("a refund keeps the paid link and receipt intact and shows the cash kept without reopening the balance", async ({ page, baseURL }) => {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  await page.setViewportSize({ width: 360, height: 640 });
  await serveCheckout(page, "paid", undefined, true);
  await page.goto(checkoutPath);
  const row = (name: string) => page.getByText(name, { exact: true }).locator("..").locator("dd");
  await expect(row("Dana dikembalikan")).toHaveText(/^Rp\s*60\.000$/);
  await expect(row("Pembayaran setelah pengembalian dana")).toHaveText(/^Rp\s*180\.000$/);
  await expect(row("Sisa tagihan")).toHaveText(/^Rp\s*0$/);
  await expect(page.locator('a[href="/r/mobile-receipt"]')).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("button", { name: payButton })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  await serveCheckout(page, "paid");
  await page.reload();
  await expect(row("Sisa tagihan")).toHaveText(/^Rp\s*0$/);
  await expect(row("Pembayaran setelah pengembalian dana")).toHaveCount(0);
});

test("a settled checkout shows the matching receipt in the first viewport", async ({ page }) => {
  await serveCheckout(page, "paid");
  await page.goto(checkoutPath);
  const receipt = page.getByRole("link", { name: /buka kuitansi|open receipt/i });
  await expect(receipt).toHaveAttribute("href", "/r/mobile-receipt");
  await expect(receipt).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("button", { name: payButton })).toHaveCount(0);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
});

test("a checkout that expires while open stops offering payment and leads back to the originating invoice", async ({ page }) => {
  await page.clock.install({ time: new Date("2026-12-01T10:00:00Z") });
  await serveCheckout(page, "unpaid", "2026-12-01T10:01:00Z");
  await page.route("**/api/v1/invoices/public/mobile-customer-invoice", route => route.fulfill({ json: { data: {
    invoiceNumber: "INV-MOB-24", status: "sent", issueDate: "2026-11-20", dueDate: "2026-12-20",
    subtotal: 240000, total: 240000, discountAmount: 0, taxAmount: 0, totalPaid: 0, totalCredited: 0,
    remaining: 240000, currencyCode: "IDR", currencyMinorUnit: 0, notes: null, items: [],
    customer: { name: "Pelanggan Contoh" }, business: { name: "Toko Contoh" }, bankTransfer: null,
    paymentLinkId: "mobile-checkout",
  } } }));
  await page.goto(invoicePath);
  await page.getByRole("link", { name: /lanjut ke pembayaran|continue to payment/i }).click();
  await expect(page).toHaveURL(new RegExp(checkoutPath + "$"));
  const pay = page.getByRole("button", { name: payButton });
  await expect(pay).toBeVisible();
  await page.clock.fastForward(65_000);
  await expect(pay).toHaveCount(0);
  const back = page.getByRole("link", { name: invoiceAction });
  await expect(back).toBeInViewport({ ratio: 1 });
  await expect(back).toHaveAttribute("href", invoicePath);
  await back.click();
  await expect(page).toHaveURL(new RegExp(invoicePath + "$"));
});

test("a direct visit to an expired checkout explains the expiry and offers no payment", async ({ page }) => {
  await serveCheckout(page, "expired");
  await page.goto(checkoutPath);
  await expect(page.getByText(/link kadaluarsa|tautan kedaluwarsa|link expired/i, { exact: true })).toBeInViewport({ ratio: 1 });
  await expect(page.getByText(/(?:link|tautan) pembayaran baru|new payment link/i)).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("button", { name: payButton })).toHaveCount(0);
  await expect(page.getByRole("link", { name: invoiceAction })).toHaveCount(0);
});
