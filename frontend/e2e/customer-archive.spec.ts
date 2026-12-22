import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

test.use({ viewport: { width: 360, height: 740 } });

async function directory(page: Page, baseURL: string, locale = "id") {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: locale, url: baseURL }]);
  const registration = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "Customer-archive-test", businessName: "Toko Sejahtera",
  } });
  expect(registration.ok()).toBeTruthy();
  const headers = { Authorization: "Bearer " + (await registration.json()).data.accessToken };
  async function api(method: string, path: string, data?: object) {
    const response = await page.request.fetch("/api/v1/" + path, { method, data, headers });
    expect(response.ok(), path).toBeTruthy();
    return (await response.json()).data;
  }
  const customer = await api("POST", "customers", { name: "Mawar Merah", phone: "081212345678" });
  const path = "customers/" + customer.id;
  const invoice = await api("POST", "invoices", {
    customerId: customer.id, currencyCode: "IDR", taxEnabled: false, issueDate: "2026-01-01", dueDate: "2026-01-31",
    items: [{ description: "Jasa", qty: 1, unitPrice: 250000 }],
  });
  await api("PATCH", "invoices/" + invoice.id + "/status", { status: "sent" });
  await api("POST", path + "/statement-link");
  const schedule = (description: string, nextDueDate: string) => api("POST", "recurring-invoices", {
    customerId: customer.id, frequency: "monthly", nextDueDate, items: [{ description, qty: 1, unitPrice: 150000 }],
  });
  const future = await schedule("Perawatan", "2099-01-01");
  const row = page.getByRole("row").filter({ hasText: customer.name });
  const dialog = page.getByRole("dialog");
  const action = (name: string) => dialog.getByRole("button", { name, exact: true });
  const preview = () => api("GET", path + "/archive-preview");
  return { row, dialog, action, api, path, preview, schedule, future, customer, invoice };
}

test("owner reviews balances and links, revokes a retained link and resumes only one overdue schedule", async ({ page, baseURL }) => {
  const { row, dialog, action, api, path, preview, schedule, future, customer } = await directory(page, baseURL!);
  const missed = await schedule("Konsultasi", "2026-01-15");
  const usd = await api("POST", "invoices", {
    customerId: customer.id, currencyCode: "USD", taxEnabled: false, issueDate: "2026-01-01", dueDate: "2026-01-31",
    items: [{ description: "Hosting", qty: 1, unitPrice: 10000 }],
  });
  await api("PATCH", "invoices/" + usd.id + "/status", { status: "sent" });
  await api("POST", "invoices/" + usd.id + "/payments", {
    amount: 11530, method: "transfer", idempotencyKey: randomUUID(), date: "2026-01-02", saveExcess: true, expectedRemaining: 10000,
  });
  await page.goto("/dashboard/customers");
  await page.getByRole("textbox", { name: /Cari/ }).fill("Mawar");
  await row.getByRole("button", { name: "Arsipkan" }).click();
  await expect(dialog).toContainText(/IDR.*250\.000/);
  await expect(dialog).toContainText(/USD.*15,30/);
  await expect(dialog).toContainText("Tautan rekap");
  await expect(dialog).toContainText("2099-01-01");
  const revoke = dialog.getByRole("checkbox", { name: /Cabut/ });
  await expect(revoke).toBeChecked();
  await revoke.uncheck();
  await expect(action("Arsipkan")).toBeInViewport({ ratio: 1 });
  await action("Arsipkan").click();
  await expect(dialog).toHaveCount(0);
  await expect(row).toHaveCount(0);
  expect(await preview()).toMatchObject({ archived: true, statementActive: false, schedules: expect.arrayContaining([
    expect.objectContaining({ id: missed.id, isActive: false, resumable: true }),
  ]) });
  await page.getByRole("tab", { name: "Arsip" }).click();
  const search = page.waitForRequest(req => new URL(req.url()).searchParams.get("search") === "081212345678");
  await page.getByRole("textbox", { name: /Cari/ }).fill("081212345678");
  await search;
  await row.getByRole("button", { name: "Kelola tautan" }).click();
  await expect(dialog.getByRole("button", { name: /Salin|Ganti|Atur batas/ })).toHaveCount(0);
  await action("Cabut semua").click();
  await action("Ya, cabut semua").click();
  await expect(dialog.getByRole("status")).toContainText("dicabut");
  await page.keyboard.press("Escape");
  expect((await preview()).activeLinks).toBe(0);
  await row.getByRole("button", { name: "Pulihkan" }).click();
  const overdue = dialog.getByRole("checkbox", { name: /2026-01-15/ });
  await expect(overdue).not.toBeChecked();
  await expect(dialog.getByRole("checkbox", { name: /2099-01-01/ })).not.toBeChecked();
  await overdue.check();
  await expect(dialog).toContainText("periode yang terlewat");
  const request = page.waitForRequest("**/api/v1/" + path + "/restore");
  await action("Pulihkan").click();
  expect((await request).postDataJSON()).toMatchObject({ resumeIds: [missed.id] });
  await expect(dialog).toHaveCount(0);
  await page.getByRole("tab", { name: "Aktif" }).click();
  await expect(row).toBeVisible();
  expect((await api("GET", "recurring-invoices/" + missed.id)).isActive).toBe(true);
  expect((await api("GET", "recurring-invoices/" + future.id)).isActive).toBe(false);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
});

test("lost archive response refreshes the directory without reposting and restore leaves schedules paused by default", async ({ page, baseURL }) => {
  const { row, dialog, action, api, path, preview, future } = await directory(page, baseURL!, "en");
  await page.goto("/dashboard/customers");
  await row.getByRole("button", { name: "Archive", exact: true }).click();
  const attempts: unknown[] = [];
  await page.route("**/api/v1/" + path + "/archive", async route => {
    attempts.push(route.request().postDataJSON());
    const response = await route.fetch();
    expect(response.ok()).toBeTruthy();
    await response.dispose();
    await route.abort("connectionreset");
  });
  await action("Archive").click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText("No customers yet")).toBeVisible();
  expect(attempts).toMatchObject([{ revokeLinks: true }]);
  expect(await preview()).toMatchObject({ archived: true, activeLinks: 0 });
  await page.getByRole("tab", { name: "Archived" }).click();
  await row.getByRole("button", { name: "Restore" }).click();
  await expect(dialog.getByRole("checkbox")).not.toBeChecked();
  await action("Restore").click();
  await expect(dialog).toHaveCount(0);
  await page.getByRole("tab", { name: "Active" }).click();
  await expect(row).toBeVisible();
  expect((await api("GET", "recurring-invoices/" + future.id)).isActive).toBe(false);
});
