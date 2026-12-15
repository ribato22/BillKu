import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
test.beforeEach(async ({ context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
});

async function draftFor(page: Page) {
  const credentials = { email: randomUUID() + "@example.test", password: "BillKu-draft-conflict-test" };
  const registration = await page.request.post("/api/v1/auth/register", { data: { ...credentials, businessName: "Studio Sela" } });
  expect(registration.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await registration.json()).data.accessToken };
  const customer = await page.request.post("/api/v1/customers", { headers, data: { name: "Kedai Sore" } });
  expect(customer.ok()).toBe(true);
  const line = { description: "Desain label", qty: 1, unitPrice: 125000 };
  const result = await page.request.post("/api/v1/invoices", { headers, data: {
    customerId: (await customer.json()).data.id, currencyCode: "IDR", taxEnabled: false,
    notes: "Draf awal", items: [line], issueDate: "2026-12-02", dueDate: "2026-12-29",
  } });
  expect(result.ok()).toBe(true);
  const { id, publicId } = (await result.json()).data;
  const endpoint = "/api/v1/invoices/" + id;
  async function read() {
    const response = await page.request.get(endpoint, { headers });
    expect(response.ok()).toBe(true);
    return (await response.json()).data;
  }
  return { credentials, endpoint, line, publicId, read, detail: "/dashboard/invoices/" + id };
}

test("offline edits to a saved draft survive reload and stay local until the owner saves", async ({ page, context }) => {
  const { detail, read } = await draftFor(page);
  await page.goto(detail + "/edit");
  const notes = page.locator("textarea");
  const qty = page.getByRole("spinbutton", { name: "Qty" });
  const save = page.getByRole("button", { name: "Simpan perubahan", exact: true });
  await expect(save).toBeEnabled();
  await expect(notes).toHaveValue("Draf awal");
  await context.setOffline(true);
  await qty.fill("2.5");
  await notes.fill("Perubahan di perjalanan");
  await context.setOffline(false);
  await page.reload();
  await expect(notes).toHaveValue("Perubahan di perjalanan");
  await expect(qty).toHaveValue("2.5");
  expect(await read()).toMatchObject({ status: "draft", total: 125000, notes: "Draf awal" });
  await save.click();
  await expect(page).toHaveURL(url => url.pathname === detail);
  expect(await read()).toMatchObject({ status: "draft", total: 312500, notes: "Perubahan di perjalanan" });
});

for (const action of ["save", "issue"] as const) {
  test("a stale mobile session cannot " + action + " a draft changed on another device", async ({ page, browser, baseURL }) => {
    const { detail, endpoint, credentials, line, read, publicId } = await draftFor(page);
    const editing = action === "save";
    await page.goto(editing ? detail + "/edit" : detail);
    const button = page.getByRole("button", { name: editing ? "Simpan perubahan" : "Terbitkan faktur", exact: true });
    if (editing) await page.locator("textarea").fill("Catatan dari ponsel");
    await expect(button).toBeEnabled();

    const other = await browser.newContext({ baseURL });
    try {
      const login = await other.request.post("/api/v1/auth/login", { data: credentials });
      expect(login.ok()).toBe(true);
      const headers = { Authorization: "Bearer " + (await login.json()).data.accessToken };
      const changed = await other.request.patch(endpoint, {
        headers, data: { notes: "Revisi dari komputer", items: [{ ...line, qty: 4 }] },
      });
      expect(changed.ok()).toBe(true);
      expect((await changed.json()).data).toMatchObject({ status: "draft", total: 500000 });
    } finally {
      await other.close();
    }

    await button.click();
    await expect(page.getByText(/draf berubah|versi draf|draf sudah berubah/i).first()).toBeVisible();
    expect(await read()).toMatchObject({ status: "draft", notes: "Revisi dari komputer", total: 500000 });
    expect((await page.request.get("/api/v1/invoices/public/" + publicId)).status()).toBe(404);
    if (editing) await expect(page.locator("textarea")).toHaveValue("Catatan dari ponsel");
  });
}
