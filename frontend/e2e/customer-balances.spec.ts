import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";

const route = "**/api/v1/customer-balances";
const source = {
  invoiceId: "source", invoiceNumber: "INV-100", customerId: "buyer", customerName: "Studio Nusa", currencyCode: "IDR",
  currencyMinorUnit: 0, available: 400000, pendingPosting: false, earliestDate: "2025-01-01", history: [],
  targets: [{ invoiceId: "next", invoiceNumber: "INV-200", issueDate: "2025-02-01", remaining: 300000, currencyMinorUnit: 0 }],
};
const reviewVersion = "a".repeat(64);

async function owner(page: Page, baseURL: string, locale: string) {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: locale, url: baseURL }]);
  const signup = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "Customer-balance-test", businessName: "Toko Merah",
  } });
  expect(signup.ok()).toBe(true);
}

test("mobile customer balances record one partial refund after a lost response and expose printable proof", async ({ page, context, baseURL }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await owner(page, baseURL!, "id");
  const entry = { id: "refund-id", kind: "refund", amount: 150000, date: "2025-03-12", method: "cash",
    actorName: "Owner private", reason: "Kembali ke pelanggan", proofNumber: "SB-TEST-1" };
  let committed: unknown;
  let preview: unknown;
  await page.route(route, request => request.fulfill({ json: { data: [
    committed ? { ...source, available: 250000, history: [entry] } : source,
    { ...source, invoiceId: "usd", invoiceNumber: "INV-USD", available: 555, currencyCode: "USD", currencyMinorUnit: 2, pendingPosting: true },
  ] } }));
  await page.route(route + "/source/preview", request => {
    preview = request.request().postDataJSON();
    return request.fulfill({ json: { data: { availableBefore: 400000, availableAfter: 250000, reviewVersion } } });
  });
  await page.route(route + "/requests/**", request => {
    expect(request.request().method()).toBe("GET");
    expect(request.request().url()).toContain("/requests/" + (committed as { requestId: string }).requestId);
    return request.fulfill({ json: { data: { status: "saved", sourceInvoiceId: source.invoiceId, useId: entry.id, result: entry } } });
  });
  await page.route(route + "/source", request => {
    const data = request.request().postDataJSON();
    expect(data).toEqual({ ...preview as object, reviewVersion, confirmed: true });
    if (!committed) { committed = data; return request.abort("connectionreset"); }
    throw Error("Checking a refund must not post it again");
  });
  await page.goto("/dashboard/payments");
  await page.getByRole("link", { name: "Saldo pelanggan" }).click();
  const usd = page.getByRole("region", { name: "Studio Nusa · USD" });
  await expect(usd).toContainText(/5,55/);
  await expect(usd.getByRole("button")).toHaveCount(0);
  const idr = page.getByRole("region", { name: "Studio Nusa · IDR" });
  await idr.getByRole("button", { name: "Catat pengembalian" }).click();
  const dialog = page.getByRole("dialog");
  const amount = dialog.getByLabel("Nominal (IDR)");
  const review = dialog.getByRole("button", { name: "Tinjau transaksi" });
  await dialog.getByRole("combobox").selectOption("cash");
  await amount.fill("400001");
  await dialog.getByLabel("Tanggal transaksi").fill(entry.date);
  await dialog.getByLabel("Alasan").fill(entry.reason);
  await expect(review).toBeDisabled();
  await amount.fill("150000");
  await review.click();
  await expect(dialog).toContainText(/400\.000.*250\.000/);
  expect(preview).toEqual({ amount: 150000, kind: "refund", requestId: expect.any(String), method: "cash", reason: entry.reason, date: entry.date });
  const save = dialog.getByRole("button", { name: "Simpan pengembalian" });
  await expect(save).toBeDisabled();
  await dialog.getByRole("checkbox").check();
  await context.setOffline(true);
  await expect(save).toBeDisabled();
  await context.setOffline(false);
  await expect(save).toBeInViewport({ ratio: 1 });
  await save.click();
  await expect(dialog.getByRole("alert")).toContainText("Hasil belum diketahui");
  await dialog.getByRole("button", { name: "Periksa hasil" }).click();
  await expect(dialog.getByRole("status")).toContainText("Transaksi tersimpan");
  await expect(dialog).toContainText(entry.proofNumber);
  await expect(dialog).toContainText(entry.actorName);
  await page.emulateMedia({ media: "print" });
  await expect(dialog.getByText(entry.actorName)).toBeHidden();
  await expect(dialog.getByText(entry.reason)).toBeHidden();
  await expect(dialog.getByText("Studio Nusa")).toBeVisible();
  await page.emulateMedia({ media: "screen" });
  await page.keyboard.press("Escape");
  await expect(idr).toContainText(/250\.000/);
  await idr.getByText("Riwayat (1)").click();
  await idr.getByRole("button", { name: "Lihat bukti" }).click();
  await expect(dialog).toContainText(entry.proofNumber);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
});

test("customer balances apply credit with exact precision, refresh stale previews and exclude the transfer from cash and CSV totals", async ({ page, baseURL }) => {
  await owner(page, baseURL!, "en");
  const entry = { id: "apply-id", kind: "apply", amount: 1250, date: "2025-03-15", reason: "Next order", proofNumber: "SB-TEST-2",
    targetInvoiceId: "next", targetInvoiceNumber: "INV-200", actorName: "Owner", receiptNumber: "KWT-TEST-2", receiptPublicId: "proof" };
  let commits = 0;
  let preview: unknown;
  await page.route(route, request => request.fulfill({ json: { data: [{
    ...source, currencyCode: "USD", currencyMinorUnit: 2, available: commits === 2 ? 750 : 2000,
    targets: [{ ...source.targets[0], currencyMinorUnit: 1, remaining: 180 }], history: commits === 2 ? [entry] : [],
  }] } }));
  await page.route(route + "/source/preview", request => {
    preview = request.request().postDataJSON();
    return request.fulfill({ json: { data: {
      reviewVersion, availableBefore: 2000, availableAfter: 750,
      targetInvoiceNumber: "INV-200", targetMinorUnit: 1, targetBefore: 180, targetAmount: 125, targetAfter: 55,
    } } });
  });
  await page.route(route + "/source", request => {
    expect(request.request().postDataJSON()).toEqual({ ...preview as object, reviewVersion });
    return request.fulfill(++commits === 1 ? { status: 409, json: {} } : { json: { data: entry } });
  });
  await page.goto("/dashboard/payments/customer-balances?source=source");
  const dialog = page.getByRole("dialog");
  for (let i = 0; i < 2; i++) {
    await page.getByRole("button", { name: "Apply to invoice" }).click();
    await dialog.getByLabel("Target invoice").selectOption("next");
    await dialog.getByLabel("Transaction date").fill(entry.date);
    await dialog.getByLabel("Reason").fill(entry.reason);
    const amount = dialog.getByLabel("Amount (USD)");
    await amount.fill("18.10");
    await expect(dialog.getByRole("alert")).toContainText("exceeds the balance due");
    await amount.fill("12.51");
    await expect(dialog.getByRole("alert")).toContainText("decimal places");
    await amount.fill("12.50");
    await dialog.getByRole("button", { name: "Review transaction" }).click();
    await expect(dialog).toContainText(/18,0.*5,5/);
    expect(preview).toEqual({ amount: entry.amount, requestId: expect.any(String), kind: "apply", targetInvoiceId: "next", date: entry.date, reason: entry.reason });
    await dialog.getByRole("button", { name: "Apply balance" }).click();
    if (!i) {
      await expect(dialog.getByRole("alert")).toContainText("Review the balance");
      await dialog.getByRole("button", { name: "Reload" }).click();
    }
  }
  await expect(dialog.getByRole("link", { name: "Open receipt" })).toHaveAttribute("href", "/r/proof");
  await page.keyboard.press("Escape");
  const original = { invoiceId: "source", id: "payment", invoice: { invoiceNumber: "INV-100", currencyMinorUnit: 2 },
    currencyCode: "USD", date: "2025-03-14", method: "transfer", amount: 3000, canCancel: false };
  await page.route("**/api/v1/payments?includeCancelled=true", request => request.fulfill({ json: { data: [
    { ...original, id: "credit", invoiceId: "next", invoice: { invoiceNumber: "INV-200", currencyMinorUnit: 1 },
      fromCustomerBalance: true, amount: 125, method: "other" }, original,
  ] } }));
  await page.goto("/dashboard/payments");
  await expect(page.locator("tbody tr")).toHaveCount(2);
  await expect(page.locator("tbody tr").first()).toContainText("Customer balance");
  await expect(page.locator("tbody").getByRole("button")).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Active payment totals" })).toContainText("30,00");
  await expect(page.locator("output")).toContainText("30,00");
  const [file] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: /Download CSV/i }).click()]);
  expect(await readFile(await file.path(), "utf8")).toContain('"Customer balance","USD","12.5","Active","0"');
});
