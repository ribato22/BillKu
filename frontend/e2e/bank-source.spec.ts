import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

test.use({ viewport: { width: 360, height: 720 }, timezoneId: "America/Los_Angeles" });

const day = (offset = 0) => new Date(Date.now() + (offset * 24 + 7) * 3600000).toISOString().slice(0, 10);

async function setup(page: Page, url: string, locale: string) {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: locale, url }]);
  const registered = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "Source-test-2026", businessName: "Toko sumber dana",
  } });
  expect(registered.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await registered.json()).data.accessToken };
  async function api(path: string, data?: object, method = data ? "POST" : "GET") {
    const response = await page.request.fetch("/api/v1/" + path, { method, headers, data });
    expect(response.ok(), path + " " + response.status()).toBe(true);
    return (await response.json()).data;
  }
  const customer = await api("customers", { name: "Toko Melati" });
  async function invoice(amount: number) {
    const bill = await api("invoices", { customerId: customer.id, issueDate: day(-1), dueDate: day(),
      items: [{ description: "Kertas", qty: 1, unitPrice: amount }] });
    await api("invoices/" + bill.id + "/status", { status: "sent" }, "PATCH");
    return bill as { id: string; invoiceNumber: string };
  }
  async function open(amount: number, date = day()) {
    await api("bank-reconciliation/import", { account: "Cabang",
      csv: "date,reference,description,amount,currency\n" + date + ",IN-REVIEW,Transfer," + amount + ",IDR" });
    await page.goto("/dashboard/payments/reconciliation");
    return { row: page.getByRole("region", { name: "IN-REVIEW", exact: true }), dialog: page.getByRole("dialog") };
  }
  return { api, invoice, open };
}

test("a possible internal transfer requires fresh confirmation for each invoice and correction", async ({ page, baseURL }) => {
  const { api, invoice, open } = await setup(page, baseURL!, "id");
  const bank = (account: string, amount: number) => api("reports/opening-balances", {
    requestId: randomUUID(), date: day(-2), kind: "bank", account, amount, currencyCode: "IDR",
  });
  const source = await bank("Utama", 500000), target = await bank("Cabang", 0);
  await api("reports/internal-transfers", { requestId: randomUUID(), date: day(-1), sourceId: source.id,
    targetId: target.id, amount: 100000, fee: 0 });
  const a = await invoice(100000), b = await invoice(100000);
  const { row, dialog } = await open(100000);
  const choose = (number: string) => dialog.getByRole("radio", { name: new RegExp(number) }).click();
  const consent = dialog.getByRole("checkbox", { name: /pembayaran pelanggan yang berbeda/i });
  const confirm = dialog.getByRole("button", { name: "Konfirmasi pembayaran" });
  await row.getByRole("button", { name: "Pilih faktur", exact: true }).click();
  await choose(a.invoiceNumber);
  await expect(confirm).toBeDisabled();
  await expect(dialog.getByRole("heading", { name: "Tinjau pembayaran" })).toBeFocused();
  await expect(dialog.getByText("Periksa sumber dana", { exact: true })).toBeInViewport();
  await expect(dialog).toContainText("Transfer internal masuk");
  await expect(dialog).toContainText("Utama");
  await expect(dialog.getByRole("link", { name: /Neraca/ })).toHaveAttribute("href", "/dashboard/reports/balance-sheet?currencyCode=IDR");
  await expect(dialog.locator('time[datetime="' + day(-1) + '"]')).toBeVisible();
  await consent.check();
  await expect(confirm).toBeEnabled();
  await dialog.getByRole("button", { name: "Ganti faktur" }).click();
  await choose(b.invoiceNumber);
  await expect(consent).not.toBeChecked();
  await expect(confirm).toBeDisabled();
  expect(await api("invoices/" + a.id + "/payments")).toHaveLength(0);
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await consent.check();
  await confirm.click();
  await expect(row).toContainText(b.invoiceNumber);
  await row.getByRole("button", { name: "Koreksi pencocokan" }).click();
  await choose(a.invoiceNumber);
  await dialog.getByLabel("Alasan koreksi").fill("Faktur pertama yang dibayar");
  await dialog.getByRole("button", { name: "Tinjau koreksi" }).click();
  const submit = dialog.getByRole("button", { name: "Konfirmasi koreksi" });
  await expect(submit).toBeDisabled();
  await expect(consent).not.toBeChecked();
  await consent.check();
  await submit.click();
  await dialog.getByRole("button", { name: "Selesai" }).click();
  await expect(row).toContainText(a.invoiceNumber);
  expect(await api("invoices/" + a.id + "/payments")).toHaveLength(1);
  expect(await api("invoices/" + b.id + "/payments")).toHaveLength(0);
  expect((await api("reports/internal-transfers?currencyCode=IDR")).history).toMatchObject([{ amount: 100000, paired: false }]);
});

test("a possible supplier refund requires a separate approval before splitting into customer payments", async ({ page, baseURL }) => {
  const { api, invoice, open } = await setup(page, baseURL!, "en");
  const order = await api("purchase-orders", { requestId: randomUUID(), orderDate: day(-1), vendorName: "Supplier Sari",
    paymentTerms: "credit", items: [{ description: "Kertas", qty: 2, unitPrice: 12500 }] });
  const po = "purchase-orders/" + order.id;
  await api(po + "/receive", { requestId: randomUUID(), items: [
    { itemId: order.items[0].id, qty: 2, expectedReceivedQty: 0, expectedStockProductId: null },
  ] });
  const paid = await api(po + "/payments", { requestId: randomUUID(), date: day(), amount: 25000, expectedRemainingAmount: 25000 });
  const line = paid.history[0].items[0];
  const claim = (await api(po + "/receipts/" + line.id + "/returns", { requestId: randomUUID(),
    expectedVersion: line.returnVersion, mode: "refund", qty: 1, reason: "Rusak" })).returns[0];
  const settled = await api(po + "/returns/" + claim.id + "/settle", { requestId: randomUUID(),
    expectedVersion: claim.settlementVersion, date: claim.minimumSettlementDate, refundMethod: "transfer", amount: "12500" });
  const a = await invoice(8000), b = await invoice(4500);
  const { row, dialog } = await open(12500, claim.minimumSettlementDate);
  const button = (name: string) => dialog.getByRole("button", { name, exact: true });
  await row.getByRole("button", { name: "Select invoice", exact: true }).click();
  await dialog.getByRole("radio", { name: new RegExp(a.invoiceNumber) }).click();
  await dialog.getByRole("checkbox", { name: /save the excess as credit/i }).check();
  await expect(button("Confirm payment")).toBeDisabled();
  await button("Match record").click();
  await expect(dialog.getByRole("radio", { name: /Supplier Sari/ })).toBeVisible();
  await button("Cancel").click();
  expect(await api("invoices/" + a.id + "/payments")).toHaveLength(0);
  await row.getByRole("button", { name: "Split transfer" }).click();
  for (const bill of [a, b]) await button("Select invoice " + bill.invoiceNumber).click();
  await button("Review split").click();
  const consent = dialog.getByRole("checkbox", { name: /separate customer payment/i });
  await expect(button("Save split")).toBeDisabled();
  await expect(dialog).toContainText("Supplier refund");
  await expect(dialog).toContainText("Supplier Sari");
  await consent.check();
  await button("Change selection").click();
  await button("Review split").click();
  await expect(consent).not.toBeChecked();
  await expect(button("Save split")).toBeDisabled();
  await consent.check();
  await button("Save split").click();
  await expect(row.getByRole("button", { name: "Correct split" })).toBeVisible();
  for (const bill of [a, b]) expect(await api("invoices/" + bill.id + "/payments")).toHaveLength(1);
  expect((await api(po)).payments).toEqual(settled.payments);
});
