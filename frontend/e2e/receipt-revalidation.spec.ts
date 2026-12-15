import { expect, test, type Page } from "@playwright/test";

const receipt = {
  status: "active", publicId: "review-receipt", invoicePublicId: "review-invoice",
  receiptNumber: "KWT-2026-0192", invoiceNumber: "INV-2026-0012",
  businessName: "Studio Sela", customerName: "Kedai Sore",
  date: "2026-12-12", method: "transfer", currencyCode: "IDR", currencyMinorUnit: 0,
  amount: "500000", invoiceTotal: "1250000", remainingAfter: "750000", currentRemaining: "750000",
};

type State = "active" | "settled" | "missing" | "cancelled" | "unavailable";

async function openReceipt(page: Page, baseURL: string) {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL }]);
  await page.addInitScript(() => {
    window.print = () => { document.documentElement.dataset.printed = document.body.innerText; };
  });
  let state: State = "active";
  const requests: string[] = [];
  await page.route("**/api/v1/receipts/public/" + receipt.publicId, route => {
    requests.push(route.request().method());
    if (state === "missing" || state === "unavailable") {
      return route.fulfill({ status: state === "missing" ? 404 : 503, json: {} });
    }
    const data = state === "cancelled"
      ? { ...receipt, status: "cancelled", currentRemaining: "1250000", cancelledAt: "2026-12-13T08:00:00Z" }
      : { ...receipt, currentRemaining: state === "settled" ? "0" : receipt.currentRemaining };
    return route.fulfill({ json: { data } });
  });
  await page.goto("/r/" + receipt.publicId);
  const print = page.getByRole("button", { name: "Cetak kuitansi" });
  const amount = (label: string) => page.getByText(label, { exact: true }).locator("+ dd");
  const current = amount("Sisa tagihan saat ini");
  await expect(current).toHaveText(/Rp\s?750\.000/);
  await expect(print).toBeEnabled();
  requests.length = 0;
  return {
    amount, current, print, requests, change: (next: State) => { state = next; },
    printed: page.locator("html[data-printed]"),
  };
}

test("a later settlement requires reviewing the new balance before printing an older installment", async ({ page, baseURL }) => {
  const { amount, current, print, requests, change, printed } = await openReceipt(page, baseURL!);
  change("settled");
  await print.click();
  await expect(current).toHaveText(/Rp\s?0$/);
  await expect(amount("Jumlah diterima")).toHaveText(/Rp\s?500\.000/);
  await expect(amount("Sisa setelah pembayaran ini")).toHaveText(/Rp\s?750\.000/);
  await expect(page.locator(".bk-stamp")).toHaveText("Diterima");
  await expect(page.getByText(/kuitansi berubah|saldo berubah|periksa kembali/i).first()).toBeVisible();
  await expect(printed).toHaveCount(0);
  expect(requests).toEqual(["GET"]);
  await print.click();
  await expect(printed).toHaveAttribute("data-printed", /500\.000/);
  expect(requests).toEqual(["GET", "GET"]);
});

for (const state of ["missing", "cancelled"] as const) {
  test("a " + state + " receipt cannot print the previously loaded proof", async ({ page, baseURL }) => {
    const { print, requests, change, printed } = await openReceipt(page, baseURL!);
    change(state);
    await print.click();
    await expect.poll(() => requests.length).toBeGreaterThan(0);
    if (state === "cancelled") await expect(page.getByRole("heading", { name: /batal/i })).toBeVisible();
    else await expect(page.getByText(/tidak tersedia|tidak ditemukan|kedaluwarsa|tidak aktif/i).first()).toBeVisible();
    await expect(print).toHaveCount(0);
    await expect(page.locator(".bk-stamp")).toHaveCount(0);
    await expect(printed).toHaveCount(0);
    expect(requests).toEqual(["GET"]);
  });
}

test("when the server is unavailable the old receipt is never sent to print", async ({ page, baseURL }) => {
  const { print, requests, change, printed } = await openReceipt(page, baseURL!);
  change("unavailable");
  await print.click();
  await expect.poll(() => requests.length).toBeGreaterThan(0);
  await expect(page.getByText(/coba lagi|belum dapat|belum bisa|gagal memeriksa|tidak dapat/i).first()).toBeVisible({ timeout: 40000 });
  await expect(printed).toHaveCount(0);
  expect(requests.every(method => method === "GET")).toBe(true);
});

for (const restore of ["visible", "pageshow"] as const) {
  test("the public receipt rechecks its balance on " + restore + " without printing", async ({ page, baseURL }) => {
    const { current, requests, change, printed } = await openReceipt(page, baseURL!);
    change("settled");
    await page.evaluate(event => {
      if (event === "pageshow") {
        window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
      } else {
        for (const value of ["hidden", "visible"]) {
          Object.defineProperty(document, "visibilityState", { configurable: true, value });
          document.dispatchEvent(new Event("visibilitychange"));
        }
      }
    }, restore);
    await expect(current).toHaveText(/Rp\s?0$/);
    await expect(printed).toHaveCount(0);
    expect(requests).toEqual(["GET"]);
  });
}
