import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

const date = "2026-12-02";
const base = "/bank-reconciliation";
const importButton = /impor mutasi|import transactions/i;
const select = /pilih faktur|select invoice/i;
const openReceipt = /buka kuitansi|open receipt/i;

test("a mobile owner previews a three-column Indonesian statement and reuses only the account mapping", async ({page,context,baseURL}) => {
  await context.addCookies([{name:"NEXT_LOCALE",value:"id",url:baseURL!}]);
  await page.setViewportSize({width:390,height:844});
  const { api, invoice } = await business(page);
  const billed = await invoice(250000);
  const csv = "Tanggal;Keterangan;Kredit\n02/03/2026;TRANSFER-PRIVATE-NOTE;250.000,00";
  await page.goto("/dashboard/payments/reconciliation");
  const account = page.getByLabel("Nama rekening");
  const file = page.getByLabel("Berkas CSV");
  const preview = page.getByRole("button",{name:"Pratinjau mutasi",exact:true});
  const submit = page.getByRole("button",{name:importButton});
  const review = page.getByRole("region",{name:"Pratinjau mutasi",exact:true});
  const dateFormat = page.getByLabel("Format tanggal");
  const numbers = page.getByLabel("Format angka");
  const reference = page.getByLabel("Referensi manual baris 2");
  async function selectFile() {
    await file.setInputFiles({name:"mutasi.csv",mimeType:"text/csv",buffer:Buffer.from(csv)});
  }
  await account.fill("Bank Koperasi");
  await selectFile();
  await dateFormat.selectOption("dmy");
  await numbers.selectOption("id");
  await preview.click();
  await expect(review).toContainText("2026-03-02");
  await expect(review).toContainText(/Rp\s*250\.000/);
  await expect(review).toContainText(/tanpa referensi/i);
  await expect(submit).toBeDisabled();
  await reference.fill("MANUAL-MAR-02");
  await expect(submit).toHaveCount(0);
  await preview.click();
  await expect(review).toContainText(/1 siap diimpor/);
  expect(await api("GET",base)).toHaveLength(0);
  await submit.click();
  await expect(page.getByRole("region",{name:"MANUAL-MAR-02",exact:true})).toBeVisible();
  expect(await api("GET","/invoices/"+billed.id+"/payments")).toHaveLength(0);
  const persisted = await page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith("billku:bank-csv:")).map(key=>localStorage.getItem(key)));
  expect(persisted).toHaveLength(1);
  expect(persisted[0]).not.toMatch(/MANUAL-MAR-02|TRANSFER-PRIVATE-NOTE|250\.000/);

  await page.reload();
  await account.fill("  BANK KOPERASI  ");
  await selectFile();
  await expect(dateFormat).toHaveValue("dmy");
  await expect(numbers).toHaveValue("id");
  await preview.click();
  await expect(reference).toHaveValue("");
  await reference.fill("MANUAL-MAR-02");
  await preview.click();
  await expect(review).toContainText(/1 duplikat/);
  await submit.click();
  await expect(page.getByRole("status").filter({hasText:/0 mutasi baru, 1 duplikat/i})).toBeVisible();
  expect(await api("GET",base)).toHaveLength(1);
  expect(await api("GET","/invoices/"+billed.id+"/payments")).toHaveLength(0);
  await account.fill("Rekening lain");
  await selectFile();
  await expect(dateFormat).toHaveValue("iso");
  await expect(numbers).toHaveValue("plain");
  await business(page);
  await page.reload();
  await account.fill("Bank Koperasi");
  await selectFile();
  await expect(dateFormat).toHaveValue("iso");
  await expect(numbers).toHaveValue("plain");
});

async function business(page: Page) {
  const registered = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "Reconciliation-test", businessName: "Usaha Mutasi",
  } });
  expect(registered.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await registered.json()).data.accessToken };
  async function api(method: string, path: string, data?: object) {
    const result = await page.request.fetch("/api/v1" + path, { method, headers, data });
    expect(result.ok(), method + " " + path + " " + result.status()).toBe(true);
    return (await result.json()).data;
  }
  const customer = await api("POST", "/customers", { name: "Pelanggan Mutasi" });
  async function invoice(amount: number) {
    const inv = await api("POST", "/invoices", { customerId: customer.id, currencyCode: "IDR", issueDate: date, dueDate: date,
      items: [{ description: "Jasa uji", qty: 1, unitPrice: amount }] });
    await api("PATCH", "/invoices/" + inv.id + "/status", { status: "sent" });
    return inv as { id: string; publicId: string; invoiceNumber: string };
  }
  return { api, invoice };
}

async function upload(page: Page, account: string, csv: string) {
  await page.getByLabel(/nama rekening|account name/i).fill(account);
  await page.getByLabel(/berkas csv|csv file/i).setInputFiles({
    name: "mutasi.csv", mimeType: "text/csv", buffer: Buffer.from(csv),
  });
  await page.getByRole("button", { name: /pratinjau mutasi|preview transactions/i }).click();
  const completed = page.waitForResponse(r => r.url().endsWith(base + "/import") && r.request().method() === "POST");
  await page.getByRole("button", { name: importButton }).click();
  const response = await completed;
  expect(response.ok()).toBe(true);
  return (await response.json()).data;
}

test("the owner resolves equal amounts by explicitly selecting an installment and duplicate imports keep one receipt", async ({ page, browser, baseURL }) => {
  const { api, invoice } = await business(page);
  const first = await invoice(400000);
  const second = await invoice(400000);
  const installment = await invoice(1000000);
  const ref = "REF-CICILAN";
  const csv = ["date,reference,description,amount,currency", [date, ref, "Transfer masuk", "400000", "IDR"].join(",")].join("\n");
  await page.goto("/dashboard/payments");
  await page.getByRole("link", { name: /rekonsiliasi bank|bank reconciliation/i }).click();
  expect(await upload(page, "Bank A", csv)).toMatchObject({ imported: 1, duplicates: 0 });
  await expect(page.getByText(/^1 (?:mutasi belum dicocokkan|unmatched transaction)/i)).toBeVisible();
  const row = page.getByRole("region", { name: ref, exact: true });
  await row.getByRole("button", { name: select }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("radio", { name: new RegExp(first.invoiceNumber) })).toBeVisible();
  await expect(dialog.getByRole("radio", { name: new RegExp(second.invoiceNumber) })).toBeVisible();
  const confirm = dialog.getByRole("button", { name: /konfirmasi pembayaran|confirm payment/i });
  await expect(confirm).toBeDisabled();
  await dialog.getByRole("textbox", { name: /cari faktur|search invoices/i }).fill(installment.invoiceNumber);
  await dialog.getByRole("radio", { name: new RegExp(installment.invoiceNumber) }).check();
  expect(await api("GET", "/invoices/" + installment.id + "/payments")).toHaveLength(0);
  await confirm.click();
  const link = row.getByRole("link", { name: openReceipt });
  await expect(link).toBeVisible();
  const receiptHref = new URL((await link.getAttribute("href"))!, baseURL).pathname;
  expect(receiptHref).toMatch(/^\/r\/[\w-]+$/);
  const unmatchedOnly = page.getByRole("checkbox", { name: /tampilkan yang belum dicocokkan|show unmatched only/i });
  await expect(page.getByText(/^0 (?:mutasi belum dicocokkan|unmatched transactions)/i)).toBeVisible();
  await unmatchedOnly.check();
  await expect(page.getByText(/semua mutasi yang diimpor sudah ditinjau|all imported transactions have been reviewed/i)).toBeVisible();
  await expect(row).toHaveCount(0);
  await unmatchedOnly.uncheck();
  await expect(link).toBeVisible();
  expect(await upload(page, "Bank A", csv)).toMatchObject({ imported: 0, duplicates: 1 });
  expect(await api("GET", "/invoices/" + first.id + "/payments")).toHaveLength(0);
  expect(await api("GET", "/invoices/" + second.id + "/payments")).toHaveLength(0);
  expect(await api("GET", "/invoices/" + installment.id + "/payments")).toHaveLength(1);
  const session = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 }, serviceWorkers: "block" });
  try {
    const guest = await session.newPage();
    await guest.goto("/i/" + installment.publicId);
    await expect(guest.getByRole("link", { name: openReceipt })).toHaveCount(1);
    await expect(guest.getByRole("link", { name: openReceipt })).toHaveAttribute("href", receiptHref);
    await guest.getByRole("link", { name: openReceipt }).click();
    await expect(guest.locator("dt").filter({ hasText: /jumlah diterima|amount received/i }).locator("../dd")).toHaveText(/400[.,]000/);
    await expect(guest.locator("dt").filter({ hasText: /sisa tagihan saat ini|current invoice balance/i }).locator("../dd")).toHaveText(/600[.,]000/);
  } finally { await session.close(); }
});

test("a bank entry links a manually recorded transfer on a paid invoice without issuing another receipt", async ({ page }) => {
  const { api, invoice } = await business(page);
  const settled = await invoice(175000);
  const payment = await api("POST", "/invoices/" + settled.id + "/payments", {
    date, amount: 175000, method: "transfer", idempotencyKey: randomUUID(),
  });
  const reference = "REF-SUDAH-LUNAS";
  const csv = ["date,reference,description,amount,currency", [date, reference, settled.invoiceNumber, "175000", "IDR"].join(",")].join("\n");
  await page.goto("/dashboard/payments/reconciliation");
  expect(await upload(page, "Bank B", csv)).toMatchObject({ imported: 1 });
  const row = page.getByRole("region", { name: reference, exact: true });
  await row.getByRole("button", { name: select }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("radio", { name: new RegExp(settled.invoiceNumber) }).check();
  await dialog.getByRole("button", { name: /tautkan pembayaran|link payment/i }).click();
  await expect(row.getByRole("link", { name: openReceipt })).toHaveAttribute("href", new RegExp("/r/" + payment.receiptPublicId + "$"));
  const payments = await api("GET", "/invoices/" + settled.id + "/payments");
  expect(payments.map((p: { id: string }) => p.id)).toEqual([payment.id]);
  const publicInvoice = await api("GET", "/invoices/public/" + settled.publicId);
  expect(publicInvoice).toMatchObject({ remaining: 0, totalPaid: 175000 });
  expect(publicInvoice.receipts.map((r: { publicId: string }) => r.publicId)).toEqual([payment.receiptPublicId]);
  expect(await upload(page, "Bank C", csv)).toMatchObject({ imported: 1, duplicates: 0 });
  expect(await api("GET", base)).toHaveLength(2);
  expect(await api("GET", "/invoices/" + settled.id + "/payments")).toHaveLength(1);
});
