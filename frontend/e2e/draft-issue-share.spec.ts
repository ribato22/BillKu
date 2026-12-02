import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

async function createShop(page: Page) {
  const account = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "BillKu-draft-browser-test", businessName: "Studio Arunika",
  } });
  expect(account.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await account.json()).data.accessToken };
  const customer = await page.request.post("/api/v1/customers", { headers, data: { name: "Atelier Nusa" } });
  expect(customer.ok()).toBe(true);
  return { headers, customerId: (await customer.json()).data.id };
}

async function fillDraft(page: Page) {
  const { headers } = await createShop(page);
  const product = await page.request.post("/api/v1/products", { headers, data: { name: "Desain kemasan", price: 125000 } });
  expect(product.ok()).toBe(true);
  await page.goto("/dashboard/invoices/new");
  await page.locator("#customer").click();
  await page.getByRole("dialog").getByRole("button", { name: "Atelier Nusa" }).click();
  await page.getByRole("button", { name: /^tambah item$/i }).click();
  await page.getByRole("row").last().getByRole("button", { name: /pilih produk/i }).click();
  await page.getByRole("dialog").getByRole("button", { name: /desain kemasan/i }).click();
  await page.getByRole("row").last().getByRole("spinbutton").fill("2");
  return headers;
}

test("a seller saves a draft, retries issuance, and shares its verified balance from the same mobile detail", async ({ page, context, browser, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(baseURL!).origin });
  await fillDraft(page);
  const visited: string[] = [];
  page.on("framenavigated", frame => {
    if (frame === page.mainFrame()) visited.push(new URL(frame.url()).pathname);
  });
  const createdResponse = page.waitForResponse(response => response.url().endsWith("/api/v1/invoices") && response.request().method() === "POST");
  await page.getByRole("button", { name: "Simpan draf", exact: true }).tap();
  const created = await createdResponse;
  expect(created.status()).toBe(201);
  const { data: draft } = await created.json();
  expect(draft).toMatchObject({ status: "draft", total: 250000, publicId: expect.any(String), id: expect.any(String) });
  expect(draft.publicId).not.toBe(draft.id);
  const detailPath = "/dashboard/invoices/" + draft.id;
  const publicPath = "/i/" + draft.publicId;
  const publicApi = "/api/v1/invoices/public/" + draft.publicId;
  await expect(page).toHaveURL(url => url.pathname === detailPath);
  await expect(page.getByRole("heading", { name: draft.invoiceNumber })).toBeVisible();
  const issue = page.getByRole("button", { name: "Terbitkan faktur", exact: true });
  const copy = page.getByRole("button", { name: "Salin tautan pelanggan", exact: true });
  await expect(issue).toBeInViewport({ ratio: 1 });
  await expect(copy).toHaveCount(0);
  expect((await page.request.get(publicApi)).status()).toBe(404);

  const statusPath = "/api/v1/invoices/" + draft.id + "/status";
  await page.route("**" + statusPath, route => route.fulfill({ status: 503, json: { message: "Service unavailable" } }), { times: 1 });
  const failed = page.waitForResponse(response => new URL(response.url()).pathname === statusPath && response.request().method() === "PATCH");
  await issue.tap();
  expect((await failed).status()).toBe(503);
  await expect(issue).toBeEnabled();
  await expect(copy).toHaveCount(0);
  expect((await page.request.get(publicApi)).status()).toBe(404);
  const issued = page.waitForResponse(response => new URL(response.url()).pathname === statusPath && response.request().method() === "PATCH");
  await issue.tap();
  expect((await issued).ok()).toBe(true);
  await expect(copy).toBeInViewport({ ratio: 1 });
  await expect(issue).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Buka faktur pelanggan" })).toHaveAttribute("href", publicPath);
  await copy.tap();
  await expect(copy).toHaveText("Tautan tersalin");
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied).toBe(new URL(publicPath, baseURL).href);
  await expect(page).toHaveURL(url => url.pathname === detailPath);
  expect(visited).not.toContain("/dashboard/invoices");

  const guest = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 } });
  try {
    const customer = await guest.newPage();
    await customer.goto(copied);
    await expect(customer.getByRole("heading", { name: draft.invoiceNumber })).toBeVisible();
    await expect(customer.getByText("Atelier Nusa")).toBeVisible();
    await expect(customer.getByRole("cell", { name: /desain kemasan/i })).toBeVisible();
    const summary = customer.getByRole("region", { name: /ringkasan tagihan|invoice summary/i });
    await expect(summary.locator("dt").filter({ hasText: /sisa tagihan|amount due/i }).locator("+ dd")).toHaveText(/Rp\s?250[.,]000/);
    const publicData = await customer.request.get(publicApi);
    expect((await publicData.json()).data).toMatchObject({ total: 250000, totalPaid: 0, remaining: 250000 });
    expect((await customer.request.get("/api/v1/invoices/" + draft.id)).status()).toBe(401);
  } finally {
    await guest.close();
  }
});

test("a lost save response preserves the form and lets the seller find the single existing draft", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  const headers = await fillDraft(page);
  await page.locator("textarea").fill("Tagihan desain tahap pertama");
  let creates = 0;
  await page.route("**/api/v1/invoices", async route => {
    if (route.request().method() !== "POST") return route.continue();
    creates++;
    const response = await route.fetch();
    expect(response.status()).toBe(201);
    await route.abort("connectionreset");
  });
  await page.getByRole("button", { name: "Simpan draf", exact: true }).tap();
  const warning = page.getByRole("alert").filter({ hasText: /status penyimpanan belum diketahui/i });
  await expect(warning).toBeVisible();
  await expect(page.locator("textarea")).toHaveValue("Tagihan desain tahap pertama");
  await expect(page.locator("#customer")).toHaveText("Atelier Nusa");
  const saved = await page.request.get("/api/v1/invoices", { headers });
  const { data } = await saved.json();
  expect(data).toEqual([expect.objectContaining({ status: "draft", total: 250000, notes: "Tagihan desain tahap pertama" })]);
  const listOpened = context.waitForEvent("page");
  await page.getByRole("link", { name: "Periksa daftar faktur" }).tap();
  const list = await listOpened;
  await expect(list).toHaveURL(url => url.pathname === "/dashboard/invoices");
  await expect(list.getByText(data[0].invoiceNumber, { exact: true }).first()).toBeVisible();
  await expect(page.locator("textarea")).toHaveValue("Tagihan desain tahap pertama");
  expect(creates).toBe(1);
});

test("an English-speaking owner retries loading the saved detail and can copy manually when the clipboard is unavailable", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "en", url: baseURL! }]);
  await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", { value: undefined }));
  const { headers, customerId } = await createShop(page);
  const created = await page.request.post("/api/v1/invoices", { headers, data: {
    customerId, issueDate: "2026-12-02", dueDate: "2026-12-16",
    items: [{ description: "Brand identity", qty: 1, unitPrice: 125000 }],
  } });
  expect(created.ok()).toBe(true);
  const { data: draft } = await created.json();
  const path = "/dashboard/invoices/" + draft.id;
  const detailApi = "**/api/v1/invoices/" + draft.id;
  await page.route(detailApi, route => route.fulfill({ status: 503, json: {} }));
  await page.goto(path);
  const retry = page.getByRole("button", { name: "Try again", exact: true });
  await expect(retry).toBeVisible();
  await page.unroute(detailApi);
  await retry.tap();
  await page.getByRole("button", { name: "Issue invoice", exact: true }).tap();
  await page.getByRole("button", { name: "Copy customer link" }).tap();
  const manual = page.getByRole("textbox", { name: "Copy customer link" });
  const url = new URL("/i/" + draft.publicId, baseURL).href;
  await expect(manual).toHaveValue(url);
  await expect(manual).toBeFocused();
  expect(await manual.evaluate(input => {
    const field = input as HTMLInputElement;
    return field.value.substring(field.selectionStart ?? 0, field.selectionEnd ?? 0);
  })).toBe(url);
  await expect(page).toHaveURL(current => current.pathname === path);
});
