import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

const apiPath = "/bank-reconciliation";
const ledger = "/dashboard/payments/reconciliation";
const date = "2026-12-07";
const reference = "HIST-TRANSFER";
test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

async function setup(page: Page) {
  const email = randomUUID() + "@example.test";
  const registered = await page.request.post("/api/v1/auth/register", { data: {
    email, password: "Bank-history-example", businessName: "Toko Riwayat",
  } });
  expect(registered.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await registered.json()).data.accessToken };
  async function api(method: string, path: string, data?: object) {
    const response = await page.request.fetch("/api/v1" + path, { method, data, headers });
    expect(response.ok(), method + " " + path).toBe(true);
    return (await response.json()).data;
  }
  await api("POST", apiPath + "/import", { account: "Bank uji",
    csv: `date,reference,description,amount,currency\n${date},${reference},Pembayaran,250000,IDR` });
  const [row] = await api("GET", apiPath);
  return { api, email, resource: apiPath + "/" + row.id };
}

test("on mobile an unmatched transfer still shows the original match, the move and the unlink", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  const { api, email, resource } = await setup(page);
  const customer = await api("POST", "/customers", { name: "Pelanggan uji" });
  async function invoice() {
    const created = await api("POST", "/invoices", { customerId: customer.id, issueDate: date, dueDate: date,
      items: [{ description: "Produksi", qty: 1, unitPrice: 500000 }] });
    await api("PATCH", "/invoices/" + created.id + "/status", { status: "sent" });
    return created;
  }
  const source = await invoice();
  const target = await invoice();
  const existing = await api("POST", "/invoices/" + target.id + "/payments", {
    date, amount: 250000, method: "transfer", idempotencyKey: randomUUID(),
  });
  const original = await api("POST", resource + "/confirm", { invoiceId: source.id });
  async function correct(input: object) {
    const review = await api("POST", resource + "/correction/preview", input);
    return api("POST", resource + "/correction", { ...input, reviewVersion: review.reviewVersion });
  }
  const moved = await correct({ mode: "move", invoiceId: target.id, paymentId: existing.id,
    expectedVersion: original.version, reason: "Sesuai bukti pembayaran kedua." });
  await correct({ mode: "unlink", expectedVersion: moved.version, reason: "Pemilik meminta pencocokan ulang." });

  await page.goto(ledger);
  await page.getByRole("checkbox", { name: "Tampilkan yang belum dicocokkan" }).check();
  const row = page.getByRole("region", { name: reference, exact: true });
  const trigger = row.getByRole("button", { name: "Lihat riwayat" });
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "Riwayat pencocokan" });
  const events = dialog.getByRole("listitem");
  await expect(events).toHaveCount(3);
  await expect(events.nth(0)).toContainText("Tautan pembayaran dilepas");
  await expect(events.nth(0)).toContainText("Pemilik meminta pencocokan ulang.");
  await expect(events.nth(0)).toContainText(target.invoiceNumber);
  await expect(events.nth(0)).toContainText("Kuitansi dipertahankan");
  await expect(events.nth(1)).toContainText("Pembayaran dipindahkan");
  await expect(events.nth(1)).toContainText(source.invoiceNumber);
  await expect(events.nth(1)).toContainText(target.invoiceNumber);
  await expect(events.nth(1)).toContainText("Sesuai bukti pembayaran kedua.");
  await expect(events.nth(1)).toContainText("Kuitansi dibatalkan");
  await expect(events.nth(2)).toContainText("Mutasi dicocokkan");
  await expect(events.nth(2)).toContainText(email);
  await expect(events.nth(2)).toContainText("Kuitansi diterbitkan");
  await expect(events.nth(2)).toContainText(source.invoiceNumber);
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await dialog.getByRole("button", { name: "Tutup" }).click();
  await expect(trigger).toBeFocused();
});

test("an owner can retry a failed history request and see an empty history in English", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "en", url: baseURL! }]);
  const { resource } = await setup(page);
  const history = "**/api/v1" + resource + "/history?*";
  await page.route(history, route => route.fulfill({ status: 503 }));
  await page.goto(ledger);
  await page.getByRole("region", { name: reference, exact: true }).getByRole("button", { name: "View history" }).click();
  const dialog = page.getByRole("dialog", { name: "Matching history" });
  await expect(dialog.getByRole("alert")).toContainText("Matching history could not be loaded");
  await page.unroute(history);
  const loaded = page.waitForResponse(response => new URL(response.url()).pathname === "/api/v1" + resource + "/history" && response.ok());
  await Promise.all([loaded, dialog.getByRole("button", { name: "Try again" }).click()]);
  await expect(dialog.getByRole("status")).toHaveText("This transaction has no recorded matches yet.");
});
