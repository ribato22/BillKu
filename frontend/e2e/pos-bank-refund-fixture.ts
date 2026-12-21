import { randomUUID } from "node:crypto";
import { expect, type Page } from "@playwright/test";

const day = (offset = 0) => new Date(Date.now() + (offset * 24 + 7) * 3600000).toISOString().slice(0, 10);
const bank = "bank-reconciliation";

export async function registerRefund(page: Page, url: string, method: "qris" | "transfer", locale = "id") {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: locale, url }]);
  const registration = await page.request.post("/api/v1/auth/register", { data: {
    businessName: "Kedai Kemuning", email: randomUUID() + "@example.test", password: "Kasir-Refund-26",
  } });
  expect(registration.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await registration.json()).data.accessToken };
  async function api(path: string, data?: object) {
    const response = await page.request.fetch("/api/v1/" + path, { method: data ? "POST" : "GET", headers, data });
    expect(response.ok(), path + " " + response.status()).toBe(true);
    return (await response.json()).data;
  }

  const account = "Bank Kemuning";
  const { id: accountId } = await api("reports/opening-balances", {
    requestId: randomUUID(), account, kind: "bank", currencyCode: "IDR", date: day(-4), amount: 0,
  });
  const product = await api("products", {
    name: "Cokelat", price: 10000, unitCost: 4000, trackStock: true, currentStock: 30,
  });
  const shift = await api("pos/sessions/open", { openingCash: 0 });
  const sale = await api("pos/sessions/" + shift.id + "/transactions", {
    requestId: randomUUID(), cashAccountId: accountId, paymentMethod: method,
    items: [{ productId: product.id, productName: product.name, unitPrice: 10000, qty: 10 }],
  });
  const path = "pos/transactions/" + sale.id + "/adjustments";
  async function adjust(input: object) {
    const { reviewVersion } = await api(path + "/preview", input);
    await api(path, { ...input, reviewVersion, requestId: randomUUID(), reason: "Koreksi pesanan" });
    return (await api(path)).latestReturn;
  }
  const refund = (qty: number) => adjust({
    mode: "return", paymentMethod: method, cashAccountId: accountId,
    items: [{ id: sale.items[0].id, qty, restock: true }],
  });
  async function upload(reference: string, amount: number) {
    const csv = "date,reference,description,amount,currency\n" + [day(), reference, "Kemuning", amount, "IDR"].join(",");
    const { mapping } = await api(bank + "/columns", { csv });
    const input = { account, accountId, csv, mapping: { ...mapping, includeOutgoing: true } };
    const { reviewVersion } = await api(bank + "/preview", input);
    await api(bank + "/import", { ...input, reviewVersion, requestId: randomUUID(), acceptWarnings: true });
    const entry = (await api(bank)).find((item: { reference: string }) => item.reference === reference);
    await page.goto("/dashboard/payments/reconciliation?accountId=" + accountId);
    return { row: page.getByRole("region", { name: reference, exact: true }), resource: bank + "/" + entry.id };
  }
  const dialog = page.getByRole("dialog");
  const button = (name: string) => dialog.getByRole("button", { name, exact: true });
  const book = () => api("reports/opening-balances?currencyCode=IDR");
  const stock = async () => (await api("products/" + product.id)).currentStock;
  return { api, sale, adjust, refund, upload, book, stock, dialog, button };
}
