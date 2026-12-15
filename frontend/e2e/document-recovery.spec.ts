import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

test.use({ viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true });

for (const kind of ["quotations", "recurring-invoices"] as const) {
  const quote = kind === "quotations";
  const endpoint = "/api/v1/" + kind;
  const dashboard = quote ? "/dashboard/quotations" : "/dashboard/recurring";
  const customerName = "Toko Harapan";

  async function prepare(page: Page, customerId: string) {
    await page.getByRole("button", { name: quote ? "Buat Penawaran" : "Buat Baru" }).first().click();
    const form = quote ? page.getByRole("dialog") : page.locator("body");
    if (quote) {
      await form.getByRole("combobox").first().click();
      await page.getByRole("option", { name: customerName }).click();
    } else {
      await page.getByRole("combobox").filter({ has: page.getByRole("option", { name: customerName }) }).selectOption(customerId);
      await page.locator("input[type=date]").fill("2099-01-01");
    }
    await form.getByPlaceholder(quote ? "Deskripsi" : "Deskripsi...", { exact: true }).fill("Konsultasi");
    await form.getByPlaceholder(quote ? "Harga Satuan" : "Harga", { exact: true }).fill("100000");
    await form.locator("#invoice-tax-rate").fill("11");
    await form.getByRole("textbox", { name: "Diskon", exact: true }).fill("10");
    await expect(form).toContainText(/Rp\s*99\.900/);
    return form.getByRole("button", { name: quote ? "Buat Penawaran" : "Simpan", exact: true });
  }

  for (const committed of [true, false]) {
    test(kind + (committed ? " finds the original after a lost reply and permits a separate creation" :
      " retries an interrupted save only after review with the original key"), async ({ page, context, baseURL }) => {
      await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
      const registration = await context.request.post("/api/v1/auth/register", { data: {
        email: randomUUID() + "@example.test", password: "BillKu-recovery-test", businessName: "Studio Pagi",
      } });
      expect(registration.ok()).toBe(true);
      const headers = { Authorization: "Bearer " + (await registration.json()).data.accessToken };
      const customer = await context.request.post("/api/v1/customers", { headers, data: { name: customerName } });
      expect(customer.ok()).toBe(true);
      const customerId = (await customer.json()).data.id;
      async function list() {
        const result = await context.request.get(endpoint, { headers });
        expect(result.ok()).toBe(true);
        return (await result.json()).data;
      }

      await page.goto(dashboard);
      const submit = await prepare(page, customerId);
      const posts: { clientRequestId: string }[] = [];
      let original: { id: string; quotationNumber: string } | undefined;
      await context.route("**" + endpoint, async route => {
        if (route.request().method() !== "POST") return route.continue();
        posts.push(route.request().postDataJSON());
        if (posts.length > 1) return route.continue();
        if (committed) {
          const result = await route.fetch();
          expect(result.ok()).toBe(true);
          original = (await result.json()).data;
          await result.dispose();
        }
        await route.abort("connectionreset");
      });
      // The first tab loses connectivity until it closes.
      await page.route("**" + endpoint + "/creation-attempts/*", route => route.abort());
      const lost = page.waitForEvent("requestfailed", req => req.method() === "POST" && req.url().endsWith(endpoint));
      await submit.click();
      await lost;
      if (!committed) {
        await expect(page.getByRole("alert").filter({ hasText: "Belum dapat memeriksa penyimpanan" })).toBeVisible();
        await expect(page.getByRole("button", { name: "Coba simpan lagi" })).toHaveCount(0);
        await expect(page.getByRole("button", { name: quote ? "Buat Penawaran" : "Buat Baru" }).first()).toBeDisabled();
      }
      await page.close();
      expect(posts[0].clientRequestId).toMatch(/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i);
      const reopened = await context.newPage();
      const [checked] = await Promise.all([
        reopened.waitForResponse(r => r.request().method() === "GET" && r.url().endsWith(endpoint + "/creation-attempts/" + posts[0].clientRequestId)),
        reopened.goto(dashboard),
      ]);
      expect(checked.ok()).toBe(true);
      const attempt = (await checked.json()).data;
      let sibling: Page | undefined;
      const siblingChecks: string[] = [];
      if (committed) {
        expect(attempt).toMatchObject({ state: "recorded", id: original!.id });
        const label = quote ? original!.quotationNumber : customerName;
        await expect(reopened.getByRole("status").filter({ hasText: label }).first()).toBeVisible();
        expect(posts).toHaveLength(1);
        expect(await list()).toMatchObject([{ id: original!.id, total: 99900, customerId }]);
      } else {
        expect(attempt.state).toBe("missing");
        const alert = reopened.getByRole("alert").filter({ hasText: /99\.900/ });
        await expect(alert).toBeVisible();
        expect(posts).toHaveLength(1);
        expect(await list()).toEqual([]);
        sibling = await context.newPage();
        // Exercise both a normal tab and a suspended tab that missed the storage event.
        if (!quote) await sibling.addInitScript(() => {
          window.addEventListener("storage", event => event.stopImmediatePropagation());
        });
        await sibling.goto(dashboard);
        await expect(sibling.getByRole("button", { name: "Coba simpan lagi" })).toBeVisible();
        sibling.on("request", req => {
          if (req.url().endsWith(endpoint + "/creation-attempts/" + posts[0].clientRequestId)) siblingChecks.push(req.method());
        });
      }
      const next = committed ? await prepare(reopened, customerId) : reopened.getByRole("button", { name: "Coba simpan lagi" });
      const [saved] = await Promise.all([
        reopened.waitForResponse(r => r.request().method() === "POST" && r.url().endsWith(endpoint)),
        next.click(),
      ]);
      expect(saved.ok()).toBe(true);
      const result = (await saved.json()).data;
      expect(result).toMatchObject({ total: 99900, customerId, discountAmount: 10000, taxAmount: 9900 });
      expect(posts).toHaveLength(2);
      const rows = await list();
      if (committed) {
        expect(posts[1].clientRequestId).toBeTruthy();
        expect(posts[1].clientRequestId).not.toBe(posts[0].clientRequestId);
        expect(result.id).not.toBe(original!.id);
        if (quote) expect(result.quotationNumber).not.toBe(original!.quotationNumber);
        expect(rows).toHaveLength(2);
      } else {
        const label = quote ? result.quotationNumber : customerName;
        await expect(reopened.getByRole("status").filter({ hasText: label }).first()).toBeVisible();
        if (!quote) await sibling!.getByRole("button", { name: "Coba simpan lagi" }).click();
        await expect(sibling!.getByRole("status").filter({ hasText: label }).first()).toBeVisible();
        await expect(sibling!.getByRole("button", { name: "Coba simpan lagi" })).toHaveCount(0);
        expect(siblingChecks).toEqual(["GET"]);
        expect(posts).toHaveLength(2);
        expect(posts[1]).toEqual(posts[0]);
        expect(rows).toMatchObject([{ id: result.id, total: 99900, customerId }]);
      }
    });
  }
}
