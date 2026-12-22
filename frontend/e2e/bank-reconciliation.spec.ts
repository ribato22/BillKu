import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

const date = "2026-12-02";
const base = "/bank-reconciliation";
const importButton = /impor mutasi|import transactions/i;
const select = /pilih faktur|select invoice/i;
const openReceipt = /buka kuitansi|open receipt/i;
const correction = /koreksi pencocokan|correct match/i;
const reviewCorrection = /tinjau koreksi|review correction/i;
const confirmCorrection = /konfirmasi koreksi|confirm correction/i;
const finishCorrection = /^(selesai|done)$/i;
const privateReason = "Referensi pada bukti bank milik pesanan lain";
const checkResult = (page: Page) => page.getByRole("button", { name: "Periksa hasil", exact: true });

async function matchedTransfer(page: Page, origin: "bank" | "manual", targetAmount = 500000) {
  const { api, invoice } = await business(page);
  const source = await invoice(700000);
  const target = await invoice(targetAmount);
  const payment = (id: string) => api("POST", "/invoices/" + id + "/payments", {
    date, amount: 250000, method: "transfer", idempotencyKey: randomUUID(),
  });
  const recorded = origin === "manual" ? await payment(source.id) : null;
  const reference = "REF-KOREKSI";
  const csv = "date,reference,description,amount,currency\n" + [date, reference, "Transfer masuk", "250000", "IDR"].join(",");
  await api("POST", base + "/import", { account: "Rekening uji", csv });
  const [entry] = await api("GET", base);
  const original = await api("POST", base + "/" + entry.id + "/confirm", {
    invoiceId: source.id, ...(recorded && { paymentId: recorded.id }),
  });
  expect(original.createdPayment).toBe(origin === "bank");
  const oldReceipt = "/r/" + original.receiptPublicId;
  return { api, source, target, entryId: entry.id as string, reference, oldReceipt, payment };
}

const formatRupiah = (amount: number) => new Intl.NumberFormat("id-ID", {
  style: "currency", currency: "IDR", maximumFractionDigits: 0,
}).format(amount);

async function guestInvoice(page: Page, invoice: {publicId: string; invoiceNumber: string}, remaining: number, activeReceipt: string | null) {
  await page.goto("/i/" + invoice.publicId);
  await expect(page.getByRole("heading", { name: invoice.invoiceNumber, exact: true })).toBeVisible();
  const due = page.locator("dt").filter({hasText: /^(Sisa tagihan|Amount outstanding)$/i}).locator("../dd");
  await expect(due).toHaveText(formatRupiah(remaining));
  const links = page.getByRole("link", {name: openReceipt});
  await expect(links).toHaveCount(activeReceipt ? 1 : 0);
  if (activeReceipt) await expect(links).toHaveAttribute("href", activeReceipt);
}

async function guestReceipt(page: Page, path: string, remaining: number, cancelled = false) {
  await page.goto(path);
  await expect(page.getByRole("heading", { name: cancelled ? /kuitansi dibatalkan|receipt cancelled/i : /kuitansi pembayaran|payment receipt/i })).toBeVisible();
  await expect(page.locator("dt").filter({hasText: /sisa tagihan saat ini|current invoice balance/i}).locator("../dd")).toHaveText(formatRupiah(remaining));
  await expect(page.getByText(privateReason, {exact: false})).toHaveCount(0);
  if (!cancelled) await expect(page.locator("dt").filter({hasText: /jumlah diterima|amount received/i}).locator("../dd")).toHaveText(formatRupiah(250000));
}

test("a lost bank correction acknowledgement leaves one active receipt on the intended invoice", async ({page, context, browser, baseURL}) => {
  const viewport = {width:390,height:844};
  await page.setViewportSize(viewport);
  await context.addCookies([{name:"NEXT_LOCALE",value:"id",url:baseURL!}]);
  const { api, source, target, entryId, reference, oldReceipt } = await matchedTransfer(page, "bank");
  const customer = await browser.newContext({baseURL,viewport,serviceWorkers:"block"});
  try {
    await customer.addCookies([{name:"NEXT_LOCALE",value:"id",url:baseURL!}]);
    const guest = await customer.newPage();
    await guestInvoice(guest, source, 450000, oldReceipt);
    await guestReceipt(guest, oldReceipt, 450000);
    await guestInvoice(guest, target, 500000, null);
    await page.goto("/dashboard/payments/reconciliation");
    const row = page.getByRole("region",{name:reference,exact:true});
    await row.getByRole("button",{name:correction}).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel(/cari faktur tujuan|search destination invoices/i).fill(target.invoiceNumber);
    await dialog.getByRole("radio",{name:new RegExp(target.invoiceNumber)}).check();
    await dialog.getByLabel(/alasan koreksi|reason for correction/i).fill(privateReason);
    await dialog.getByRole("button",{name:reviewCorrection}).click();
    await expect(dialog).toContainText(source.invoiceNumber);
    await expect(dialog).toContainText(target.invoiceNumber);
    for (const amount of [450000,700000,500000,250000]) await expect(dialog).toContainText(formatRupiah(amount));
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width + 1);
    expect(await api("GET","/invoices/"+target.id+"/payments")).toHaveLength(0);

    const endpoint = "/api/v1" + base + "/" + entryId + "/correction";
    const submissions: object[] = [];
    page.on("request", req => {
      if (new URL(req.url()).pathname === endpoint && req.method() === "POST") submissions.push(req.postDataJSON());
    });
    // Commit on the real API, then drop the acknowledgement on the way back to the owner.
    await page.route("**" + endpoint, async route => {
      const committed = await route.fetch();
      expect(committed.ok()).toBe(true);
      await committed.dispose();
      await route.abort("connectionreset");
    }, {times:1});
    await dialog.getByRole("button",{name:confirmCorrection}).click();
    await expect(checkResult(page)).toBeVisible();
    await page.reload();
    const status = page.waitForRequest("**" + endpoint + "/status");
    await checkResult(page).click();
    expect((await status).postDataJSON()).toEqual(submissions[0]);
    await expect(checkResult(page)).toHaveCount(0);
    expect(submissions).toHaveLength(1);
    await expect(row).toContainText(target.invoiceNumber);
    const [payment] = await api("GET","/invoices/"+target.id+"/payments");
    const newReceipt = "/r/" + payment.receiptPublicId;
    expect(newReceipt).not.toBe(oldReceipt);
    await expect(row.getByRole("link",{name:openReceipt})).toHaveAttribute("href", new RegExp(newReceipt + "$"));
    expect(await api("GET","/invoices/"+source.id+"/payments")).toHaveLength(0);
    expect(await api("GET","/invoices/"+target.id+"/payments")).toHaveLength(1);
    await guestInvoice(guest, source, 700000, null);
    await guestReceipt(guest, oldReceipt, 700000, true);
    await guestInvoice(guest, target, 250000, newReceipt);
    await guestReceipt(guest, newReceipt, 250000);
  } finally { await customer.close(); }
});

test("mobile bank correction requires fresh consent for excess and recovers the replacement receipt after a lost reply", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  await page.setViewportSize({ width: 390, height: 844 });
  const { api, source, target, reference, entryId, oldReceipt } = await matchedTransfer(page, "bank", 200000);
  await page.goto("/dashboard/payments/reconciliation");
  const row = page.getByRole("region", { name: reference, exact: true });
  await row.getByRole("button", { name: correction }).click();
  const dialog = page.getByRole("dialog");
  const choose = dialog.getByRole("radio", { name: new RegExp(target.invoiceNumber) });
  const consent = dialog.getByRole("checkbox", { name: /Simpan kelebihan/ });
  const review = dialog.getByRole("button", { name: reviewCorrection });
  const reason = dialog.getByLabel("Alasan koreksi");
  const search = dialog.getByLabel("Cari faktur tujuan");
  await choose.check();
  await expect(consent).toBeVisible();
  await reason.fill(privateReason);
  await expect(reason).toHaveValue(privateReason);
  await expect(review).toBeDisabled();
  await consent.check();
  await expect(review).toBeEnabled();
  await search.fill(target.invoiceNumber);
  await expect(search).toHaveValue(target.invoiceNumber);
  await expect(consent).toHaveCount(0);
  await choose.check();
  await expect(reason).toHaveValue(privateReason);
  await expect(consent).not.toBeChecked();
  await expect(review).toBeDisabled();
  await consent.check();
  await expect(review).toBeEnabled();
  await review.click();
  await expect(dialog.getByRole("heading", { name: "Dampak koreksi" })).toBeVisible();
  await expect(dialog).toContainText("Pelanggan Mutasi");
  await expect(dialog).toContainText("Saldo lebih faktur");
  for (const amount of [450000, 700000, 200000, 50000]) await expect(dialog).toContainText(formatRupiah(amount));
  expect(await api("GET", "/customer-balances")).toEqual([]);
  const path = base + "/" + entryId + "/correction";
  let submitted: object | undefined;
  await page.route("**/api/v1" + path, async route => {
    submitted = route.request().postDataJSON();
    const result = await route.fetch();
    expect(result.ok()).toBe(true);
    await result.dispose();
    await route.abort("connectionreset");
  }, { times: 1 });
  await dialog.getByRole("button", { name: confirmCorrection }).click();
  await expect(checkResult(page)).toBeVisible();
  expect(submitted).toMatchObject({ saveExcess: true, expectedRemaining: 200000 });
  const repeated = page.waitForRequest(request => request.url().endsWith(path + "/status"));
  await checkResult(page).click();
  expect((await repeated).postDataJSON()).toEqual(submitted);
  await expect(checkResult(page)).toHaveCount(0);
  await expect(row).toContainText(target.invoiceNumber);
  expect(await api("GET", "/invoices/" + source.id + "/payments")).toHaveLength(0);
  const records = await api("GET", "/invoices/" + target.id + "/payments");
  expect(records).toMatchObject([{ amount: 250000, excessAmount: 50000 }]);
  expect(await api("GET", "/customer-balances")).toMatchObject([{ invoiceId: target.id, available: 50000 }]);
  await guestReceipt(page, oldReceipt, 700000, true);
  await guestInvoice(page, target, 0, "/r/" + records[0].receiptPublicId);
});

test("correcting just the bank link preserves both independently recorded customer receipts", async ({page, context, browser, baseURL}) => {
  const viewport = {width:390,height:844};
  await page.setViewportSize(viewport);
  await context.addCookies([{name:"NEXT_LOCALE",value:"id",url:baseURL!}]);
  const { api, source, target, reference, oldReceipt, payment } = await matchedTransfer(page,"manual");
  const existing = await payment(target.id);
  const keptReceipt = "/r/" + existing.receiptPublicId;
  await page.goto("/dashboard/payments/reconciliation");
  const row = page.getByRole("region",{name:reference,exact:true});
  const dialog = page.getByRole("dialog");
  await row.getByRole("button",{name:correction}).click();
  await dialog.getByRole("radio",{name:/tautkan ke pembayaran lain|link to another payment/i}).check();
  await dialog.getByRole("radio",{name:new RegExp(target.invoiceNumber)}).check();
  await dialog.getByLabel(/alasan koreksi|reason for correction/i).fill(privateReason);
  await dialog.getByRole("button",{name:reviewCorrection}).click();
  await expect(dialog).toContainText(source.invoiceNumber);
  await expect(dialog).toContainText(target.invoiceNumber);
  await dialog.getByRole("button",{name:confirmCorrection}).click();
  await dialog.getByRole("button",{name:finishCorrection}).click();
  await expect(row).toContainText(target.invoiceNumber);
  await expect(row.getByRole("link",{name:openReceipt})).toHaveAttribute("href",new RegExp(keptReceipt + "$"));

  await row.getByRole("button",{name:correction}).click();
  await dialog.getByRole("radio",{name:/lepas tautan saja|unlink only/i}).check();
  await dialog.getByLabel(/alasan koreksi|reason for correction/i).fill(privateReason);
  await dialog.getByRole("button",{name:reviewCorrection}).click();
  await dialog.getByRole("button",{name:confirmCorrection}).click();
  await dialog.getByRole("button",{name:finishCorrection}).click();
  await expect(row.getByRole("button",{name:select})).toBeVisible();
  await expect(row.getByRole("link",{name:openReceipt})).toHaveCount(0);
  const customer = await browser.newContext({baseURL,viewport,serviceWorkers:"block"});
  try {
    await customer.addCookies([{name:"NEXT_LOCALE",value:"id",url:baseURL!}]);
    const guest = await customer.newPage();
    await guestInvoice(guest,source,450000,oldReceipt);
    await guestReceipt(guest,oldReceipt,450000);
    await guestInvoice(guest,target,250000,keptReceipt);
    await guestReceipt(guest,keptReceipt,250000);
    const targetPayments = await api("GET","/invoices/"+target.id+"/payments");
    expect(targetPayments.map((p: {id:string})=>p.id)).toEqual([existing.id]);
  } finally { await customer.close(); }
});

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
  async function invoice(amount: number, issueDate = date) {
    const inv = await api("POST", "/invoices", { customerId: customer.id, currencyCode: "IDR", issueDate, dueDate: issueDate,
      items: [{ description: "Jasa uji", qty: 1, unitPrice: amount }] });
    await api("PATCH", "/invoices/" + inv.id + "/status", { status: "sent" });
    return inv as { id: string; publicId: string; invoiceNumber: string };
  }
  return { api, invoice };
}

test("one deposit links and unlinks two existing receipts without posting or cancelling payments", async ({ page, context, baseURL }) => {
  await page.setViewportSize({ width: 360, height: 720 });
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  const { api, invoice } = await business(page);
  const first = await invoice(600000), second = await invoice(500000);
  const paid = async (id: string, amount: number, date: string) => api("POST", "/invoices/" + id + "/payments",
    { date, method: "transfer", amount, idempotencyKey: randomUUID() });
  const a = await paid(first.id, 600000, "2026-12-02");
  const b = await paid(second.id, 400000, "2026-12-03");
  await api("POST", base + "/import", { account: "Bank Usaha",
    csv: "date,reference,description,amount,currency\n2026-12-04,GABUNG-2,Transfer,1000000,IDR" });
  await page.goto("/dashboard/payments/reconciliation");
  const row = page.getByRole("region", { name: "GABUNG-2" });
  const linkReceipts = row.getByRole("button", { name: "Tautkan beberapa kuitansi" });
  await expect(linkReceipts).toBeVisible();
  await linkReceipts.click();
  const dialog = page.getByRole("dialog");
  const review = dialog.getByRole("button", { name: "Tinjau tautan" });
  await dialog.getByRole("checkbox", { name: new RegExp(first.invoiceNumber) }).check();
  await expect(review).toBeDisabled();
  await dialog.getByRole("checkbox", { name: new RegExp(second.invoiceNumber) }).check();
  await review.click();
  await expect(dialog).toContainText(first.invoiceNumber);
  await expect(dialog).toContainText(second.invoiceNumber);
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  const receiptsPath = "**/api/v1" + base + "/*/receipts";
  const dropReceiptResponse = () => page.route(receiptsPath, async route => {
    const result = await route.fetch();
    expect(result.ok()).toBe(true);
    await result.dispose();
    await route.abort("connectionreset");
  }, { times: 1 });
  await dropReceiptResponse();
  await dialog.getByRole("button", { name: "Konfirmasi tautan" }).click();
  await checkResult(page).click();
  await expect(checkResult(page)).toHaveCount(0);
  await expect(row.getByRole("link", { name: openReceipt })).toHaveCount(2);
  await expect(row.getByRole("button", { name: /Koreksi pembagian/ })).toHaveCount(0);
  async function unchanged() {
    for (const [inv, original, due] of [[first, a, 0], [second, b, 100000]] as const) {
      expect(await api("GET", "/invoices/" + inv.id + "/payments")).toEqual([expect.objectContaining({ id: original.id })]);
      const document = await api("GET", "/invoices/public/" + inv.publicId);
      expect(document.remaining).toBe(due);
      expect(document.receipts).toEqual([expect.objectContaining({ publicId: original.receiptPublicId })]);
    }
  }
  await unchanged();
  await row.getByRole("button", { name: "Lepas tautan kuitansi" }).click();
  await dialog.getByRole("textbox", { name: /Alasan/ }).fill("Mutasi milik pesanan lain");
  await dialog.getByRole("button", { name: "Tinjau pelepasan" }).click();
  await dropReceiptResponse();
  await dialog.getByRole("button", { name: "Konfirmasi pelepasan" }).click();
  await checkResult(page).click();
  await expect(checkResult(page)).toHaveCount(0);
  await expect(row.getByRole("button", { name: "Tautkan beberapa kuitansi" })).toBeVisible();
  await unchanged();
  await row.getByRole("button", { name: "Lihat riwayat" }).click();
  await expect(dialog).toContainText("Tautan kuitansi dilepas");
  await expect(dialog).toContainText("Kuitansi ditautkan");
});

for (const separate of [false, true]) {
  test("cross-date installment " + (separate ? "allows a distinct transfer only by explicit consent" : "links the original receipt across months"),
    async ({ page, context, baseURL }) => {
      await page.setViewportSize({ width: 360, height: 720 });
      await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
      const { api, invoice } = await business(page);
      const source = await invoice(1000000, "2026-06-29");
      const payments = "/invoices/" + source.id + "/payments";
      const original = await api("POST", payments, {
        date: "2026-06-30", amount: 500000, method: "transfer", idempotencyKey: randomUUID(),
      });
      const csv = "date,reference,description,amount,currency\n2026-07-01,LINTAS-BULAN," + source.invoiceNumber + ",500000,IDR";
      await api("POST", base + "/import", { account: "Bank Usaha", csv });
      await page.goto("/dashboard/payments/reconciliation");
      const row = page.getByRole("region", { name: "LINTAS-BULAN", exact: true });
      await row.getByRole("button", { name: select }).click();
      const dialog = page.getByRole("dialog");
      const existing = dialog.getByRole("radio", { name: /Pembayaran sudah tercatat/ });
      await expect(existing).toBeVisible();
      await expect(dialog).toContainText("30 Jun 2026");
      await expect(dialog).toContainText("Selisih 1 hari");
      await expect(dialog.getByRole("radio", { checked: true })).toHaveCount(0);
      expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      if (separate) {
        const fresh = dialog.getByRole("radio", { name: /Catat pembayaran baru/ });
        await fresh.check();
        const confirm = dialog.getByRole("button", { name: "Konfirmasi pembayaran" });
        await expect(confirm).toBeDisabled();
        await dialog.getByRole("checkbox", { name: "Ini pembayaran berbeda" }).check();
        await existing.check();
        await fresh.check();
        await expect(confirm).toBeDisabled();
        await dialog.getByRole("checkbox", { name: "Ini pembayaran berbeda" }).check();
        await confirm.click();
      } else {
        await existing.check();
        await dialog.getByRole("button", { name: "Tautkan pembayaran" }).click();
        await expect(row.getByRole("link", { name: openReceipt })).toHaveAttribute("href", new RegExp("/r/" + original.receiptPublicId + "$"));
      }
      await expect(dialog).toBeHidden();
      const saved = await api("GET", payments);
      expect(saved).toHaveLength(separate ? 2 : 1);
      const customer = await api("GET", "/invoices/public/" + source.publicId);
      expect(customer.remaining).toBe(separate ? 0 : 500000);
      expect(customer.receipts).toHaveLength(separate ? 2 : 1);
      expect(customer.receipts).toContainEqual(expect.objectContaining({ publicId: original.receiptPublicId }));
      if (!separate) {
        await row.getByRole("button", { name: correction }).click();
        await expect(dialog).toContainText("30 Jun 2026");
        await expect(dialog.getByRole("radio")).toHaveCount(2);
        await expect(dialog.getByRole("radio", { name: "Pindahkan pembayaran" })).toHaveCount(0);
      }
    });
}

async function upload(page: Page, account: string, csv: string, confirmOtherAccount = false) {
  await page.getByLabel(/nama rekening|account name/i).fill(account);
  await page.getByLabel(/berkas csv|csv file/i).setInputFiles({
    name: "mutasi.csv", mimeType: "text/csv", buffer: Buffer.from(csv),
  });
  await page.getByRole("button", { name: /pratinjau mutasi|preview transactions/i }).click();
  if (confirmOtherAccount) {
    await expect(page.getByRole("button", { name: importButton })).toBeDisabled();
    await page.getByRole("checkbox", { name: /saya sudah memeriksa.*rekening|I checked.*accounts/i }).check();
  }
  const completed = page.waitForResponse(r => r.url().endsWith(base + "/import") && r.request().method() === "POST");
  await page.getByRole("button", { name: importButton }).click();
  const response = await completed;
  expect(response.ok()).toBe(true);
  return (await response.json()).data;
}

test("mobile split transfer supports partial payments, lost replies, receipt replacement and audited cancellation", async ({ page, context, baseURL }) => {
  test.setTimeout(90_000);
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  await page.setViewportSize({ width: 390, height: 844 });
  const { api, invoice } = await business(page);
  const a = await invoice(200000), b = await invoice(180000), c = await invoice(150000);
  const customer = await api("POST", "/customers", { name: "Toko Lain" });
  const other = await api("POST", "/invoices", { customerId: customer.id, issueDate: date, dueDate: date,
    items: [{ description: "Jasa", qty: 1, unitPrice: 100000 }] });
  await api("PATCH", "/invoices/" + other.id + "/status", { status: "sent" });
  await api("POST", base + "/import", { account: "Rekening usaha",
    csv: "date,reference,description,amount,currency\n" + date + ",SPLIT-1,Tiga faktur,220000,IDR" });
  const [entry] = await api("GET", base);
  const balances = async () => Promise.all([a, b, c].map(async item => (await api("GET", "/invoices/" + item.id)).remaining));
  const receipt = async (number: string) => {
    const [row] = await api("GET", base);
    return row.allocations.find((line: {invoiceNumber: string}) => line.invoiceNumber === number).receiptPublicId as string;
  };
  await page.goto("/dashboard/payments/reconciliation");
  const row = page.getByRole("region", { name: "SPLIT-1", exact: true });
  const dialog = page.getByRole("dialog");
  const button = (name: string) => dialog.getByRole("button", { name, exact: true });
  const choose = (number: string) => button("Pilih faktur " + number);
  const amount = (number: string) => dialog.getByLabel("Nominal untuk " + number, { exact: true });
  const review = button("Tinjau pembagian");
  const save = button("Simpan pembagian");
  const reason = dialog.getByLabel("Alasan koreksi");
  const correct = row.getByRole("button", { name: "Koreksi pembagian" });
  await row.getByRole("button", { name: "Bagi transfer" }).click();
  await choose(a.invoiceNumber).click();
  await expect(choose(other.invoiceNumber)).toBeDisabled();
  await expect(review).toBeDisabled();
  await expect(amount(a.invoiceNumber)).toHaveValue("200000");
  await amount(a.invoiceNumber).fill("150000");
  await dialog.getByLabel("Cari pelanggan atau nomor faktur").fill(b.invoiceNumber);
  await choose(b.invoiceNumber).click();
  await expect(amount(b.invoiceNumber)).toHaveValue("70000");
  await amount(b.invoiceNumber).fill("180001");
  await expect(dialog.getByRole("alert")).toContainText("melebihi batas");
  await amount(b.invoiceNumber).fill("70001");
  await expect(dialog.getByRole("status")).toContainText("Melebihi transfer");
  await expect(review).toBeDisabled();
  await amount(b.invoiceNumber).fill("70000");
  await review.click();
  const impact = (number: string) => dialog.getByRole("region", { name: number, exact: true });
  await expect(impact(a.invoiceNumber)).toContainText(/Rp\s?50\.000/);
  await expect(impact(b.invoiceNumber)).toContainText(/Rp\s?110\.000/);
  await expect(save).toBeInViewport({ ratio: 1 });
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  const path = base + "/" + entry.id + "/allocations";
  let body: object | undefined;
  await page.route("**/api/v1" + path, async route => {
    body = route.request().postDataJSON();
    const committed = await route.fetch();
    expect(committed.ok()).toBe(true);
    await committed.dispose();
    await route.abort("connectionreset");
  }, { times: 1 });
  await save.click();
  await expect(checkResult(page)).toBeVisible();
  await page.reload();
  const repeated = page.waitForRequest(req => req.url().endsWith(path + "/status"));
  await checkResult(page).click();
  expect((await repeated).postDataJSON()).toEqual(body);
  await expect(checkResult(page)).toHaveCount(0);
  await expect(correct).toBeVisible();
  await expect(row.getByRole("link", { name: openReceipt })).toHaveCount(2);
  await expect(row.getByRole("button", { name: select })).toHaveCount(0);
  await expect(row.getByRole("button", { name: correction })).toHaveCount(0);
  expect(await balances()).toEqual([50000, 110000, 150000]);
  const original = await receipt(a.invoiceNumber);
  const replaced = await receipt(b.invoiceNumber);
  await correct.click();
  await expect(amount(a.invoiceNumber)).toHaveValue("150000");
  await expect(amount(b.invoiceNumber)).toHaveValue("70000");
  await amount(b.invoiceNumber).fill("40000");
  await choose(c.invoiceNumber).click();
  await expect(amount(c.invoiceNumber)).toHaveValue("30000");
  await expect(review).toBeDisabled();
  await reason.fill("Pesanan ketiga belum dimasukkan");
  await review.click();
  await expect(impact(a.invoiceNumber)).toContainText("tetap berlaku");
  await expect(impact(b.invoiceNumber)).toContainText("diganti");
  await expect(impact(c.invoiceNumber)).toContainText("baru akan diterbitkan");
  await save.click();
  await expect(row.getByRole("link", { name: openReceipt })).toHaveCount(3);
  expect(await balances()).toEqual([50000, 140000, 120000]);
  expect(await receipt(a.invoiceNumber)).toBe(original);
  expect(await receipt(b.invoiceNumber)).not.toBe(replaced);
  await correct.click();
  await dialog.getByLabel("Batalkan seluruh pembagian").check();
  await reason.fill("   ");
  await expect(review).toBeDisabled();
  await reason.fill("Salah rekening");
  await review.click();
  await expect(dialog.getByText("Kuitansi ini akan dibatalkan.")).toHaveCount(3);
  await button("Konfirmasi pembatalan").click();
  await expect(row.getByRole("button", { name: select })).toBeVisible();
  await expect(row.getByRole("link", { name: openReceipt })).toHaveCount(0);
  expect(await balances()).toEqual([200000, 180000, 150000]);
  await row.getByRole("button", { name: "Lihat riwayat" }).click();
  await expect(dialog.getByRole("listitem")).toHaveCount(3);
  await expect(dialog).toContainText("Transfer dibagi");
  await expect(dialog).toContainText("Kuitansi diganti");
  await expect(dialog).toContainText("Pesanan ketiga belum dimasukkan");
  await expect(dialog).toContainText("Salah rekening");
});

test("mobile split transfer saves excess on one chosen receipt, recovers a lost reply and reverses the credit", async ({ page, context, baseURL }) => {
  test.setTimeout(90_000);
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  await page.setViewportSize({ width: 390, height: 844 });
  const { api, invoice } = await business(page);
  const a = await invoice(600000), b = await invoice(700000);
  await api("POST", base + "/import", { account: "Bank A",
    csv: "date,reference,description,amount,currency\n" + date + ",SPLIT-CREDIT,Dua faktur,1500000,IDR" });
  const [entry] = await api("GET", base);
  await page.goto("/dashboard/payments/reconciliation");
  const row = page.getByRole("region", { name: "SPLIT-CREDIT", exact: true });
  const dialog = page.getByRole("dialog");
  const button = (name: string) => dialog.getByRole("button", { name, exact: true });
  const consent = dialog.getByRole("checkbox", { name: /Simpan sisa/ });
  const receipt = dialog.getByRole("combobox", { name: /Cantumkan saldo/ });
  const amount = (number: string) => dialog.getByLabel("Nominal untuk " + number, { exact: true });
  const impact = (number: string) => dialog.getByRole("region", { name: number, exact: true });
  const review = button("Tinjau pembagian"), save = button("Simpan pembagian");
  const correct = row.getByRole("button", { name: "Koreksi pembagian" });
  await row.getByRole("button", { name: "Bagi transfer" }).click();
  for (const bill of [a, b]) await button("Pilih faktur " + bill.invoiceNumber).click();
  await expect(review).toBeDisabled();
  await consent.check();
  await expect(review).toBeDisabled();
  await receipt.selectOption(b.id);
  await expect(review).toBeEnabled();
  await amount(a.invoiceNumber).fill("590000");
  await expect(consent).not.toBeChecked();
  await expect(review).toBeDisabled();
  await amount(a.invoiceNumber).fill("600000");
  await consent.check();
  await receipt.selectOption(b.id);
  await review.click();
  for (const value of [700000, 200000, 900000]) await expect(impact(b.invoiceNumber)).toContainText(formatRupiah(value));
  await expect(impact(a.invoiceNumber)).not.toContainText("Saldo pelanggan");
  await expect(save).toBeInViewport({ ratio: 1 });
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  const path = base + "/" + entry.id + "/allocations";
  let submitted: object | undefined;
  await page.route("**/api/v1" + path, async route => {
    submitted = route.request().postDataJSON();
    const result = await route.fetch();
    expect(result.ok()).toBe(true);
    await result.dispose();
    await route.abort("connectionreset");
  }, { times: 1 });
  await save.click();
  await expect(checkResult(page)).toBeVisible();
  expect(submitted).toMatchObject({ excessInvoiceId: b.id, allocations: [{ invoiceId: a.id, amount: 600000 }, { invoiceId: b.id, amount: 700000 }] });
  const repeated = page.waitForRequest(request => request.url().endsWith(path + "/status"));
  await checkResult(page).click();
  expect((await repeated).postDataJSON()).toEqual(submitted);
  await expect(checkResult(page)).toHaveCount(0);
  await expect(row.getByRole("link", { name: openReceipt })).toHaveCount(2);
  await expect(row).toContainText("Saldo pelanggan");
  const payments = (id: string) => api("GET", "/invoices/" + id + "/payments");
  expect(await payments(a.id)).toMatchObject([{ amount: 600000 }]);
  expect(await payments(b.id)).toMatchObject([{ amount: 900000, excessAmount: 200000 }]);
  expect(await api("GET", "/customer-balances")).toMatchObject([{ invoiceId: b.id, available: 200000 }]);

  await correct.click();
  await expect(amount(b.invoiceNumber)).toHaveValue("700000");
  await dialog.getByLabel("Alasan koreksi").fill("Saldo dipindah ke kuitansi pertama");
  await consent.check();
  await receipt.selectOption(b.id);
  await expect(review).toBeDisabled();
  await receipt.selectOption(a.id);
  await review.click();
  for (const bill of [a, b]) await expect(impact(bill.invoiceNumber)).toContainText("Saldo pelanggan");
  await save.click();
  await expect(dialog).toHaveCount(0);
  expect(await api("GET", "/customer-balances")).toMatchObject([{ invoiceId: a.id, available: 200000 }]);
  expect(await payments(a.id)).toMatchObject([{ amount: 800000, excessAmount: 200000 }]);
  expect(await payments(b.id)).toMatchObject([{ amount: 700000 }]);

  await correct.click();
  await dialog.getByLabel("Batalkan seluruh pembagian").check();
  await dialog.getByLabel("Alasan koreksi").fill("Mutasi salah rekening");
  await review.click();
  await expect(impact(a.invoiceNumber)).toContainText("Saldo pelanggan");
  await button("Konfirmasi pembatalan").click();
  await expect(row.getByRole("button", { name: select })).toBeVisible();
  expect(await api("GET", "/customer-balances")).toEqual([]);
  for (const bill of [a, b]) expect(await payments(bill.id)).toHaveLength(0);
  await row.getByRole("button", { name: "Lihat riwayat" }).click();
  await expect(dialog.getByRole("listitem")).toHaveCount(3);
  await expect(dialog).toContainText("Saldo pelanggan");
});

test("a mobile split transfer blocks duplicate manual payments and keeps precision during pagination", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "en", url: baseURL! }]);
  await page.setViewportSize({ width: 390, height: 844 });
  const { api, invoice } = await business(page);
  const a = await invoice(90000), b = await invoice(180000);
  await api("POST", "/invoices/" + a.id + "/payments", { date, amount: 30000, method: "transfer", idempotencyKey: randomUUID() });
  await api("POST", base + "/import", { account: "Bank",
    csv: "date,reference,description,amount,currency\n" + date + ",SPLIT-2,Transfer,80000,IDR" });
  const [entry] = await api("GET", base);
  const candidates = base + "/" + entry.id + "/allocation-candidates";
  const choices = await api("GET", candidates);
  const choice = (invoiceId: string) => choices.find((item: { invoiceId: string }) => item.invoiceId === invoiceId);
  // A synthetic page break and precision step exercise the picker. Review runs against the real ledger.
  await page.route("**/api/v1" + candidates + "?*", route => {
    const page = Number(new URL(route.request().url()).searchParams.get("page"));
    return route.fulfill({ json: { data: [page === 1 ? { ...choice(a.id), step: 100 } : choice(b.id)], meta: { page, pageSize: 20, total: 21, current: [] } } });
  });
  await page.goto("/dashboard/payments/reconciliation");
  const row = page.getByRole("region", { name: "SPLIT-2", exact: true });
  await row.getByRole("button", { name: "Split transfer" }).click();
  const dialog = page.getByRole("dialog");
  const button = (name: string) => dialog.getByRole("button", { name, exact: true });
  await button("Select invoice " + a.invoiceNumber).click();
  await dialog.getByLabel("Amount for " + a.invoiceNumber).fill("30001");
  await expect(dialog.getByRole("alert")).toContainText("multiple");
  await dialog.getByLabel("Amount for " + a.invoiceNumber).fill("30000");
  await button("Next").click();
  await button("Select invoice " + b.invoiceNumber).click();
  await expect(dialog.getByLabel("Amount for " + b.invoiceNumber)).toHaveValue("50000");
  await button("Review split").click();
  await expect(dialog.getByRole("alert")).toContainText("manual transfers");
  await expect(button("Save split")).toHaveCount(0);
  expect((await api("GET", "/invoices/" + a.id + "/payments"))).toHaveLength(1);
  expect((await api("GET", "/invoices/" + b.id + "/payments"))).toHaveLength(0);
});

test("mobile debits link an existing expense, recover after a lost reply and keep the reason for rematching", async ({ page, context, baseURL }) => {
  test.setTimeout(90_000);
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  await page.setViewportSize({ width: 390, height: 844 });
  const { api, invoice } = await business(page);
  const billed = await invoice(32000);
  const expense = (description: string, amount = 32000) => api("POST", "/expenses", {
    idempotencyKey: randomUUID(), categoryType: "operational", description, date, amount, currencyCode: "IDR",
  });
  const first = await expense("Pengiriman Melati");
  const second = await expense("Pengiriman Mawar");
  await expense("Kurir lain", 32001);
  const before = await api("GET", "/expenses");
  await page.goto("/dashboard/payments/reconciliation");
  await page.getByLabel("Nama rekening").fill("Bank usaha");
  const csv = "Tanggal;Referensi;Keterangan;Kredit;Debit\n" + date + ";REF-OUT;Ongkos kirim;;32000\n" +
    date + ";REF-IN;Transfer masuk;32000;";
  await page.getByLabel("Berkas CSV").setInputFiles({ name: "bank.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
  const toggle = page.getByRole("checkbox", { name: /Sertakan mutasi keluar/ });
  const preview = page.getByRole("button", { name: "Pratinjau mutasi" });
  const review = page.getByRole("region", { name: "Pratinjau mutasi" });
  await expect(toggle).toBeChecked();
  await toggle.uncheck();
  await preview.click();
  await expect(review).toContainText("1 siap diimpor");
  await expect(review).toContainText("Dilewati · uang keluar");
  await toggle.check();
  await preview.click();
  await expect(review).toContainText("2 siap diimpor");
  await expect(review.getByRole("listitem").first()).toContainText(/Uang keluar · Rp\s*32\.000/);
  await page.getByRole("button", { name: "Impor mutasi", exact: true }).click();
  const out = page.getByRole("region", { name: "REF-OUT", exact: true });
  const incoming = page.getByRole("region", { name: "REF-IN", exact: true });
  await expect(out).toContainText("Uang keluar");
  await expect(out.getByRole("button", { name: select })).toHaveCount(0);
  await expect(incoming.getByRole("button", { name: select })).toBeVisible();
  const dialog = page.getByRole("dialog");
  const choose = out.getByRole("button", { name: "Cocokkan catatan" });
  const confirm = dialog.getByRole("button", { name: "Tautkan catatan" });
  await choose.click();
  await expect(dialog.getByRole("radio")).toHaveCount(2);
  await expect(confirm).toBeDisabled();
  await dialog.getByRole("searchbox", { name: "Cari catatan" }).fill("melati");
  await expect(dialog.getByRole("radio")).toHaveCount(1);
  await dialog.getByRole("radio", { name: /Pengiriman Melati/ }).check();
  await expect(dialog.getByRole("status")).toContainText("Saldo tetap sama");
  await expect(confirm).toBeInViewport({ ratio: 1 });
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  const row = async () => (await api("GET", base)).find((entry: { reference: string }) => entry.reference === "REF-OUT");
  const original = await row();
  const path = base + "/" + original.id;
  await page.route("**/api/v1" + path + "/record", async route => {
    const committed = await route.fetch();
    expect(committed.ok()).toBe(true);
    await committed.dispose();
    await route.abort("connectionreset");
  }, { times: 1 });
  await confirm.click();
  await checkResult(page).click();
  await expect(checkResult(page)).toHaveCount(0);
  await expect(out).toContainText("Pengeluaran · Pengiriman Melati");
  expect(await row()).toMatchObject({ recordKind: "expense", recordId: first.id, status: "matched", invoiceId: null });
  await out.getByRole("button", { name: "Lepas tautan catatan" }).click();
  const release = dialog.getByRole("button", { name: "Lepas tautan", exact: true });
  await dialog.getByLabel("Alasan koreksi").fill("   ");
  await expect(release).toBeDisabled();
  await dialog.getByLabel("Alasan koreksi").fill("Nama kurir pada bukti transfer berbeda");
  await page.route("**/api/v1" + path + "/unlink-record", async route => {
    const result = await route.fetch();
    expect(result.ok()).toBe(true);
    await result.dispose();
    await route.abort("connectionreset");
  }, { times: 1 });
  await release.click();
  await checkResult(page).click();
  await expect(checkResult(page)).toHaveCount(0);
  await expect(choose).toBeVisible();
  await choose.click();
  await dialog.getByRole("radio", { name: /Pengiriman Mawar/ }).check();
  await confirm.click();
  await expect(out).toContainText("Pengeluaran · Pengiriman Mawar");
  await out.getByRole("button", { name: "Lihat riwayat" }).click();
  await expect(dialog.getByRole("listitem")).toHaveCount(3);
  await expect(dialog.getByRole("listitem").nth(1)).toContainText("Tautan catatan dilepas");
  await expect(dialog.getByRole("listitem").nth(1)).toContainText("Nama kurir pada bukti transfer berbeda");
  await expect(dialog).not.toContainText("Nomor faktur tidak tersedia");
  await expect(dialog).not.toContainText("Kuitansi");
  await dialog.getByRole("button", { name: "Tutup" }).click();
  expect(await row()).toMatchObject({ recordKind: "expense", recordId: second.id, receiptPublicId: null });
  expect(await api("GET", "/expenses")).toEqual(before);
  expect(await api("GET", "/invoices/" + billed.id + "/payments")).toHaveLength(0);
  expect(await upload(page, "Bank usaha", csv)).toMatchObject({ imported: 0, duplicates: 2, excluded: 0 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(391);
});

test("a debit-only file allows manual references and stale selections cannot match a changed expense", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  await page.setViewportSize({ width: 390, height: 844 });
  const { api } = await business(page);
  const expense = await api("POST", "/expenses", { date, amount: 38500, description: "Kurir",
    categoryType: "operational", currencyCode: "IDR", idempotencyKey: randomUUID() });
  await page.goto("/dashboard/payments/reconciliation");
  await page.getByLabel("Nama rekening").fill("Bank debit");
  await page.getByLabel("Berkas CSV").setInputFiles({ name: "debit.csv", mimeType: "text/csv",
    buffer: Buffer.from("Tanggal;Keterangan;Debet\n" + date + ";Ongkir;38500") });
  const preview = page.getByRole("button", { name: "Pratinjau mutasi" });
  await preview.click();
  await page.getByLabel("Referensi manual baris 2").fill("DB-102");
  await preview.click();
  await page.getByRole("button", { name: "Impor mutasi", exact: true }).click();
  const row = page.getByRole("region", { name: "DB-102", exact: true });
  const dialog = page.getByRole("dialog");
  await row.getByRole("button", { name: "Cocokkan catatan" }).click();
  await dialog.getByRole("radio", { name: /Kurir/ }).check();
  await api("PATCH", "/expenses/" + expense.id, { amount: 38900 });
  await dialog.getByRole("button", { name: "Tautkan catatan" }).click();
  await expect(dialog.getByRole("alert")).toContainText("sudah berubah");
  await dialog.getByRole("button", { name: "Muat ulang mutasi" }).click();
  await expect(row).toContainText("Belum dicocokkan");
  await row.getByRole("button", { name: "Cocokkan catatan" }).click();
  await expect(dialog.getByRole("status")).toContainText("Tidak ada catatan yang cocok");
});

test("mobile bank records link supplier payments, supplier refunds and customer refunds without reposting cash", async ({ page, context, baseURL }) => {
  test.setTimeout(90_000);
  await context.addCookies([{ name: "NEXT_LOCALE", value: "en", url: baseURL! }]);
  await page.setViewportSize({ width: 390, height: 844 });
  const { api, invoice } = await business(page);
  const order = await api("POST", "/purchase-orders", { requestId: randomUUID(), orderDate: "2020-01-01",
    vendorName: "Toko Sari", paymentTerms: "credit", items: [{ description: "Kertas", qty: 2, unitPrice: 12500 }] });
  const po = "/purchase-orders/" + order.id;
  await api("POST", po + "/receive", { requestId: randomUUID(), items: [
    { itemId: order.items[0].id, qty: 2, expectedReceivedQty: 0, expectedStockProductId: null },
  ] });
  const paid = await api("POST", po + "/payments", { requestId: randomUUID(), date, amount: 25000, expectedRemainingAmount: 25000 });
  const line = paid.history[0].items[0];
  const claim = (await api("POST", po + "/receipts/" + line.id + "/returns", { requestId: randomUUID(),
    expectedVersion: line.returnVersion, mode: "refund", qty: 1, reason: "Kertas rusak" })).returns[0];
  const settled = await api("POST", po + "/returns/" + claim.id + "/settle", { requestId: randomUUID(),
    expectedVersion: claim.settlementVersion, date: claim.minimumSettlementDate, refundMethod: "transfer", amount: "12500" });
  const billed = await invoice(7500);
  const inv = "/invoices/" + billed.id;
  await api("POST", inv + "/payments", { amount: 7500, date, method: "transfer", idempotencyKey: randomUUID() });
  const state = await api("GET", inv + "/returns");
  const refund = await api("POST", inv + "/returns", { requestId: randomUUID(), expectedVersion: state.version, reason: "Pelanggan batal",
    items: [{ invoiceItemId: state.items[0].invoiceItemId, qty: 1, restock: false }], confirmedRefundAmount: 7500, refundMethod: "transfer" });
  const returned = new Date(new Date(refund.createdAt).getTime() + 7 * 3600000).toISOString().slice(0, 10);
  const csv = ["date,reference,description,amount,currency", date + ",PO-OUT,Purchase,-25000,IDR",
    claim.minimumSettlementDate + ",PO-IN,Replacement refund,12500,IDR", returned + ",RET-OUT,Returned goods,-7500,IDR"].join("\n");
  await page.goto("/dashboard/payments/reconciliation");
  expect(await upload(page, "Operations", csv)).toMatchObject({ imported: 3, excluded: 0 });
  const dialog = page.getByRole("dialog");
  for (const [reference, kind, label] of [
    ["PO-OUT", "supplierPayment", "Supplier payment"],
    ["PO-IN", "supplierRefund", "Supplier refund"],
    ["RET-OUT", "customerRefund", "Customer refund"],
  ]) {
    const row = page.getByRole("region", { name: reference, exact: true });
    await expect(row.getByRole("button", { name: "Select invoice" })).toHaveCount(reference === "PO-IN" ? 1 : 0);
    await row.getByRole("button", { name: "Match record" }).click();
    await dialog.getByRole("radio", { name: new RegExp(label) }).check();
    await dialog.getByRole("button", { name: "Link record" }).click();
    await expect(row.getByRole("button", { name: "Unlink record" })).toBeVisible();
    await expect(row.getByRole("button", { name: "Correct match" })).toHaveCount(0);
    await expect(row.getByRole("link", { name: openReceipt })).toHaveCount(0);
    const matched = (await api("GET", base)).find((entry: { reference: string }) => entry.reference === reference);
    expect(matched).toMatchObject({ recordKind: kind, status: "matched", invoiceId: null, receiptPublicId: null });
  }
  expect((await api("GET", po)).payments).toEqual(settled.payments);
  expect(await api("GET", inv + "/payments")).toHaveLength(1);
  expect((await api("GET", inv + "/returns")).history).toHaveLength(1);
});

test("mobile bank overpayment requires review and keeps a single receipt after a lost response", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  await page.setViewportSize({ width: 390, height: 844 });
  const { api, invoice } = await business(page);
  const source = await invoice(1000000);
  const reference = "BANK-SALDO";
  const csv = "date,reference,description,amount,currency\n" + [date, reference, "Transfer masuk", 1400000, "IDR"].join(",");
  await api("POST", base + "/import", { account: "Bank A", csv });
  const [entry] = await api("GET", base);
  await page.goto("/dashboard/payments/reconciliation");
  const row = page.getByRole("region", { name: reference, exact: true });
  await row.getByRole("button", { name: select }).click();
  const dialog = page.getByRole("dialog");
  const choose = () => dialog.getByRole("radio", { name: new RegExp(source.invoiceNumber) }).click();
  await choose();
  await expect(dialog.getByText("Tambahan saldo pelanggan")).toBeVisible();
  for (const amount of [1400000, 1000000, 400000]) await expect(dialog).toContainText(formatRupiah(amount));
  const confirm = dialog.getByRole("button", { name: "Konfirmasi pembayaran" });
  const optIn = dialog.getByRole("checkbox", { name: /simpan kelebihan sebagai saldo/ });
  await expect(confirm).toBeDisabled();
  await optIn.check();
  await dialog.getByRole("button", { name: "Ganti faktur" }).click();
  await choose();
  await expect(optIn).not.toBeChecked();
  await expect(confirm).toBeDisabled();
  await optIn.check();
  await expect(confirm).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  const payments = "/invoices/" + source.id + "/payments";
  expect(await api("GET", payments)).toHaveLength(0);
  await page.route("**/api/v1" + base + "/" + entry.id + "/confirm", async route => {
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    await response.dispose();
    await route.abort("connectionreset");
  }, { times: 1 });
  await confirm.click();
  await checkResult(page).click();
  await expect(checkResult(page)).toHaveCount(0);
  await expect(row.getByRole("link", { name: openReceipt })).toBeVisible();
  expect(await api("GET", payments)).toHaveLength(1);
  expect(await api("GET", payments + "/summary")).toMatchObject({ remaining: 0, overpaid: 400000 });
  expect(await api("GET", "/customer-balances")).toMatchObject([{ invoiceId: source.id, available: 400000 }]);
});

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
  expect(await upload(page, "Bank C", csv, true)).toMatchObject({ imported: 1, duplicates: 0 });
  expect(await api("GET", base)).toHaveLength(2);
  expect(await api("GET", "/invoices/" + settled.id + "/payments")).toHaveLength(1);
});
