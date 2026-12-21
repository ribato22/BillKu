import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

test("an owner sees the issued margin after a catalog price change and an installment, while the customer and printout omit it", async ({ page, browser, baseURL }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  const registered = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "Margin-BillKu-test", businessName: "Kedai Margin",
  } });
  expect(registered.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await registered.json()).data.accessToken };
  const customer = await page.request.post("/api/v1/customers", { headers, data: { name: "Pembeli teh" } });
  const product = await page.request.post("/api/v1/products", { headers, data: {
    name: "Teh", price: 110000, unitCost: 60000, trackStock: true, currentStock: 8,
  } });
  expect(customer.ok() && product.ok()).toBe(true);
  const productId = (await product.json()).data.id;
  const productUrl = "/api/v1/products/" + productId;
  const created = await page.request.post("/api/v1/invoices", { headers, data: {
    customerId: (await customer.json()).data.id, issueDate: "2026-12-04", dueDate: "2026-12-18",
    taxEnabled: true, taxRateBps: 1000, discountType: "amount", discountValue: 10000,
    items: [{ productId, description: "Teh", unitPrice: 110000, qty: 1 }],
  } });
  expect(created.ok()).toBe(true);
  const { id, publicId } = (await created.json()).data;
  const api = "/api/v1/invoices/" + id;
  const margin = page.getByRole("region", { name: /margin saat faktur terbit|margin at issue/i });
  await page.goto("/dashboard/invoices/" + id);
  const issue = page.getByRole("button", { name: /terbitkan faktur|issue invoice/i });
  await expect(issue).toBeVisible();
  await expect(margin).toHaveCount(0);
  // The cost in force on issue may differ from the cost when the draft was saved.
  async function changeCost(unitCost: number) {
    const current = (await (await page.request.get(productUrl, { headers })).json()).data;
    const changed = await page.request.patch(productUrl, { headers, data: {
      unitCost, expectedCostVersion: current.costVersion, costRequestId: randomUUID(),
    } });
    expect(changed.ok()).toBe(true);
  }
  await changeCost(70000);
  await issue.click();
  await expect(margin).toContainText(/30[.,]000/);
  await expect(margin).toContainText("30%");
  await changeCost(90000);
  expect((await page.request.post(api + "/payments", { headers, data: {
    date: "2026-12-05", amount: 40000, method: "cash",
  } })).ok()).toBe(true);
  const marginUrl = api + "/margin";
  const route = "**" + marginUrl;
  await page.route(route, request => request.fulfill({ status: 503, json: {} }));
  await page.reload();
  await expect(margin.getByRole("alert")).toBeVisible();
  await page.unroute(route);
  await margin.getByRole("button", { name: /coba lagi|try again/i }).click();
  await expect(margin).toContainText(/100[.,]000/);
  await expect(margin).toContainText(/70[.,]000/);
  await expect(margin).toContainText(/30[.,]000/);
  expect((await (await page.request.get(marginUrl, { headers })).json()).data)
    .toMatchObject({ status: "complete", totalCost: 70000, netSales: 100000, grossProfit: 30000, marginPercent: 30 });
  await page.emulateMedia({ media: "print" });
  await expect(margin).toBeHidden();
  const guest = await browser.newPage({ baseURL });
  try {
    await guest.goto("/i/" + publicId);
    await expect(guest.getByText("Teh", { exact: true }).first()).toBeVisible();
    await expect(guest.getByText(/margin saat faktur terbit|margin at issue/i)).toHaveCount(0);
    const document = await guest.request.get("/api/v1/invoices/public/" + publicId);
    expect(document.ok()).toBe(true);
    expect(JSON.stringify((await document.json()).data)).not.toMatch(/unitCost|grossProfit|totalCost|marginPercent/);
    expect((await guest.request.get(marginUrl)).status()).toBe(401);
  } finally { await guest.close(); }
});
