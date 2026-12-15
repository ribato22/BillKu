import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

const password = "BillKu-collection-test";
const currencyPicker = /mata uang|currency/i;
const recordPayment = /catat pembayaran|record payment/i;
const customerName = "Atelier Nusa Reka Bentuk dan Komunikasi Visual Indonesia";

function dateOffset(days: number) {
  const date = new Date(Date.now() + 7 * 3_600_000 + days * 86_400_000);
  return date.toISOString().slice(0, 10);
}

async function createShop(page: Page) {
  const registered = await page.request.post("/api/v1/auth/register", {
    data: { email: randomUUID() + "@example.test", password, businessName: "Studio Arunika" },
  });
  expect(registered.ok()).toBe(true);
  const account = (await registered.json()).data;
  const headers = { Authorization: "Bearer " + account.accessToken };
  const customer = await page.request.post("/api/v1/customers", { headers, data: { name: customerName } });
  expect(customer.ok()).toBe(true);
  const customerId = (await customer.json()).data.id;

  async function invoice(currencyCode: string, unitPrice: number, daysFromToday: number, issue = true) {
    const result = await page.request.post("/api/v1/invoices", { headers, data: {
      customerId, currencyCode, issueDate: dateOffset(-30), dueDate: dateOffset(daysFromToday),
      items: [{ description: "Desain kemasan", qty: 1, unitPrice }],
    } });
    expect(result.ok()).toBe(true);
    const created: { id: string; invoiceNumber: string } = (await result.json()).data;
    if (issue) {
      const issued = await page.request.patch("/api/v1/invoices/" + created.id + "/status", { headers, data: { status: "sent" } });
      expect(issued.ok()).toBe(true);
    }
    return created;
  }

  async function pay(id: string, amount: number) {
    const paid = await page.request.post("/api/v1/invoices/" + id + "/payments", { headers, data: {
      date: dateOffset(0), method: "transfer", amount,
    } });
    expect(paid.ok()).toBe(true);
  }

  return { invoice, pay, headers };
}

test("recent invoices show each balance and return to the same dashboard currency after a mobile installment", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  await page.setViewportSize({ width: 360, height: 640 });
  const shop = await createShop(page);
  const partial = await shop.invoice("USD", 12035, -7);
  await shop.pay(partial.id, 2000);
  const paid = await shop.invoice("USD", 3200, 3);
  await shop.pay(paid.id, 3200);
  const draft = await shop.invoice("USD", 2400, 3, false);
  const rupiah = await shop.invoice("IDR", 750000, -7);

  await page.goto("/dashboard");
  await page.getByLabel(currencyPicker).selectOption("USD");
  const recent = page.getByRole("region", { name: "Faktur terbaru" });
  const item = (number: string) => recent.getByRole("listitem").filter({ hasText: number });
  const row = item(partial.invoiceNumber);
  await expect(row).toContainText(customerName);
  await expect(row).toContainText(/120[.,]35/);
  await expect(row).toContainText(/100[.,]35/);
  await expect(item(rupiah.invoiceNumber)).toHaveCount(0);
  for (const invoice of [paid, draft]) {
    await expect(item(invoice.invoiceNumber)).toBeVisible();
    await expect(item(invoice.invoiceNumber).getByRole("link", { name: recordPayment })).toHaveCount(0);
  }
  const action = row.getByRole("link", { name: recordPayment });
  await action.scrollIntoViewIfNeeded();
  await expect(action).toBeInViewport({ ratio: 1 });
  expect(await recent.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  await action.click();
  await expect(page).toHaveURL(url => url.pathname === "/dashboard/payments/new" && url.searchParams.get("invoiceId") === partial.id);
  const amount = page.locator("#amount");
  await expect(amount).toHaveValue("100.35");
  await amount.fill("20.25");
  await page.getByRole("button", { name: /simpan pembayaran/i }).click();
  await expect(page.getByRole("heading", { name: "Pembayaran tercatat" })).toBeVisible();
  await page.getByRole("link", { name: /kembali ke ringkasan/i }).click();
  await expect(page).toHaveURL(url => url.pathname === "/dashboard" && url.searchParams.get("currencyCode") === "USD");
  await expect(page.getByLabel(currencyPicker)).toHaveValue("USD");
  await expect(row).toContainText(/80[.,]10/);
  await expect(row).toContainText(/120[.,]35/);
  await expect(row).not.toContainText(/100[.,]35/);
  const summary = await page.request.get("/api/v1/invoices/" + partial.id + "/payments/summary", { headers: shop.headers });
  expect((await summary.json()).data).toMatchObject({ totalPaid: 4025, remaining: 8010 });
});

test("the mobile overdue link preserves currency and lets an owner record installments without leaving the collection list", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  await page.setViewportSize({ width: 390, height: 844 });
  const shop = await createShop(page);
  const late = await shop.invoice("USD", 12035, -7);
  await shop.pay(late.id, 2000);
  await shop.invoice("USD", 6400, 0);
  await shop.invoice("USD", 1200, 3);
  await shop.invoice("USD", 2400, -7, false);
  await shop.invoice("USD", 0, -7);
  const paid = await shop.invoice("USD", 3200, -7);
  await shop.pay(paid.id, 3200);
  await shop.invoice("IDR", 750000, -7);

  await page.goto("/dashboard");
  await page.getByLabel(currencyPicker).selectOption("USD");
  const overdue = page.getByRole("link", { name: /1 faktur melewati jatuh tempo/i });
  await expect(overdue).toHaveAttribute("href", /currencyCode=USD/);
  await overdue.click();
  const expectedUrl = (url: URL) => url.pathname === "/dashboard/invoices"
    && url.searchParams.get("status") === "overdue" && url.searchParams.get("currencyCode") === "USD";
  await expect(page).toHaveURL(expectedUrl);
  await expect(page.getByLabel(currencyPicker)).toHaveValue("USD");

  const item = page.getByRole("row").filter({ has: page.getByRole("link", { name: late.invoiceNumber, exact: true }) });
  await expect(item).toContainText(customerName);
  await expect(item).toContainText(/100[.,]35/);
  await expect(item).toContainText(/sebagian/i);
  await expect(item).toContainText(/terlambat 7 hari/i);
  await expect(page.getByRole("row").filter({ has: page.getByRole("link") })).toHaveCount(1);
  const search = page.getByRole("searchbox", { name: /faktur|pelanggan/i });
  await expect(search).toBeInViewport({ ratio: 1 });
  const action = item.getByRole("link", { name: recordPayment });
  await expect(action).toBeInViewport({ ratio: 1 });
  const region = page.locator('[data-slot="table-container"]').filter({ has: item });
  expect(await region.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(391);

  await action.click();
  const invoicePicker = page.locator("#invoice");
  await expect(invoicePicker).toContainText(customerName);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(391);
  await invoicePicker.click();
  const option = page.getByRole("option").filter({ hasText: late.invoiceNumber });
  await expect(option).toContainText(customerName);
  await expect(option).toBeInViewport({ ratio: 1 });
  expect(await option.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await option.click();
  const submit = page.getByRole("button", { name: /simpan pembayaran/i });
  await submit.scrollIntoViewIfNeeded();
  await expect(submit).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => window.scrollX)).toBe(0);
  await page.getByRole("link", { name: /kembali/i }).click();
  await expect(page).toHaveURL(expectedUrl);
  await expect(item).toContainText(/100[.,]35/);
  await search.fill("Nusa Reka");

  for (const [before, amount] of [["100.35", "20.25"], ["80.1", "80.1"]]) {
    await action.click();
    await expect(page).toHaveURL(url => url.pathname === "/dashboard/payments/new" && url.searchParams.get("invoiceId") === late.id);
    const input = page.locator("#amount");
    await expect.poll(async () => Number(await input.inputValue())).toBe(Number(before));
    await input.fill(amount);
    const saved = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith("/invoices/" + late.id + "/payments"));
    await page.getByRole("button", { name: /simpan pembayaran/i }).click();
    expect((await saved).ok()).toBe(true);
    await expect(page.getByRole("heading", { name: "Pembayaran tercatat" })).toBeVisible();
    await page.getByRole("link", { name: "Lanjut ke faktur terlambat" }).click();
    await expect(page).toHaveURL(expectedUrl);
    await expect(search).toHaveValue("Nusa Reka");
    if (amount === "20.25") {
      await expect(item).toContainText(/80[.,]10/);
      await expect(item).toContainText(/sebagian/i);
    }
  }
  await expect(item).toHaveCount(0);
  await search.fill("");
  await expect(page.getByRole("status").filter({ hasText: "Tidak ada faktur terlambat dalam USD." })).toBeVisible();
  await expect(page.getByRole("link", { name: recordPayment })).toHaveCount(0);
  const summary = await page.request.get("/api/v1/invoices/" + late.id + "/payments/summary", { headers: shop.headers });
  expect((await summary.json()).data).toMatchObject({ totalPaid: 12035, remaining: 0 });
  await page.getByRole("link", { name: "Hapus filter" }).click();
  await expect(page).toHaveURL(url => !url.searchParams.has("status") && url.searchParams.get("currencyCode") === "USD");
  await expect(item).toContainText("Lunas");
  await expect(item.getByRole("link", { name: recordPayment })).toHaveCount(0);
  await page.goto("/dashboard");
  await page.getByLabel(currencyPicker).selectOption("USD");
  await expect(page.getByText(/tidak ada yang jatuh tempo/i)).toBeVisible();
});

test("desktop preserves invoice table and a mobile staff member can open a late invoice without payment actions", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "en", url: baseURL! }]);
  const shop = await createShop(page);
  const late = await shop.invoice("IDR", 750000, -3);
  await page.goto("/dashboard/invoices?status=overdue&currencyCode=IDR");
  const row = page.getByRole("row").filter({ has: page.getByRole("link", { name: late.invoiceNumber }) });
  await expect(page.getByRole("columnheader", { name: /customer/i })).toBeVisible();
  await expect(row).toContainText(/750[.,]000/);
  const email = randomUUID() + "@example.test";
  const invite = await page.request.post("/api/v1/team/invite", { headers: shop.headers, data: { email, role: "staff" } });
  expect(invite.ok()).toBe(true);
  const invitePath = (await invite.json()).data.invitePath as string;
  const token = new URLSearchParams(invitePath.split("#")[1]).get("token");
  const accepted = await page.request.post("/api/v1/auth/accept-invite", { data: { email, password, token } });
  expect(accepted.ok()).toBe(true);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await expect(row).toContainText(/750[.,]000/);
  await expect(row.getByRole("link", { name: recordPayment })).toHaveCount(0);
  await row.getByRole("link", { name: late.invoiceNumber }).click();
  await expect(page).toHaveURL(new RegExp("/dashboard/invoices/" + late.id + "$"));
  await expect(page.getByRole("heading", { name: late.invoiceNumber })).toBeVisible();
});
