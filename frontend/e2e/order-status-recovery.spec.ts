import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

async function openDraft(page: Page, baseURL: string) {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL }]);
  const account = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "BillKu-check-purchase", businessName: "Uji pesanan",
  } });
  const headers = { Authorization: "Bearer " + (await account.json()).data.accessToken };
  const created = await page.request.post("/api/v1/purchase-orders", { headers, data: {
    requestId: randomUUID(), orderDate: "2026-01-01", paymentTerms: "credit", vendorName: "Pemasok Kertas",
    items: [{ description: "Kertas", qty: 2, unitPrice: 10000 }],
  } });
  expect(created.ok()).toBe(true);
  const order = (await created.json()).data;
  const url = "/api/v1/purchase-orders/" + order.id;
  await page.goto("/dashboard/purchase-orders");
  await page.getByRole("button", { name: /Pemasok Kertas/ }).click();
  await expect(page.getByRole("button", { name: "Tandai dipesan" })).toBeVisible();
  return { url, headers };
}

test("a lost purchase status response can be checked from payables without resending the change", async ({ page, context, baseURL }) => {
  const { url } = await openDraft(page, baseURL!);
  const sent = page.getByRole("button", { name: "Tandai dipesan" });
  await page.route("**" + url, async route => {
    const res = await route.fetch();
    expect(res.ok()).toBe(true);
    await res.dispose();
    await route.abort("connectionreset");
  }, { times: 1 });
  await sent.click();
  await expect(page.getByRole("dialog").getByRole("button", { name: "Periksa penyimpanan" })).toBeEnabled();
  await page.close();
  const next = await context.newPage();
  const methods: string[] = [];
  next.on("request", req => { if (req.url().endsWith(url)) methods.push(req.method()); });
  await next.goto("/dashboard/payables");
  const dialog = next.getByRole("dialog");
  const check = dialog.getByRole("button", { name: "Periksa penyimpanan" });
  await expect(check).toBeVisible();
  await expect(dialog).toContainText("Tandai dipesan");
  await check.click();
  await expect(dialog.getByRole("button", { name: "Terima barang" })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Tandai dipesan" })).toHaveCount(0);
  expect(methods.length).toBeGreaterThan(0);
  expect(methods.every(method => method === "GET")).toBe(true);
});

test("a purchase cancellation is labelled and cannot be resent after another tab discards it", async ({ page, context, baseURL }) => {
  const { url, headers } = await openDraft(page, baseURL!);
  const patches: string[] = [];
  context.on("request", req => {
    if (req.url().endsWith(url) && req.method() === "PATCH") patches.push(req.postDataJSON().status);
  });
  const draft = page.getByRole("dialog");
  const cancel = draft.getByRole("button", { name: "Batalkan pesanan" });
  await cancel.click();
  await page.route("**" + url, route => route.abort("connectionreset"), { times: 1 });
  await cancel.click();
  await draft.getByRole("button", { name: "Periksa penyimpanan" }).click();
  const retry = draft.getByRole("button", { name: "Kirim ulang" });
  await expect(retry).toBeEnabled();

  const second = await context.newPage();
  await second.goto("/dashboard/payables");
  const pending = second.getByRole("dialog");
  await expect(pending).toContainText("Batalkan pesanan");
  await pending.getByRole("button", { name: "Periksa penyimpanan" }).click();
  await expect(pending).toContainText("Batalkan pesanan");
  second.once("dialog", prompt => prompt.accept());
  await pending.getByRole("button", { name: "Buang draf" }).click();
  await expect(pending.getByRole("button", { name: "Tandai dipesan" })).toBeVisible();

  await retry.click();
  await expect(draft).toBeHidden();
  await expect(page.getByRole("button", { name: /Pemasok Kertas/ })).toBeEnabled();
  expect(patches).toEqual(["cancelled"]);
  const response = await page.request.get(url, { headers });
  expect((await response.json()).data.status).toBe("draft");
});
