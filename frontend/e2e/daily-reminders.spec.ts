import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

async function signIn(page: Page) {
  const signup = await page.request.post("/api/v1/auth/register", { data: {
    email: `pilot-${randomUUID()}@example.test`, password: "BillKu-browser-test", businessName: "Pilot harian",
  } });
  expect(signup.ok()).toBe(true);
  return { Authorization: "Bearer " + (await signup.json()).data.accessToken };
}

test("the owner can create H-3, change it to H+1 and disable the saved WhatsApp schedule", async ({ page }) => {
  const headers = await signIn(page);
  await page.goto("/dashboard/settings/reminders");
  await page.getByRole("button", { name: /tambah jadwal|add schedule/i }).first().click();
  await page.getByLabel(/template pesan|message template/i).fill("Invoice {invoice_number}: {amount}");
  await page.getByRole("button", { name: /simpan|save/i }).click();
  const read = async () => (await (await page.request.get("/api/v1/whatsapp/reminder-schedules", { headers })).json()).data;
  await expect.poll(read).toEqual([expect.objectContaining({ triggerDays: -3, isActive: true })]);
  await page.reload();
  await page.getByLabel(/pemicu|trigger/i).selectOption("after");
  await page.getByRole("spinbutton").fill("1");
  await page.getByRole("switch").click();
  await page.getByRole("button", { name: /simpan|save/i }).click();
  await expect.poll(read).toEqual([expect.objectContaining({ triggerDays: 1, isActive: false })]);
});

test("the offline WhatsApp device offers a verified compose link and preserves delivery history", async ({ page }) => {
  const headers = await signIn(page);
  const customer = await page.request.post("/api/v1/customers", { headers, data: { name: "Pilot Customer", phone: "081200000000" } });
  const customerId = (await customer.json()).data.id;
  const create = async () => {
    const result = await page.request.post("/api/v1/invoices", { headers, data: {
      customerId, issueDate: "2026-01-01", dueDate: "2026-01-04", items: [{ description: "Jasa", qty: 1, unitPrice: 1000000 }],
    } });
    expect(result.ok()).toBe(true);
    return (await result.json()).data;
  };
  const issued = await create();
  const draft = await create();
  const receipt = await page.request.post(`/api/v1/invoices/${issued.id}/payments`, { headers, data: {
    date: "2026-01-03", amount: 400000, method: "cash",
  } });
  expect(receipt.ok()).toBe(true);
  await page.goto("/dashboard/reminders");
  await expect(page.getByRole("row").filter({ hasText: draft.invoiceNumber })).toHaveCount(0);
  const row = page.getByRole("row").filter({ hasText: issued.invoiceNumber });
  await row.getByRole("button", { name: /pratinjau|preview/i }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText(/600[.,]000/);
  const link = dialog.getByRole("link", { name: /buka whatsapp|open whatsapp/i });
  const url = new URL((await link.getAttribute("href"))!);
  expect(url.hostname).toBe("wa.me");
  expect(url.pathname).toBe("/6281200000000");
  expect(url.searchParams.get("text")).toMatch(/600[.,]000/);
  const logs = await page.request.get(`/api/v1/whatsapp/invoices/${issued.id}/reminder-logs`, { headers });
  expect((await logs.json()).data).toEqual([]);
});
