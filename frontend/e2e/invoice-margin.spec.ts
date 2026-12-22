import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

async function registerOwner(page: Page) {
  const registered = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "Margin-BillKu-test", businessName: "Kedai Margin",
  } });
  expect(registered.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await registered.json()).data.accessToken };
  async function api(path: string, data?: object, method = data ? "POST" : "GET") {
    const result = await page.request.fetch("/api/v1/" + path, { headers, data, method });
    expect(result.ok(), path + " " + result.status()).toBe(true);
    return (await result.json()).data;
  }
  return { api, headers };
}

test("only the owner sees the cost change for goods handed over after a purchase", async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  const { api } = await registerOwner(page);
  const customer = await api("customers", { name: "Pelanggan teh" });
  const product = await api("products", {
    name: "Teh", price: 100000, unitCost: 50000, unit: "pak", trackStock: true, currentStock: 4,
  });
  const today = new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
  const invoice = await api("invoices", {
    customerId: customer.id, issueDate: today, dueDate: today, taxEnabled: false,
    items: [{ productId: product.id, description: product.name, qty: 3, unitPrice: product.price }],
  });
  const path = "invoices/" + invoice.id;
  await api(path + "/status", { status: "sent" }, "PATCH");
  const order = await api("purchase-orders", {
    requestId: randomUUID(), vendorName: "Pemasok Teh", orderDate: today, currencyCode: "IDR",
    items: [{ productId: product.id, expectedStockProductId: product.id, description: product.name, qty: 4, unitPrice: 90000 }],
  });
  await api("purchase-orders/" + order.id + "/receive", {
    requestId: randomUUID(), items: [{ itemId: order.items[0].id, qty: 4, expectedReceivedQty: 0, expectedStockProductId: product.id }],
  });
  const note = await api("delivery-notes", {
    invoiceId: invoice.id, recipient: customer.name, deliveryDate: today,
    items: [{ invoiceItemId: (await api(path)).items[0].id, description: product.name, qty: 2, unit: product.unit }],
  });
  expect(await api(path + "/margin")).toMatchObject({ totalCost: 150000, grossProfit: 150000 });
  await api("delivery-notes/" + note.id + "/confirm", {});
  await page.goto("/dashboard/" + path);
  const margin = page.getByRole("region", { name: "Margin setelah penyerahan" });
  // Two packs now cost 70,000 each. The third still uses the original 50,000.
  await expect(margin).toContainText(/Harga pokok\s*Rp\s*190\.000/);
  await expect(margin).toContainText(/Laba kotor\s*Rp\s*110\.000/);
  await expect(margin).toContainText(/Saat faktur terbit\s*Rp\s*100\.000/);
  await expect(margin).toContainText(/Saat penyerahan\s*Rp\s*140\.000/);
  await expect(margin).toContainText(/Selisih HPP\s*\+Rp\s*40\.000/);
  expect(await margin.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.emulateMedia({ media: "print" });
  await expect(margin).toBeHidden();
  const publicInvoice = await page.request.get("/api/v1/invoices/public/" + invoice.publicId);
  expect(publicInvoice.ok()).toBe(true);
  expect(JSON.stringify((await publicInvoice.json()).data)).not.toMatch(/deliveryCost|totalCost|grossProfit|unitCost/);
});

test("the owner can distinguish verified savings from a delivery with no recorded stock value", async ({ page, baseURL }) => {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: "en", url: baseURL! }]);
  const { api } = await registerOwner(page);
  const customer = await api("customers", { name: "Tea House" });
  const invoice = await api("invoices", {
    customerId: customer.id, issueDate: "2026-12-04", dueDate: "2026-12-18", taxEnabled: false,
    items: [{ description: "Tea", qty: 2, unitPrice: 100000 }],
  });
  const path = "invoices/" + invoice.id;
  await api(path + "/status", { status: "sent" }, "PATCH");
  // Legacy records with incomplete stock evidence cannot be created through the current API.
  await page.route("**/api/v1/" + path + "/margin", route => route.fulfill({ json: { data: {
    status: "complete", currencyCode: "IDR", currencyMinorUnit: 0, netSales: 200000,
    totalCost: 110000, grossProfit: 90000, marginPercent: 45, missingCostCount: 0,
    deliveryCost: { issued: 60000, actual: 50000, difference: -10000, unverifiedCount: 1 },
  } } }));
  await page.goto("/dashboard/" + path);
  const margin = page.getByRole("region", { name: "Margin after delivery" });
  await expect(margin).toContainText(/Cost difference\s*-Rp\s*10\.000/);
  await expect(margin).toContainText("1 delivery line");
  await expect(margin).toContainText("cost at issue");
});

test("manual credit updates invoice margin, keeps issued cost and agrees with profit on final payment", async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  const { api: save, headers } = await registerOwner(page);
  const customer = await save("customers", { name: "Pelanggan teh" });
  const product = await save("products", { name: "Teh", price: 100000, unitCost: 60000, trackStock: true, currentStock: 8 });
  const today = new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
  const invoice = await save("invoices", {
    customerId: customer.id, issueDate: today, dueDate: today, taxEnabled: false,
    items: [{ productId: product.id, description: "Teh", qty: 1, unitPrice: 100000 }],
  });
  const path = "invoices/" + invoice.id;
  await save(path + "/status", { status: "sent" }, "PATCH");
  await page.goto("/dashboard/" + path);
  const issued = page.getByRole("region", { name: "Margin saat faktur terbit" });
  const adjusted = page.getByRole("region", { name: "Margin setelah nota kredit" });
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const apply = async (amount: string) => {
    await button("Buat nota kredit").click();
    await page.getByLabel("Jumlah kredit").fill(amount);
    await page.getByLabel("Alasan kredit").fill("Potongan harga");
    await button("Simpan draf").click();
    await expect(button("Terapkan kredit")).toBeEnabled();
    await expect(issued).toContainText("40%");
    await button("Terapkan kredit").click();
  };
  await apply("100000");
  await expect(adjusted).toContainText(/Laba kotor.*-Rp\s*60\.000/);
  await expect(adjusted).not.toContainText("%");
  page.once("dialog", dialog => dialog.accept());
  await button("Batalkan kredit").click();
  await expect(issued).toContainText("40%");
  await expect(adjusted).toHaveCount(0);
  await apply("20000");
  await expect(adjusted).toContainText(/Nota kredit manual.*20\.000/);
  await expect(adjusted).toContainText(/Penjualan bersih.*80\.000/);
  await expect(adjusted).toContainText(/Harga pokok.*60\.000/);
  await expect(adjusted).toContainText(/Laba kotor.*20\.000.*25%/);
  expect(await adjusted.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await save(path + "/payments", { amount: 80000, date: today, method: "cash" });
  const single = await page.request.get("/api/v1/" + path + "/csv", { headers });
  const all = await page.request.get("/api/v1/reports/export/invoices", { headers });
  expect(single.ok() && all.ok()).toBe(true);
  const csv = await single.text();
  expect(csv).toContain(",,,Nota kredit,20000\n");
  expect(csv).toContain(",,,Pembayaran setelah pengembalian dana,80000\n");
  expect(csv).toContain(",,,Sisa tagihan,0\n");
  const [columns, row] = (await all.text()).trim().split("\n");
  expect(columns.endsWith("Applied Credit,Remaining,Refunded,Net Paid,Book Remaining,Collectible,Pending Posting")).toBe(true);
  expect(row.split(",").slice(-7)).toEqual(['"20000"', '"0"', '"0"', '"80000"', '"0"', '"0"', '"no"']);
  await page.goto("/dashboard/reports/profit-loss");
  const amount = (label: string) => page.locator("dl > div").filter({ has: page.getByText(label, { exact: true }) }).locator("dd");
  await expect(amount("Pendapatan")).toHaveText(/Rp\s*80\.000/);
  await expect(amount("Harga pokok penjualan (HPP)")).toHaveText(/Rp\s*60\.000/);
  await expect(page.getByRole("region", { name: "Laba Bersih", exact: true })).toContainText(/20\.000.*25%/);
});

test("an owner sees the issued margin after a catalog price change and an installment, while the customer and printout omit it", async ({ page, browser, baseURL }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  const { headers } = await registerOwner(page);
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
