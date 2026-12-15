import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
test.beforeEach(async ({ context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
});

const form = "/dashboard/invoices/new";
const endpoint = "/api/v1/invoices";

async function register(page: Page, businessName: string) {
  const credentials = { email: randomUUID() + "@example.test", password: "BillKu-autosave-test" };
  const result = await page.request.post("/api/v1/auth/register", { data: { ...credentials, businessName } });
  expect(result.ok()).toBe(true);
  const { data } = await result.json();
  return { credentials, businessName, headers: { Authorization: "Bearer " + data.accessToken } };
}

test("an incomplete invoice survives offline edits and reloads only for its business", async ({ page, context }) => {
  const first = await register(page, "Studio Pagi");
  let creates = 0;
  page.on("request", request => {
    if (request.method() === "POST" && request.url().endsWith(endpoint)) creates++;
  });
  await page.goto(form);
  await page.getByRole("button", { name: "Tambah Item" }).click();
  await context.setOffline(true);
  await page.locator("#issueDate").fill("2026-12-06");
  await page.locator("#dueDate").fill("2026-12-23");
  await page.getByRole("spinbutton").fill("2.5");
  const notes = page.locator("textarea");
  await notes.fill("Termin khusus Studio Pagi");
  await context.setOffline(false);

  async function reloadAs(businessName: string) {
    await page.reload();
    await expect(page.locator("header")).toContainText(businessName);
    await expect(page.getByRole("button", { name: "Tambah Item" })).toBeEnabled();
  }
  await reloadAs(first.businessName);
  await expect(notes).toHaveValue("Termin khusus Studio Pagi");
  await expect(page.locator("#issueDate")).toHaveValue("2026-12-06");
  await expect(page.locator("#dueDate")).toHaveValue("2026-12-23");
  await expect(page.getByRole("spinbutton")).toHaveValue("2.5");

  // Change the authenticated cookie while keeping the same tab and browser storage.
  const second = await register(page, "Studio Sore");
  await reloadAs(second.businessName);
  await expect(notes).toHaveValue("");
  await expect(page.getByRole("spinbutton")).toHaveCount(0);
  await notes.fill("Tagihan Studio Sore");
  expect((await page.request.post("/api/v1/auth/login", { data: first.credentials })).ok()).toBe(true);
  await reloadAs(first.businessName);
  await expect(notes).toHaveValue("Termin khusus Studio Pagi");
  await expect(page.getByRole("spinbutton")).toHaveValue("2.5");
  expect(creates).toBe(0);
});

test("a stale tab cannot overwrite a newer local form or restore it after discard", async ({ page, context }) => {
  await register(page, "Studio Pagi");
  await page.goto(form);
  await page.locator("textarea").fill("Versi pertama");
  const sibling = await context.newPage();
  await sibling.goto(form);
  await expect(sibling.locator("textarea")).toHaveValue("Versi pertama");
  await page.locator("textarea").fill("Versi terbaru");
  await sibling.locator("textarea").fill("Tab lama");
  await expect(sibling.getByText(/Isian berubah di tab lain/)).toBeVisible();
  await sibling.reload();
  await expect(sibling.locator("textarea")).toHaveValue("Versi terbaru");
  sibling.once("dialog", dialog => dialog.accept());
  await sibling.getByRole("button", { name: "Buang isian" }).click();
  await expect(sibling.locator("textarea")).toHaveValue("");
  await page.locator("textarea").fill("Sudah dibuang");
  await expect(page.getByText(/Isian berubah di tab lain/)).toBeVisible();
  await page.reload();
  await expect(page.locator("textarea")).toHaveValue("");
});

test("a restored priced line keeps its original units and blocks the catalog after a currency change", async ({ page }) => {
  const { headers } = await register(page, "Studio Pagi");
  const product = await page.request.post("/api/v1/products", { headers, data: { name: "Desain label", price: 125000 } });
  expect(product.ok()).toBe(true);
  await page.goto(form);
  await page.getByRole("button", { name: "Tambah Item" }).click();
  await page.getByRole("button", { name: /pilih produk/i }).click();
  await page.getByRole("dialog").getByRole("button", { name: /desain label/i }).click();
  const picker = page.getByRole("button", { name: "Desain label", exact: true });
  const row = page.getByRole("row").filter({ has: picker });
  await row.getByRole("spinbutton").fill("2");
  await expect(row).toContainText(/Rp\s?250\.000/);
  const change = await page.request.patch("/api/v1/business", { headers, data: { defaultCurrencyCode: "USD" } });
  expect(change.ok()).toBe(true);
  const profile = await page.request.get("/api/v1/business", { headers });
  expect(profile.ok()).toBe(true);
  expect((await profile.json()).data.defaultCurrency.code).toBe("USD");
  await page.reload();
  await expect(page.getByRole("alert").filter({ hasText: "Harga lama tetap dalam IDR" })).toBeVisible();
  await expect(picker).toBeDisabled();
  await expect(row).toContainText(/Rp\s?125\.000/);
  await expect(row).toContainText(/Rp\s?250\.000/);
});

test("retry after a lost response opens the original draft once and clears its local recovery", async ({ page }) => {
  const { headers } = await register(page, "Studio Pagi");
  const customer = await page.request.post("/api/v1/customers", { headers, data: { name: "Kedai Sore" } });
  const product = await page.request.post("/api/v1/products", { headers, data: { name: "Desain label", price: 125000 } });
  expect(customer.ok() && product.ok()).toBe(true);
  const requests: { clientRequestId: string }[] = [];
  let committedId = "";
  await page.route("**" + endpoint, async route => {
    if (route.request().method() !== "POST") return route.continue();
    requests.push(route.request().postDataJSON());
    if (requests.length !== 1) return route.continue();
    const response = await route.fetch();
    expect(response.status()).toBe(201);
    committedId = (await response.json()).data.id;
    await route.abort("connectionreset");
  });

  await page.goto(form);
  await page.locator("#customer").click();
  await page.getByRole("dialog").getByRole("button", { name: "Kedai Sore" }).click();
  await page.getByRole("button", { name: "Tambah Item" }).click();
  await page.getByRole("button", { name: /pilih produk/i }).click();
  await page.getByRole("dialog").getByRole("button", { name: /desain label/i }).click();
  await page.getByRole("spinbutton").fill("2");
  await page.locator("#invoice-tax-rate").fill("10");
  await page.locator("textarea").fill("Cetak tahap pertama");
  const save = page.getByRole("button", { name: "Simpan draf", exact: true });
  await save.tap();
  await expect(page.getByRole("alert").filter({ hasText: /status penyimpanan belum diketahui/i })).toBeVisible();
  expect(committedId).toBeTruthy();
  await page.reload();
  await expect(page.locator("#customer")).toHaveText("Kedai Sore");
  await expect(page.getByRole("button", { name: "Desain label" })).toBeVisible();
  await expect(page.getByRole("spinbutton")).toHaveValue("2");
  await expect(page.locator("#invoice-tax-rate")).toHaveValue("10");
  await expect(page.locator("textarea")).toHaveValue("Cetak tahap pertama");
  await expect(save).toBeEnabled();
  expect(requests).toHaveLength(1);
  expect(requests[0].clientRequestId).toMatch(/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i);
  await save.tap();
  await expect(page).toHaveURL(url => url.pathname === "/dashboard/invoices/" + committedId);
  expect(requests).toHaveLength(2);
  expect(requests[1]).toEqual(requests[0]);

  await page.goto(form);
  await expect(page.getByRole("button", { name: "Tambah Item" })).toBeEnabled();
  await expect(page.locator("#customer")).toHaveText("Pilih pelanggan");
  await expect(page.locator("textarea")).toHaveValue("");
  await expect(page.getByRole("spinbutton")).toHaveCount(0);
  const list = await page.request.get(endpoint, { headers });
  expect((await list.json()).data).toEqual([expect.objectContaining({
    id: committedId, status: "draft", total: 275000, notes: "Cetak tahap pertama",
  })]);
});
