import { test, expect, type Page } from "@playwright/test";

test.use({ viewport: { width: 360, height: 740 }, isMobile: true });
test.beforeEach(async ({ context, baseURL, page }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  await page.addInitScript(() => { window.print = () => { document.body.dataset.printed = "yes"; }; });
});

async function resume(page: Page, history = false) {
  await page.evaluate(restore => {
    for (const value of ["hidden", "visible"]) {
      Object.defineProperty(document, "visibilityState", { configurable: true, value });
      document.dispatchEvent(new Event("visibilitychange"));
    }
    if (restore) window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
  }, history);
}

test("a statement hides its old balance on app switch and removes revoked links", async ({ page }) => {
  let stage = 0;
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const methods: string[] = [];
  await page.route("**/api/v1/statements/public/customer", async route => {
    const version = stage;
    if (version) methods.push(route.request().method());
    if (version === 1) await hold;
    if (version === 2) return route.fulfill({ status: 404, json: {} });
    return route.fulfill({ json: { data: { businessName: "Toko", customerName: "Pagi", groups: [
      { currencyCode: "IDR", currencyMinorUnit: 0, remaining: version ? 60000 : 100000, invoices: [] },
    ] } } });
  });
  await page.goto("/s/customer");
  const idr = page.getByRole("region", { name: "IDR" });
  await expect(idr).toContainText("100.000");
  stage = 1;
  try {
    await resume(page);
    await expect.poll(() => methods).toEqual(["GET"]);
    await expect(idr).toHaveCount(0);
  } finally { release(); }
  await expect(idr).toContainText("60.000");
  stage = 2;
  await resume(page, true);
  await expect(page.getByRole("heading", { name: "Rekap tidak tersedia" })).toBeVisible();
  await expect(idr).toHaveCount(0);
  expect(methods).toEqual(["GET", "GET"]);
});

const proof = {
  freeInvoice: true, status: "active", reversedAt: null, replacementNumber: null,
  businessName: "Toko", customerName: "Sore", invoiceNumber: "INV-100", invoicePublicId: null,
  currencyCode: "IDR", currencyMinorUnit: 0, returnNumber: "RT-100", createdAt: "2026-12-11T18:00:00Z",
  total: 0, creditAmount: 0, refundAmount: 0, remainingAfter: 0, refundMethod: null,
  items: [{ description: "Teh", qty: 2, amount: 0 }],
};

for (const update of ["cancelled", "corrected", "offline", "missing", "unchanged"]) {
  test("a return proof rechecks before print and only prints the reviewed version (" + update + ")", async ({ page }) => {
    let checking = false;
    const methods: string[] = [];
    await page.route("**/api/v1/returns/public/proof", route => {
      if (checking) methods.push(route.request().method());
      if (checking && update === "missing") return route.fulfill({ status: 404, json: {} });
      const revised = checking && (update === "cancelled" || update === "corrected");
      const data = revised ? { ...proof, status: update, reversedAt: "2026-12-12T01:00:00Z", replacementNumber: "RT-101" } : proof;
      return route.fulfill({ json: { data } });
    });
    await page.goto("/retur/proof");
    const print = page.getByRole("button", { name: "Cetak bukti retur" });
    await expect(print).toBeVisible();
    checking = true;
    if (update === "offline") await page.context().setOffline(true);
    await print.click();
    const printed = page.locator("body[data-printed]");
    if (update === "unchanged") {
      await expect(printed).toHaveCount(1);
      expect(methods).toEqual(["GET"]);
      return;
    }
    if (update === "cancelled" || update === "corrected") {
      await expect(page.getByRole("heading", { name: /Bukti retur (dibatalkan|dikoreksi)/ })).toBeVisible();
      await expect(printed).toHaveCount(0);
      await page.getByRole("button", { name: "Cetak arsip" }).click();
      await expect(printed).toHaveCount(1);
      expect(methods).toEqual(["GET", "GET"]);
    } else {
      const message = update === "offline" ? "Anda sedang offline" : "Bukti retur tidak tersedia";
      await expect(page.getByRole("heading", { name: message, exact: true })).toBeVisible();
      await expect(printed).toHaveCount(0);
      await expect(print).toHaveCount(0);
    }
  });
}

test("a delayed print check cannot print a revoked return after resume", async ({ page }) => {
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  let stage = "load";
  let reads = 0;
  await page.route("**/api/v1/returns/public/late", async route => {
    if (stage === "revoked") return route.fulfill({ status: 404, json: {} });
    if (stage === "print") { reads++; await hold; }
    return route.fulfill({ json: { data: proof } });
  });
  await page.goto("/retur/late");
  const print = page.getByRole("button", { name: "Cetak bukti retur" });
  await expect(print).toBeVisible();
  stage = "print";
  try {
    await print.click();
    await expect.poll(() => reads).toBe(1);
    stage = "revoked";
    await resume(page, true);
    await expect(page.getByRole("heading", { name: "Bukti retur tidak tersedia" })).toBeVisible();
  } finally { release(); }
  await expect(print).toHaveCount(0);
  await expect(page.locator("body[data-printed]")).toHaveCount(0);
});
