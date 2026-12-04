import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

test("CSV and active receipts reflect the same customer, Jakarta date range and currency as the list", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  await page.setViewportSize({ width: 360, height: 740 });
  const signup = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "History-test-password", businessName: "Export test",
  } });
  expect(signup.ok()).toBe(true);
  const customer = '=1+2, "Mawar"\n日本';
  function payment(id: string, name: string, date: string, amount: number, currencyCode = "USD", status = "active") {
    return {
      id, invoiceId: "private-invoice-id-" + id, date, amount, currencyCode, method: "transfer", status,
      receiptPublicId: "private-link-" + id, cancelledBy: "private-actor@example.test", cancellationReason: "private-correction", note: "private-note",
      invoice: { invoiceNumber: "INV-" + id, customer: { name }, currencyMinorUnit: currencyCode === "USD" ? 2 : 0 },
    };
  }
  const records = [
    payment("ALPHA", customer, "2026-12-02T17:00:00.000Z", 1234),
    payment("BETA", customer, "2026-12-03T16:59:59.999Z", 725, "USD", "cancelled"),
    payment("BEFORE", customer, "2026-12-02T16:59:59.999Z", 750),
    payment("AFTER", customer, "2026-12-03T17:00:00.000Z", 750),
    payment("OTHER", "Other customer", "2026-12-03T00:00:00.000Z", 250),
    payment("IDR", customer, "2026-12-03T00:00:00.000Z", 50000, "IDR"),
  ];
  await page.route("**/api/v1/payments?includeCancelled=true", route => route.fulfill({ json: { data: records } }));
  await page.goto("/dashboard/payments");
  await page.getByLabel("Mata uang").selectOption("USD");
  await page.getByPlaceholder(/nama pelanggan atau nomor faktur/i).fill("Mawar");
  await page.getByLabel("Dari tanggal").fill("2026-12-03");
  await page.getByLabel("Sampai tanggal").fill("2026-12-03");
  await expect(page.locator("tbody tr")).toHaveCount(2);
  const total = page.getByLabel("Penerimaan aktif hasil filter");
  await expect(total).toContainText(/12,34/);
  const getExport = async (label: string) => {
    const event = page.waitForEvent("download");
    await page.getByRole("button", { name: label, exact: true }).click();
    const download = await event;
    const stream = await download.createReadStream();
    const chunks: Buffer[] = [];
    for await (const chunk of stream!) chunks.push(Buffer.from(chunk));
    return { name: download.suggestedFilename(), csv: Buffer.concat(chunks).toString("utf8") };
  };
  const { name, csv } = await getExport("Unduh CSV");
  expect(name).toMatch(/^billku-payments-USD-[\d-]+\.csv$/);
  expect(csv).toBe('\uFEFF"Tanggal pembayaran (WIB)","No. Invoice","Pelanggan","Metode","Mata uang","Jumlah","Status","Penerimaan aktif"\r\n' +
    '"2026-12-03","INV-ALPHA","\'=1+2, ""Mawar""\n日本","Transfer bank","USD","12.34","Aktif","12.34"\r\n' +
    '"2026-12-03","INV-BETA","\'=1+2, ""Mawar""\n日本","Transfer bank","USD","7.25","Dibatalkan","0"\r\n');
  await page.getByLabel("Mata uang").selectOption("IDR");
  await expect(total).toContainText(/50\.000/);
  await context.setOffline(true);
  const localExport = await getExport("Unduh CSV luring");
  expect(localExport.name).toMatch(/IDR-.*-offline\.csv$/);
  expect(localExport.csv).toContain('"IDR","50000","Aktif","50000"');
  expect(localExport.csv).not.toContain('"USD"');
  await page.getByPlaceholder(/nama pelanggan atau nomor faktur/i).fill("no matches");
  await expect(page.getByRole("button", { name: "Unduh CSV luring" })).toBeDisabled();
  await expect(total).toHaveText(/Rp\s*0/);
});

test("a phone user finds and shares a receipt, then cancels a manual installment with a recorded reason", async ({ page, context, browser, baseURL }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  const shared: ShareData[] = [];
  await page.exposeFunction("trackSharedReceipt", (data: ShareData) => { shared.push(data); });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "canShare", { value: () => true });
    Object.defineProperty(navigator, "share", { value: (data: ShareData) => {
      if (!navigator.userActivation.isActive) throw new Error("Sharing must follow a tap");
      return (window as unknown as { trackSharedReceipt: (data: ShareData) => Promise<void> }).trackSharedReceipt(data);
    } });
  });
  const email = randomUUID() + "@example.test";
  const signUp = await page.request.post("/api/v1/auth/register", { data: {
    email, password: "History-test-password", businessName: "Toko Riwayat",
  } });
  expect(signUp.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await signUp.json()).data.accessToken };
  async function prepare(customerName: string, date: string, amount: number, invoiceTotal: number) {
    const customer = await page.request.post("/api/v1/customers", { headers, data: { name: customerName } });
    const invoiceResponse = await page.request.post("/api/v1/invoices", { headers, data: {
      customerId: (await customer.json()).data.id, issueDate: "2026-12-01", dueDate: "2026-12-31",
      items: [{ description: "Layanan", qty: 1, unitPrice: invoiceTotal }],
    } });
    expect(invoiceResponse.ok()).toBe(true);
    const invoice = (await invoiceResponse.json()).data;
    const base = "/api/v1/invoices/" + invoice.id;
    expect((await page.request.patch(base + "/status", { headers, data: { status: "sent" } })).ok()).toBe(true);
    const paid = await page.request.post(base + "/payments", { headers, data: { date, amount, method: "transfer" } });
    expect(paid.ok()).toBe(true);
    return { invoice, payment: (await paid.json()).data };
  }
  const first = await prepare("Toko Melati", "2026-12-02", 75000, 200000);
  await prepare("Warung Mawar", "2026-12-03", 25000, 80000);

  const historyEndpoint = "**/api/v1/payments?includeCancelled=true";
  await page.route(historyEndpoint, route => route.fulfill({ status: 503, json: {} }));
  await page.goto("/dashboard/payments");
  await expect(page.getByRole("alert").filter({ hasText: /gagal memuat|failed to load/i })).toBeVisible();
  await expect(page.getByRole("heading", { name: /belum ada pembayaran|no payments yet/i })).toHaveCount(0);
  await expect(page.getByRole("region", { name: /ringkasan pembayaran aktif|active payment totals/i })).toHaveCount(0);
  await expect(page.getByPlaceholder(/nama pelanggan atau nomor faktur|customer or invoice number/i)).toHaveCount(0);
  await page.unroute(historyEndpoint);
  await page.getByRole("button", { name: /coba lagi|try again/i }).click();
  const rows = page.locator("tbody tr");
  await expect(rows).toHaveCount(2);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(await page.locator('[data-slot="table-container"]').evaluate(table => table.scrollWidth <= table.clientWidth)).toBe(true);
  const search = page.getByPlaceholder(/nama pelanggan atau nomor faktur|customer or invoice number/i);
  await search.fill("mELaTi");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText(first.invoice.invoiceNumber);
  await search.fill(first.invoice.invoiceNumber);
  await expect(rows).toHaveCount(1);
  await page.getByRole("button", { name: /hapus filter|clear filters/i }).click();
  const from = page.getByLabel(/dari tanggal|from date/i);
  const to = page.getByLabel(/sampai tanggal|to date/i);
  await from.fill("2026-12-02");
  await to.fill("2026-12-02");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("Toko Melati");
  await search.fill("tidak cocok");
  await expect(page.getByRole("heading", { name: /tidak ada hasil|no results/i })).toBeVisible();
  await search.fill("");
  const receiptPath = "/r/" + first.payment.receiptPublicId;
  const row = rows.filter({ hasText: "Toko Melati" });
  await expect(row.getByRole("link", { name: /buka kuitansi|open receipt/i })).toHaveAttribute("href", receiptPath);
  await row.getByRole("button", { name: /bagikan kuitansi|share receipt/i }).click();
  const receiptUrl = new URL(receiptPath, baseURL).href;
  await expect.poll(() => shared[0]?.url).toBe(receiptUrl);
  expect(shared[0].title).not.toMatch(/dibatalkan|cancelled/i);
  await context.setOffline(true);
  await expect(page.getByRole("status").filter({ hasText: /luring|offline/i })).toBeVisible();
  await expect(row.getByRole("button", { name: /aksi|actions/i })).toHaveCount(0);
  await context.setOffline(false);
  await row.getByRole("button", { name: /aksi|actions/i }).click();
  await page.getByRole("menuitem", { name: /batalkan pembayaran|cancel payment/i }).click();
  const dialog = page.getByRole("dialog");
  const confirm = dialog.getByRole("button", { name: /konfirmasi pembatalan|confirm cancellation/i });
  await expect(confirm).toBeDisabled();
  const reason = "Salah mencatat nominal transfer";
  await dialog.getByRole("textbox").fill(reason);
  await confirm.click();
  await expect(row).toContainText(/dibatalkan|cancelled/i);
  await expect(row).toContainText(reason);
  await expect(row).toContainText(email);
  await expect(row.getByRole("button", { name: /aksi|actions/i })).toHaveCount(0);
  await row.getByRole("button", { name: /bagikan kuitansi|share receipt/i }).click();
  await expect.poll(() => shared[1]?.url).toBe(receiptUrl);
  expect(shared[1].title).toMatch(/kuitansi dibatalkan|receipt cancelled/i);
  expect(shared[1].text).toContain(shared[1].title!);
  expect(shared[1].text).toContain(first.invoice.invoiceNumber);
  for (const value of [email, reason]) expect(JSON.stringify(shared[1])).not.toContain(value);
  const totals = page.getByRole("region", { name: /ringkasan pembayaran aktif|active payment totals/i });
  await expect(totals).toContainText(/25[.,]000/);
  await expect(totals).not.toContainText(/100[.,]000/);
  await page.reload();
  await expect(row).toContainText(reason);
  const guest = await browser.newPage({ baseURL });
  try {
    await guest.goto(receiptPath);
    await expect(guest.getByRole("heading", { name: /kuitansi dibatalkan|receipt cancelled/i })).toBeVisible();
    await expect(guest.getByText(reason)).toHaveCount(0);
    const result = await guest.request.get("/api/v1/invoices/public/" + first.invoice.publicId);
    expect((await result.json()).data).toMatchObject({ totalPaid: 0, remaining: 200000 });
  } finally { await guest.close(); }
});
