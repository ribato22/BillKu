import { expect, test } from "@playwright/test";

test.use({ viewport: { width: 390, height: 844 } });

test("a historical USD invoice and its active or cancelled receipt keep every cent", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  const shared = { currencyCode: "USD", currencyMinorUnit: 2, invoiceNumber: "INV-USD-HIST" };
  const payment = {
    publicId: "historical-usd-receipt", receiptNumber: "R-USD-HIST", date: "2026-12-01",
    method: "transfer", amount: "9007199254740992",
  };
  const total = "18014398509481989";
  const remaining = "9007199254740997";
  await page.route("**/api/v1/invoices/public/historical-usd", route => route.fulfill({ json: { data: {
    ...shared, issueDate: "2026-12-01", dueDate: "2026-12-31", status: "partial",
    subtotal: "27021597764222982", discountAmount: "9007199254740993", taxAmount: 0, total,
    totalPaid: payment.amount, totalCredited: 0, remaining, receipts: [payment], items: [],
    customer: { name: "Pelanggan uji" }, business: { name: "Usaha uji" }, paymentLinkId: null,
  } } }));
  let cancelled = false;
  await page.route("**/api/v1/receipts/public/historical-usd-receipt", route => route.fulfill({ json: { data: {
    ...shared, ...payment, businessName: "Usaha uji", customerName: "Pelanggan uji", invoicePublicId: "historical-usd",
    ...(cancelled ? { status: "cancelled", cancelledAt: "2026-12-02", currentRemaining: total } :
      { status: "active", currentRemaining: remaining, invoiceTotal: total, remainingAfter: remaining }),
  } } }));
  const field = (name: string) => page.getByText(name, { exact: true }).and(page.locator("dt")).locator("../dd");
  await page.goto("/i/historical-usd");
  await expect(field("Sisa tagihan")).toContainText("90.071.992.547.409,97");
  await expect(field("Diskon")).toHaveText(/-.*90\.071\.992\.547\.409,93/);
  await page.getByRole("link", { name: /buka kuitansi/i }).click();
  await expect(field("Jumlah diterima")).toContainText("90.071.992.547.409,92");
  await expect(field("Total faktur")).toContainText("180.143.985.094.819,89");
  await expect(field("Sisa setelah pembayaran ini")).toContainText("90.071.992.547.409,97");
  await expect(field("Sisa tagihan saat ini")).toContainText("90.071.992.547.409,97");
  cancelled = true;
  await page.reload();
  await expect(page.getByRole("heading", { name: /kuitansi dibatalkan/i })).toBeVisible();
  await expect(field("Sisa tagihan saat ini")).toContainText("180.143.985.094.819,89");
});

test("a mobile customer sees the balance and payment options before a long invoice and can copy a bank account", async ({ page }) => {
  const accountNumber = "0012345600";
  const items = Array.from({ length: 24 }, (_, index) => ({
    description: "Item " + (index + 1), qty: 1, unitPrice: 10000, total: 10000,
  }));
  await page.route("**/api/v1/invoices/public/mobile-payment", route => route.fulfill({ json: { data: {
    invoiceNumber: "INV-MOBILE", issueDate: "2026-12-01", dueDate: "2026-12-20", status: "partial",
    subtotal: 240000, discountAmount: 0, taxAmount: 0, total: 240000, totalPaid: 40000, totalCredited: 0,
    remaining: 200000, notes: null, currencyCode: "IDR", currencyMinorUnit: 0, items,
    business: { name: "Toko Demo", address: null }, customer: { name: "Pelanggan Demo" },
    bankTransfer: { bankName: "Bank Demo", accountNumber, accountName: "Toko Demo" },
    paymentLinkId: "mobile-checkout",
  } } }));

  // A browser can refuse clipboard access. Exercise both outcomes without writing to the user's clipboard.
  await page.addInitScript(() => {
    let firstCopy = true;
    Object.defineProperty(navigator, "clipboard", { value: {
      writeText: async (value: string) => {
        if (!firstCopy) throw new DOMException("Clipboard unavailable", "NotAllowedError");
        firstCopy = false;
        sessionStorage.setItem("copied-by-invoice", value);
      },
    } });
  });
  await page.goto("/i/mobile-payment");
  const summary = page.getByRole("region", { name: /ringkasan tagihan|invoice summary/i });
  const checkout = summary.getByRole("link", { name: /lanjut ke pembayaran|continue to payment/i });
  const copy = summary.getByRole("button", { name: /salin nomor rekening|copy account number/i });
  await expect(summary.getByText(/200[.,]000/)).toBeInViewport({ ratio: 1 });
  await expect(summary.getByText(/20 Desember 2026|December 20, 2026/i)).toBeInViewport({ ratio: 1 });
  await expect(checkout).toHaveAttribute("href", "/pay/mobile-checkout");
  await expect(checkout).toBeInViewport({ ratio: 1 });
  await expect(copy).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("columnheader")).toHaveCount(2);
  await expect(page.getByRole("row").filter({ hasText: /^Item 24/ })).toContainText(/1 × Rp\s?10[.,]000/);
  await expect(page.getByText("Item 24", { exact: true })).not.toBeInViewport();

  await copy.click();
  await expect(summary.getByRole("status")).toHaveText(/nomor rekening tersalin|account number copied/i);
  expect(await page.evaluate(() => sessionStorage.getItem("copied-by-invoice"))).toBe(accountNumber);

  await copy.click();
  await expect(summary.getByRole("status")).toHaveText(/nomor rekening sudah dipilih|account number selected/i);
  const number = summary.getByRole("textbox", { name: /nomor rekening|account number/i });
  await expect(number).toBeFocused();
  expect(await number.evaluate((input: HTMLInputElement) =>
    input.value.slice(input.selectionStart ?? 0, input.selectionEnd ?? 0))).toBe(accountNumber);
  await page.setViewportSize({ width: 1000, height: 800 });
  await expect(page.getByRole("columnheader")).toHaveCount(4);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ media: "print", reducedMotion: "reduce" });
  await expect(page.getByRole("columnheader")).toHaveCount(4);
  await expect(copy).toBeHidden();
  await expect(page.getByText(accountNumber, { exact: true })).toBeVisible();
});
