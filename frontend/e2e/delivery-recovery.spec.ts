import { randomUUID } from "node:crypto";
import { test, expect, type Page, type Route } from "@playwright/test";

test.use({ viewport: { width: 360, height: 740 } });

const api = "/api/v1/delivery-notes";
const path = "/dashboard/delivery-notes";
const check = (page: Page) => page.getByRole("button", { name: "Periksa penyimpanan", exact: true });
const create = (page: Page) => page.getByRole("dialog").getByRole("button", { name: "Buat Surat Jalan" });

async function dropReply(route: Route) {
  const saved = await route.fetch();
  expect(saved.ok()).toBeTruthy();
  await saved.dispose();
  await route.abort("connectionreset");
}

async function prepare(page: Page, baseURL: string) {
  const ctx = page.context();
  await ctx.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL }]);
  const signup = await ctx.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "Shipping-test-password", businessName: "Kirim aman",
  } });
  expect(signup.ok()).toBeTruthy();
  const headers = { Authorization: "Bearer " + (await signup.json()).data.accessToken };
  const post = async (url: string, data: object) => {
    const res = await ctx.request.post("/api/v1/" + url, { headers, data });
    expect(res.ok(), url).toBeTruthy();
    return (await res.json()).data;
  };
  const product = await post("products", { name: "Buku tulis", unit: "pcs", price: 1000, currentStock: 10, trackStock: true });
  const customer = await post("customers", { name: "Warung Mira" });
  const invoice = await post("invoices", { customerId: customer.id, issueDate: "2026-02-01", dueDate: "2026-02-07",
    items: [{ productId: product.id, description: product.name, qty: 10, unitPrice: 1000 }] });
  expect((await ctx.request.patch("/api/v1/invoices/" + invoice.id + "/status", { headers, data: { status: "sent" } })).ok()).toBeTruthy();
  const get = async (url: string) => {
    const res = await ctx.request.get(url, { headers });
    expect(res.ok(), url).toBeTruthy();
    return (await res.json()).data;
  };
  const stock = async () => (await get("/api/v1/products/" + product.id)).currentStock;
  const notes = () => get(api + "?invoiceId=" + invoice.id);
  await page.goto(path);
  await page.getByRole("button", { name: "Buat Surat Jalan" }).first().click();
  const form = page.getByRole("dialog");
  await form.getByRole("combobox").first().click();
  await page.getByRole("option", { name: invoice.invoiceNumber }).click();
  await expect(form.getByPlaceholder("Nama penerima")).toHaveValue("Warung Mira");
  await form.getByRole("spinbutton").fill("2");
  return { stock, notes };
}

test("a lost partial delivery, confirmation and correction survive closed tabs with one stock change per action", async ({ page, context, baseURL }) => {
  const { notes, stock } = await prepare(page, baseURL!);
  const writes: string[] = [];
  await context.route("**" + api + "**", async route => {
    if (route.request().method() === "GET") return route.continue();
    writes.push(new URL(route.request().url()).pathname);
    await dropReply(route);
  });
  async function recover(current: Page) {
    await expect(check(current)).toBeEnabled();
    await current.close();
    const next = await context.newPage();
    await next.goto("/dashboard");
    const review = next.getByRole("region", { name: "Perlu diperiksa", exact: true });
    await review.getByRole("button", { name: "Periksa semua" }).click();
    await expect(review).toContainText("Sudah tersimpan");
    await review.getByRole("link", { name: /Surat jalan/ }).click();
    await check(next).click();
    await expect(check(next)).toHaveCount(0);
    return next;
  }
  await create(page).click();
  const pending = await recover(page);
  expect(await stock()).toBe(10);
  const rows = await notes();
  expect(rows).toHaveLength(1);
  const note = rows[0];
  await pending.getByRole("button", { name: "Konfirmasi penyerahan" }).click();
  await pending.getByRole("dialog").getByRole("button", { name: "Konfirmasi penyerahan" }).click();
  const confirmed = await recover(pending);
  expect(await stock()).toBe(8);
  await confirmed.getByRole("button", { name: "Lihat penyerahan" }).click();
  const dialog = confirmed.getByRole("dialog");
  await dialog.getByRole("button", { name: "Koreksi jumlah" }).click();
  await dialog.getByRole("spinbutton", { name: /yang benar-benar diserahkan/ }).fill("1");
  await dialog.getByRole("textbox", { name: "Alasan koreksi" }).fill("Satu belum dikirim");
  await dialog.getByRole("button", { name: "Simpan koreksi" }).click();
  const corrected = await recover(confirmed);
  expect(await stock()).toBe(9);
  expect(await notes()).toMatchObject([{ id: note.id, items: [{ corrections: [{ stockRestored: 1 }] }] }]);
  await corrected.getByRole("button", { name: "Lihat penyerahan" }).click();
  await expect(corrected.getByText("Jumlah setelah koreksi: 1 pcs")).toBeVisible();
  const resource = api + "/" + note.id;
  expect(writes).toEqual([api, resource + "/confirm", resource + "/items/" + note.items[0].id + "/corrections"]);
});

test("a delivery that never reached the server needs explicit retry with identical fields and key", async ({ page, baseURL }) => {
  const { notes, stock } = await prepare(page, baseURL!);
  const attempts: { requestId: string }[] = [];
  page.on("request", req => { if (req.method() === "POST" && req.url().endsWith(api)) attempts.push(req.postDataJSON()); });
  await page.route("**" + api, r => r.abort("connectionreset"), { times: 1 });
  await create(page).click();
  await expect(check(page)).toBeEnabled();
  await page.reload();
  await check(page).click();
  const send = page.getByRole("button", { name: "Kirim ulang", exact: true });
  await expect(send).toBeEnabled();
  expect(await notes()).toHaveLength(0);
  expect(attempts).toHaveLength(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  await send.click();
  await expect(page.getByRole("button", { name: "Konfirmasi penyerahan" })).toBeEnabled();
  expect(attempts[0].requestId).toBeTruthy();
  expect(attempts[1]).toEqual(attempts[0]);
  expect(await notes()).toHaveLength(1);
  expect(await stock()).toBe(10);
});

test("discarding a missing delivery in a second tab stops a stale retry", async ({ page, context, baseURL }) => {
  const { notes } = await prepare(page, baseURL!);
  await page.route("**" + api, r => r.abort("connectionreset"), { times: 1 });
  await create(page).click();
  await check(page).click();
  const send = page.getByRole("button", { name: "Kirim ulang", exact: true });
  await expect(send).toBeEnabled();
  const second = await context.newPage();
  await second.goto(path);
  await check(second).click();
  second.once("dialog", d => d.accept());
  await second.getByRole("button", { name: "Buang draf" }).click();
  await expect(second.getByRole("button", { name: "Buat Surat Jalan" }).first()).toBeEnabled();
  if (await send.isVisible()) await send.click();
  await expect(send).toHaveCount(0);
  expect(await notes()).toHaveLength(0);
});
