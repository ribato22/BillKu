import { randomUUID } from "node:crypto";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

const password = "BillKu-staff-browser-test";
const inviteLabel = /tautan undangan|invitation link/i;
const workspaceLabel = /usaha aktif|active business/i;

async function makeShop(request: APIRequestContext, businessName: string, customerName: string) {
  const email = randomUUID() + "@example.test";
  const registered = await request.post("/api/v1/auth/register", { data: { email, password, businessName } });
  expect(registered.ok()).toBe(true);
  const owner = (await registered.json()).data;
  const headers = { Authorization: "Bearer " + owner.accessToken };
  const customer = await request.post("/api/v1/customers", { headers, data: { name: customerName } });
  expect(customer.ok()).toBe(true);
  const invoice = await request.post("/api/v1/invoices", { headers, data: {
    customerId: (await customer.json()).data.id, issueDate: "2026-12-02", dueDate: "2026-12-20",
    items: [{ description: customerName, qty: 1, unitPrice: 450000 }],
  } });
  expect(invoice.ok()).toBe(true);
  return { headers, shopId: owner.business.id as string, invoice: (await invoice.json()).data };
}

async function invite(owner: Page, email: string) {
  await owner.goto("/dashboard/team");
  await owner.locator("#invite-email").fill(email);
  await owner.locator("form").filter({ has: owner.locator("#invite-email") }).getByRole("button", { name: /undang|invite/i }).click();
  const field = owner.getByRole("textbox", { name: inviteLabel });
  await expect(field).toBeVisible();
  const target = new URL(await field.inputValue(), owner.url());
  expect(target.origin).toBe(new URL(owner.url()).origin);
  expect(target.pathname).toBe("/accept-invite");
  expect(new URLSearchParams(target.hash.slice(1)).has("token")).toBe(true);
  return target.href;
}

async function accept(page: Page, link: string, email: string) {
  await page.goto(link);
  await page.locator("#email").fill(email);
  await page.locator("#password").fill(password);
  const accepted = page.waitForResponse(response => response.url().endsWith("/auth/accept-invite") && response.request().method() === "POST");
  await page.locator("button[type=submit]").click();
  expect((await accepted).status()).toBe(200);
  await expect(page).toHaveURL(/\/dashboard(?:\/invoices)?$/);
  await page.goto("/dashboard/invoices");
}

test("a new staff member accepts an invitation, sees the issuer's archive and loses access after removal", async ({ page: owner, browser, baseURL }) => {
  const shop = await makeShop(owner.request, "Usaha Arsip", "Pelanggan Arsip Staf");
  const email = randomUUID() + "@example.test";
  const link = await invite(owner, email);
  const staff = await browser.newContext({ baseURL });
  try {
    const page = await staff.newPage();
    await accept(page, link, email);
    await expect(page.getByRole("row").filter({ hasText: shop.invoice.invoiceNumber })).toContainText("Pelanggan Arsip Staf");
    const detailRequest = page.waitForRequest(request =>
      new URL(request.url()).pathname === "/api/v1/invoices/" + shop.invoice.id && !!request.headers().authorization);
    await page.goto("/dashboard/invoices/" + shop.invoice.id);
    const staffHeaders = { Authorization: (await detailRequest).headers().authorization };
    await expect(page.getByRole("heading", { name: shop.invoice.invoiceNumber })).toBeVisible();
    const line = page.getByRole("row").filter({ hasText: "Pelanggan Arsip Staf" });
    await expect(line.getByRole("cell").last()).toHaveText(/450[.,]000/);
    await expect(page.getByRole("button", { name: /terbitkan faktur|issue invoice/i })).toHaveCount(0);
    const published = await owner.request.patch("/api/v1/invoices/" + shop.invoice.id + "/status", {
      headers: shop.headers, data: { status: "sent" },
    });
    expect(published.ok()).toBe(true);
    await page.reload();
    await expect(page.getByRole("heading", { name: shop.invoice.invoiceNumber })).toBeVisible();
    await expect(page.getByRole("button", { name: /salin tautan pelanggan|copy customer link/i })).toHaveCount(0);
    await expect(page.getByRole("link", { name: /buka faktur pelanggan|open customer invoice/i })).toHaveCount(0);
    await expect(page.getByRole("region", { name: /margin saat faktur terbit|margin at issue/i })).toHaveCount(0);
    expect((await page.request.get("/api/v1/invoices/" + shop.invoice.id + "/margin", { headers: staffHeaders })).status()).toBe(403);
    const list = await owner.request.get("/api/v1/team", { headers: shop.headers });
    expect(list.ok()).toBe(true);
    const member = (await list.json()).data.find((item: { user: { email: string } }) => item.user.email === email);
    expect(member.role).toBe("staff");
    const removal = await owner.request.delete("/api/v1/team/" + member.id, { headers: shop.headers });
    expect(removal.ok()).toBe(true);
    await page.reload();
    await expect(page).toHaveURL(/\/login(?:\?|$)/);
    await expect(page.getByText(shop.invoice.invoiceNumber, { exact: true })).toHaveCount(0);
  } finally {
    await staff.close();
  }
});

test("a merchant invited as staff can switch between the two businesses without mixing their archives", async ({ page: owner, browser, baseURL }) => {
  const host = await makeShop(owner.request, "Usaha Pengundang", "Pelanggan Usaha Pengundang");
  const second = await browser.newContext({ baseURL });
  try {
    const page = await second.newPage();
    const other = await makeShop(second.request, "Usaha Sendiri", "Pelanggan Usaha Sendiri");
    const profile = await second.request.get("/api/v1/auth/me", { headers: other.headers });
    expect(profile.ok()).toBe(true);
    const email = (await profile.json()).data.user.email;
    await accept(page, await invite(owner, email), email);
    await expect(page.getByText("Pelanggan Usaha Pengundang", { exact: true })).toBeVisible();
    await expect(page.getByText("Pelanggan Usaha Sendiri", { exact: true })).toHaveCount(0);
    await page.getByRole("combobox", { name: workspaceLabel }).selectOption(other.shopId);
    await expect(page.getByRole("combobox", { name: workspaceLabel })).toHaveValue(other.shopId);
    await page.goto("/dashboard/invoices");
    await expect(page.getByText("Pelanggan Usaha Sendiri", { exact: true })).toBeVisible();
    await expect(page.getByText("Pelanggan Usaha Pengundang", { exact: true })).toHaveCount(0);
    await page.getByRole("combobox", { name: workspaceLabel }).selectOption(host.shopId);
    await expect(page.getByRole("combobox", { name: workspaceLabel })).toHaveValue(host.shopId);
    await page.goto("/dashboard/invoices");
    await expect(page.getByText("Pelanggan Usaha Pengundang", { exact: true })).toBeVisible();
  } finally {
    await second.close();
  }
});
