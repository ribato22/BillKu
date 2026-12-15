import { expect, test, type Page } from "@playwright/test";

test.use({ viewport: { width: 360, height: 740 }, isMobile: true });

const invoice = {
  publicId: "resume", invoiceNumber: "INV-REVIEW", status: "partial", paymentLinkId: "checkout-old",
  issueDate: "2026-12-01", dueDate: "2026-12-31", currencyCode: "IDR", currencyMinorUnit: 0,
  subtotal: 1250000, discountAmount: 0, taxAmount: 0, total: 1250000, totalPaid: 500000,
  totalCredited: 0, remaining: 750000, items: [], business: { name: "Studio" }, customer: { name: "Toko" },
  bankTransfer: { bankName: "Bank Satu", accountNumber: "111222", accountName: "Studio" },
};

async function reopen(page: Page, restored: boolean) {
  await page.evaluate(fromCache => {
    if (fromCache) {
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    } else {
      for (const visibility of ["hidden", "visible"]) {
        Object.defineProperty(document, "visibilityState", { configurable: true, value: visibility });
        document.dispatchEvent(new Event("visibilitychange"));
      }
    }
  }, restored);
}

for (const result of ["settled", "replaced", "revoked", "offline"] as const) {
  test("returning from a bank app checks the invoice before offering payment (" + result + ")", async ({ page, baseURL }) => {
    await page.context().addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    let returning = false;
    const initial: string[] = [];
    const resumed: string[] = [];
    await page.route("**/api/v1/invoices/public/resume", async route => {
      // In development React may cancel and restart the initial read on mount.
      // Only the simulated return from the bank changes the server's response.
      if (!returning) {
        initial.push(route.request().method());
        return route.fulfill({ json: { data: invoice } });
      }
      resumed.push(route.request().method());
      await wait;
      if (result === "revoked") return route.fulfill({ status: 404, json: {} });
      if (result === "offline") return route.fulfill({ status: 503, json: {} });
      const data = result === "replaced"
        ? { ...invoice, totalPaid: 750000, remaining: 500000, paymentLinkId: "checkout-new",
          bankTransfer: { ...invoice.bankTransfer, accountNumber: "777888" } }
        : { ...invoice, totalPaid: 1250000, remaining: 0, status: "paid",
          receipts: [{ publicId: "last", date: "2026-12-07", amount: 750000, method: "transfer", receiptNumber: "KWT-02" }] };
      await route.fulfill({ json: { data } });
    });
    await page.goto("/i/resume");
    const payment = page.getByRole("link", { name: "Lanjut ke pembayaran" });
    const account = page.getByLabel("Nomor rekening", { exact: true });
    const copy = page.getByRole("button", { name: "Salin nomor rekening" });
    const balance = page.getByText("Sisa tagihan", { exact: true }).locator("+ dd");
    await expect(payment).toHaveAttribute("href", "/pay/checkout-old");
    await expect(account).toHaveValue("111222");
    await expect(balance).toHaveText(/750\.000/);
    expect(new Set(initial)).toEqual(new Set(["GET"]));
    returning = true;
    await reopen(page, result === "replaced" || result === "revoked");
    try {
      await expect.poll(() => resumed, { timeout: 5000 }).toEqual(["GET"]);
      await expect(payment).toHaveCount(0);
      await expect(copy).toHaveCount(0);
      await expect(account).toHaveCount(0);
    } finally { release(); }
    if (result === "replaced") {
      await expect(account).toHaveValue("777888");
      await expect(payment).toHaveAttribute("href", "/pay/checkout-new");
      await expect(balance).toHaveText(/500\.000/);
    } else {
      if (result === "settled") {
        await expect(balance).toHaveText(/^Rp\s*0$/);
        await expect(page.getByRole("link", { name: /KWT-02/ })).toHaveAttribute("href", "/r/last");
      } else if (result === "revoked") {
        await expect(page.getByText("Faktur tidak tersedia", { exact: true })).toBeVisible();
      } else {
        await expect(page.getByRole("button", { name: /coba lagi/i })).toBeVisible();
      }
      await expect(payment).toHaveCount(0);
      await expect(copy).toHaveCount(0);
    }
    expect(resumed).toEqual(result === "offline" ? ["GET", "GET", "GET"] : ["GET"]);
  });
}
