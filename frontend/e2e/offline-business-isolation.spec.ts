import { randomUUID } from "node:crypto";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import type Dexie from "dexie";

declare global {
  interface Window {
    Dexie: typeof Dexie;
  }
}

const password = "BillKu-test-business-isolation";
const productsPath = "/dashboard/products";
const noProducts = /Belum ada produk|No products yet/i;

async function createBusiness(request: APIRequestContext, businessName: string) {
  const email = `offline-${randomUUID()}@example.test`;
  const response = await request.post("/api/v1/auth/register", { data: { email, password, businessName } });
  expect(response.ok()).toBe(true);
  const { data } = await response.json();
  return { email, businessName, headers: { Authorization: `Bearer ${data.accessToken}` } };
}

async function signIn(page: Page, account: { email: string; businessName: string }) {
  await page.goto("/login");
  await page.locator("#email").fill(account.email);
  await page.locator("#password").fill(password);
  await page.locator("button[type=submit]").click();
  await expect(page).toHaveURL(/\/dashboard$/);
  await expect(page.getByRole("button", { name: new RegExp(account.businessName) })).toBeVisible();
}

async function addProduct(page: Page, name: string) {
  await page.getByRole("button", { name: /^(Tambah Produk|Add Product)$/i }).first().click();
  await page.locator("#name").fill(name);
  await page.locator("#price").fill("10000");
  await page.getByRole("dialog").getByRole("button", { name: /^(Tambah|Add)$/i }).click();
  await expect(page.getByRole("row").filter({ hasText: name })).toBeVisible();
}

async function signOut(page: Page, businessName: string) {
  await page.getByRole("button", { name: new RegExp(businessName) }).click();
  await page.getByRole("menuitem", { name: /Keluar|Sign Out/i }).click();
  await expect(page).toHaveURL(/\/login$/);
}

async function serverProducts(request: APIRequestContext, account: Awaited<ReturnType<typeof createBusiness>>) {
  const response = await request.get("/api/v1/products", { headers: account.headers });
  expect(response.ok()).toBe(true);
  const { data } = await response.json();
  return data.map((product: { name: string }) => product.name);
}

test("an offline product is visible and synchronized only for the business that created it", async ({ page, context, request }) => {
  test.setTimeout(120_000);
  const a = await createBusiness(request, "Toko Anggrek");
  const b = await createBusiness(request, "Toko Bambu");
  const productA = "Produk offline Anggrek";
  const productB = "Produk online Bambu";

  await signIn(page, a);
  await page.goto(productsPath);
  await expect(page.getByText(noProducts)).toBeVisible();
  await context.setOffline(true);
  await addProduct(page, productA);
  expect(await serverProducts(request, a)).toEqual([]);

  // Keep the queued product unsent while connectivity is restored for logout.
  const productsAPI = "**/api/v1/products";
  await page.route(productsAPI, route => route.request().method() === "POST"
    ? route.abort("internetdisconnected") : route.continue());
  await context.setOffline(false);
  await signOut(page, a.businessName);
  await page.unroute(productsAPI);

  await signIn(page, b);
  await page.goto(productsPath);
  await expect(page.getByText(noProducts)).toBeVisible();
  await addProduct(page, productB);
  await page.reload();
  await expect(page.getByRole("row").filter({ hasText: productB })).toBeVisible();
  await expect(page.getByText(productA, { exact: true })).toHaveCount(0);
  await expect.poll(() => serverProducts(request, b), { timeout: 40_000 }).toEqual([productB]);

  await signOut(page, b.businessName);
  await signIn(page, a);
  await page.goto(productsPath);
  await expect(page.getByRole("row").filter({ hasText: productA })).toBeVisible();
  await expect(page.getByText(productB, { exact: true })).toHaveCount(0);
  await expect.poll(() => serverProducts(request, a), { timeout: 40_000 }).toEqual([productA]);
});

test("replaying an accepted offline product cannot overwrite, duplicate or resurrect it", async ({ request }) => {
  const a = await createBusiness(request, "Toko A");
  const b = await createBusiness(request, "Toko B");
  const offlineId = randomUUID();
  const payload = { offlineId, name: "Produk dari perangkat", price: 10000 };
  const create = (account: typeof a) => request.post("/api/v1/products", { headers: account.headers, data: payload });
  const responses = await Promise.all([create(a), create(a), create(b)]);
  for (const response of responses) expect(response.ok()).toBe(true);
  const [first, retry, other] = await Promise.all(responses.map(async response => (await response.json()).data));
  expect(first.id).toBe(retry.id);
  expect(other.id).not.toBe(first.id);
  const path = "/api/v1/products/" + encodeURIComponent(first.id);
  expect((await request.patch(path, { headers: a.headers, data: { price: 22000 } })).ok()).toBe(true);
  expect((await (await create(a)).json()).data.price).toBe(22000);
  expect(await serverProducts(request, a)).toEqual([payload.name]);
  expect(await serverProducts(request, b)).toEqual([payload.name]);
  expect((await request.delete(path, { headers: a.headers })).ok()).toBe(true);
  expect((await create(a)).status()).toBe(410);
  expect(await serverProducts(request, a)).toEqual([]);
});

test("a committed offline product stays a single catalog entry after a lost acknowledgement and reload", async ({ page, context, request }) => {
  const account = await createBusiness(request, "Toko Melati");
  const name = "Produk Melati";
  await signIn(page, account);
  await page.goto(productsPath);
  await expect(page.getByText(noProducts)).toBeVisible();
  await context.setOffline(true);
  await addProduct(page, name);

  // Deliver the first POST to the server but lose its response. Hold further retries offline
  // while the catalog fetches the committed server copy and the local queue still contains the draft.
  const api = "**/api/v1/products";
  let accepted = false;
  await page.route(api, async route => {
    if (route.request().method() !== "POST") return route.continue();
    if (!accepted) {
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      accepted = true;
    }
    await route.abort("internetdisconnected");
  });
  await context.setOffline(false);
  await expect.poll(() => accepted).toBe(true);
  await page.reload();
  const rows = page.getByRole("row").filter({ hasText: name });
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText(/Pending|Menunggu/);
  await page.unroute(api);
  await context.setOffline(true);
  const replay = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith("/products") && response.ok());
  await context.setOffline(false);
  await replay;
  await page.reload();
  await expect(rows).toHaveCount(1);
  await expect.poll(() => serverProducts(request, account)).toEqual([name]);
});

test("upgrading a shared browser preserves unowned records without displaying or uploading them", async ({ page, request }) => {
  test.setTimeout(120_000);
  const business = await createBusiness(request, "Toko Cendana");
  const otherBusiness = await createBusiness(request, "Toko Jati");
  const existingProduct = "Produk server Cendana";
  const otherProduct = "Produk server Jati";
  const oldProduct = "Produk instalasi lama";
  const currentProduct = "Produk Cendana";
  const bankAccount = "Rekening data uji lama";
  const oldTemplate = "Template usaha lama";
  for (const [account, name] of [[business, existingProduct], [otherBusiness, otherProduct]] as const) {
    const created = await request.post("/api/v1/products", {
      headers: account.headers, data: { name, price: 8000, unit: "pcs" },
    });
    expect(created.ok()).toBe(true);
  }

  await page.goto("/login");
  await page.addScriptTag({ path: require.resolve("dexie") });
  await page.evaluate(async ({ oldProduct, bankAccount, oldTemplate }) => {
    // This schema and these keys reproduce the last version without business IDs.
    const legacy = new window.Dexie("BillKuDB");
    legacy.version(4).stores({
      customers: "id, name, email, phone, syncStatus, updatedAt",
      products: "id, name, sku, isActive, syncStatus, updatedAt",
      invoices: "id, invoiceNumber, customerId, issueDate, status, dueDate, syncStatus, updatedAt",
      payments: "id, invoiceId, paymentDate, syncStatus",
      syncQueue: "++id, entityType, entityId, operation, createdAt",
      idMappings: "++id, [entityType+localId], [entityType+backendId], createdAt",
    });
    const now = new Date();
    const product = { id: crypto.randomUUID(), name: oldProduct, price: 7500, unit: "pcs",
      isActive: true, syncStatus: "pending", createdAt: now, updatedAt: now };
    await legacy.table("products").add(product);
    await legacy.table("syncQueue").add({ entityType: "product", entityId: product.id,
      operation: "create", data: product, createdAt: now, attempts: 0 });
    legacy.close();
    localStorage.setItem("billku-business-settings", JSON.stringify({ companyName: "Usaha Lama", bankAccount }));
    localStorage.setItem("billku-reminder-templates", JSON.stringify([{
      id: "legacy", name: oldTemplate, type: "whatsapp", body: "Data uji", isDefault: true,
      createdAt: now, updatedAt: now,
    }]));
  }, { oldProduct, bankAccount, oldTemplate });

  await signIn(page, business);
  await page.goto(productsPath);
  await expect(page.getByRole("row").filter({ hasText: existingProduct })).toBeVisible();
  await expect(page.getByText(oldProduct, { exact: true })).toHaveCount(0);
  await expect(page.getByText(otherProduct, { exact: true })).toHaveCount(0);
  await addProduct(page, currentProduct);
  await page.reload();
  await expect.poll(async () => (await serverProducts(request, business)).sort(), { timeout: 40_000 })
    .toEqual([existingProduct, currentProduct].sort());

  await page.goto("/dashboard/reminders");
  await expect(page.getByRole("combobox")).toContainText("Pengingat Jatuh Tempo");
  await page.getByRole("combobox").click();
  await expect(page.getByRole("option", { name: oldTemplate })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: /Pengaturan pratinjau offline|Offline preview settings/i }).click();
  await expect(page.locator("#companyName")).toHaveValue(business.businessName);
  await expect(page.locator("#bankAccount")).toHaveValue("");

  await page.addScriptTag({ path: require.resolve("dexie") });
  const preserved = await page.evaluate(async () => {
    const legacy = new window.Dexie("BillKuDB");
    await legacy.open();
    try {
      return { names: await legacy.table("products").orderBy("name").keys(),
        pending: await legacy.table("syncQueue").count(), settings: localStorage.getItem("billku-business-settings") };
    } finally {
      legacy.close();
    }
  });
  expect(preserved.names).toEqual([oldProduct]);
  expect(preserved.pending).toBe(1);
  expect(preserved.settings).toContain(bankAccount);
  await page.keyboard.press("Escape");
  await signOut(page, business.businessName);
  await signIn(page, otherBusiness);
  await page.goto(productsPath);
  await expect(page.getByRole("row").filter({ hasText: otherProduct })).toBeVisible();
  await expect(page.getByText(existingProduct, { exact: true })).toHaveCount(0);
  await expect(page.getByText(oldProduct, { exact: true })).toHaveCount(0);
  await page.goto("/dashboard/reminders");
  await page.getByRole("button", { name: /Pengaturan pratinjau offline|Offline preview settings/i }).click();
  await expect(page.locator("#companyName")).toHaveValue(otherBusiness.businessName);
  await expect(page.locator("#bankAccount")).toHaveValue("");
});

test("a recurring invoice uses the server product ID after a product created offline synchronizes", async ({ page, context, request }) => {
  const owner = await createBusiness(request, "Toko Kenanga");
  const productName = "Paket bulanan Kenanga";
  const customerName = "Pelanggan bulanan Kenanga";
  const customer = await request.post("/api/v1/customers", { headers: owner.headers, data: { name: customerName } });
  expect(customer.ok()).toBe(true);

  await signIn(page, owner);
  await page.goto(productsPath);
  await expect(page.getByText(noProducts)).toBeVisible();
  await context.setOffline(true);
  await addProduct(page, productName);
  await context.setOffline(false);
  await expect.poll(() => serverProducts(request, owner)).toEqual([productName]);
  const catalogue = await request.get("/api/v1/products", { headers: owner.headers });
  expect(catalogue.ok()).toBe(true);
  const { data: [serverProduct] } = await catalogue.json();

  await page.goto("/dashboard/recurring");
  await page.getByRole("button", { name: /^(Buat Baru|Create New)$/i }).click();
  const customerPicker = page.getByRole("combobox").filter({ has: page.getByRole("option", { name: customerName }) });
  await customerPicker.selectOption({ label: customerName });
  const productOption = page.getByRole("option", { name: new RegExp(productName) });
  await expect(productOption).toHaveAttribute("value", serverProduct.id);
  await page.getByRole("combobox").filter({ has: productOption }).selectOption(serverProduct.id);
  await page.locator('input[type="date"]').fill("2030-01-15");
  await page.getByRole("button", { name: /^(Simpan|Save)$/i }).click();
  await expect(page.getByText(/Recurring invoice berhasil dibuat|Recurring invoice created/i)).toBeVisible();
  await expect(page.getByText(/(?:Jadwal berikutnya|Next schedule): .*2030/i)).toBeVisible();

  const templates = await request.get("/api/v1/recurring-invoices", { headers: owner.headers });
  expect(templates.ok()).toBe(true);
  const { data } = await templates.json();
  expect(data).toHaveLength(1);
  expect(data[0].items).toMatchObject([{ productId: serverProduct.id, description: productName }]);
});

test("a sign-out interrupted by a network failure clears other tabs and survives reopening the dashboard", async ({ page, context, request }) => {
  const account = await createBusiness(request, "Toko Damar");
  await signIn(page, account);
  const otherTab = await context.newPage();
  await otherTab.goto(productsPath);
  await expect(otherTab.getByText(noProducts)).toBeVisible();
  await addProduct(otherTab, "Produk Damar");
  await page.route("**/api/v1/auth/logout", route => route.abort("internetdisconnected"));
  await signOut(page, account.businessName);
  await expect(otherTab).toHaveURL(/\/login(?:\?.*)?$/);
  await expect(otherTab.getByText("Produk Damar", { exact: true })).toHaveCount(0);
  await page.goto(productsPath);
  await expect(page).toHaveURL(/\/login(?:\?.*)?$/);
  await expect(page.getByRole("button", { name: new RegExp(account.businessName) })).toHaveCount(0);
  await signIn(page, account);
});
