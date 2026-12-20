import { expect, test, type Page } from "@playwright/test";

test.use({ viewport: { width: 360, height: 740 }, isMobile: true });

const active = {
  id: "resume-checkout", status: "ACTIVE", provider: "MIDTRANS", isSandbox: true,
  amount: "750000", expiresAt: "2099-01-01T00:00:00Z", paymentUrl: "https://payments.example.test/old",
  invoice: {
    invoiceNumber: "INV-RESUME", issueDate: "2026-12-01", dueDate: "2026-12-31", status: "partial",
    subtotal: "1250000", total: "1250000", totalPaid: "500000", totalCredited: "0", remaining: "750000",
    currencyCode: "IDR", currencyMinorUnit: 0, items: [], accessible: true,
  },
  business: { name: "Studio" }, customer: { name: "Toko" },
};

async function resume(page: Page, mode: "app" | "history" | "both") {
  await page.evaluate(kind => {
    const visibility = (value: string) => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value });
      document.dispatchEvent(new Event("visibilitychange"));
    };
    if (kind !== "history") visibility("hidden");
    if (kind !== "history") visibility("visible");
    if (kind !== "app") window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
  }, mode);
}

for (const result of ["paid", "replaced", "revoked", "expired", "offline"] as const) {
  test("checkout without return parameter rechecks on resume (" + result + ")", async ({ page, baseURL }) => {
    await page.context().addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    let returning = false;
    const resumed: string[] = [];
    const writes: string[] = [];
    await page.route("**/api/v1/pay/**", async route => {
      const request = route.request();
      if (request.method() !== "GET") {
        writes.push(request.method());
        return route.fulfill({ status: 405 });
      }
      // Development builds may cancel and repeat the first read on mount.
      if (!returning) return route.fulfill({ json: active });
      resumed.push(new URL(request.url()).pathname);
      await wait;
      if (result === "revoked") return route.fulfill({ status: 404, json: {} });
      if (result === "expired") return route.fulfill({ json: { ...active, status: "EXPIRED", paymentUrl: null } });
      if (result === "replaced") return route.fulfill({ json: {
        ...active, status: "CANCELLED", paymentUrl: null,
        invoice: { ...active.invoice, totalPaid: "750000", remaining: "500000" },
      } });
      return route.fulfill({ json: {
        ...active, status: "PAID", paymentUrl: null, receiptPublicId: "last-installment",
        invoice: { ...active.invoice, status: "paid", totalPaid: "1250000", remaining: "0" },
      } });
    });

    if (result === "replaced") {
      let changed = false;
      await page.route("**/api/v1/invoices/public/original", route => route.fulfill({ json: { data: {
        ...active.invoice, business: active.business, customer: active.customer, discountAmount: 0, taxAmount: 0,
        paymentLinkId: changed ? "replacement" : active.id, remaining: changed ? 500000 : 750000,
        totalPaid: changed ? 750000 : 500000,
        bankTransfer: { bankName: "Bank", accountName: "Studio", accountNumber: changed ? "777888" : "111222" },
      } } }));
      await page.goto("/i/original");
      await expect(page.getByLabel("Nomor rekening", { exact: true })).toHaveValue("111222");
      await page.getByRole("link", { name: "Lanjut ke pembayaran" }).click();
      changed = true;
    } else {
      await page.goto("/pay/resume-checkout");
    }
    await expect(page).toHaveURL(/\/pay\/resume-checkout$/);
    const pay = page.getByRole("button", { name: /bayar sekarang/i });
    const balance = page.getByText("Sisa tagihan", { exact: true }).locator("+ dd");
    const receipt = page.getByRole("link", { name: "Buka kuitansi" });
    await expect(pay).toBeInViewport();
    await expect(balance).toHaveText(/750\.000/);
    returning = true;
    if (result === "offline") await page.context().setOffline(true);
    await resume(page, result === "replaced" ? "history" : result === "revoked" ? "both" : "app");
    const expected = ["/api/v1/pay/resume-checkout"];
    try {
      if (result === "offline") {
        await expect(page.getByText("Anda sedang offline", { exact: true })).toBeVisible();
        expect(resumed).toEqual([]);
        await expect(pay).toHaveCount(0);
        await page.context().setOffline(false);
        await page.getByRole("button", { name: /coba lagi/i }).click();
      }
      await expect.poll(() => resumed, { timeout: 5000 }).toEqual(expected);
      await expect(pay).toHaveCount(0);
      await expect(balance).toHaveCount(0);
      await expect(receipt).toHaveCount(0);
    } finally { release(); }

    if (result === "paid" || result === "offline") {
      await expect(balance).toHaveText(/^Rp\s*0$/);
      await expect(receipt).toHaveAttribute("href", "/r/last-installment");
    } else if (result === "replaced") {
      await expect(balance).toHaveText(/500\.000/);
      await expect(page.getByText("Link tidak aktif", { exact: true })).toBeVisible();
      await page.getByRole("link", { name: "Kembali ke faktur" }).click();
      await expect(page.getByRole("link", { name: "Lanjut ke pembayaran" })).toHaveAttribute("href", "/pay/replacement");
      await expect(page.getByLabel("Nomor rekening", { exact: true })).toHaveValue("777888");
    } else {
      await expect(page.getByText(result === "revoked" ? "Link Tidak Valid" : "Tautan kedaluwarsa", { exact: true })).toBeVisible();
    }
    await expect(pay).toHaveCount(0);
    expect(resumed).toEqual(expected);
    expect(writes).toEqual([]);
  });
}
