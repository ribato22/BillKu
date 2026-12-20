import { expect, test, type Page } from "@playwright/test";

test.use({ viewport: { width: 360, height: 740 }, isMobile: true });

const offer = {
  quotationNumber: "QT-RESUME", businessName: "Studio", customerName: "Toko", validUntil: "2099-12-31",
  currencyCode: "IDR", currencyMinorUnit: 0, total: "150000", notes: null,
  items: [{ description: "Foto", qty: "1", unitPrice: "150000", total: "150000" }],
  state: "open", decision: null, decidedAt: null,
};

async function resume(page: Page) {
  await page.evaluate(() => {
    for (const state of ["hidden", "visible"]) {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
      document.dispatchEvent(new Event("visibilitychange"));
    }
  });
}

for (const scenario of ["archived", "revoked", "unchanged", "interrupted"] as const) {
  test("quote recheck avoids stale decisions and duplicate opens (" + scenario + ")", async ({ page, baseURL }) => {
    await page.context().addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
    let current = false;
    let opens = 0;
    const events: string[] = [];
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/api/v1/quotation-approvals/**", async route => {
      const req = route.request();
      if (req.url().endsWith("/opened")) {
        opens++;
        return route.fulfill({ status: 204 });
      }
      if (req.method() === "POST") {
        events.push(req.postDataJSON().decision);
        return route.fulfill({ json: { data: { ...offer, state: "accepted", decision: "accepted" } } });
      }
      if (!current) return route.fulfill({ json: { data: offer } });
      events.push("read");
      if (scenario === "revoked") return route.fulfill({ status: 404, json: {} });
      if (scenario === "interrupted" && events.length === 1) await hold;
      const state = scenario === "archived" ? "archived" : scenario === "interrupted" && events.length > 1 ? "expired" : "open";
      return route.fulfill({ json: { data: { ...offer, state } } });
    });
    await page.goto("/q/quote-test");
    await page.getByRole("button", { name: "Setujui penawaran" }).click();
    const confirm = page.getByRole("button", { name: "Konfirmasi keputusan" });
    await expect(confirm).toBeVisible();
    await expect.poll(() => opens).toBe(1);
    current = true;
    try {
      if (scenario !== "revoked") await confirm.click();
      if (scenario === "interrupted") await expect.poll(() => events).toEqual(["read"]);
      if (scenario === "revoked" || scenario === "interrupted") await resume(page);
      const message = {
        archived: /Arsip versi sebelumnya/, revoked: /Tautan penawaran tidak tersedia/,
        unchanged: /Penawaran disetujui/, interrupted: /Masa berlaku penawaran sudah berakhir/,
      }[scenario];
      await expect(page.getByText(message)).toBeVisible({ timeout: 5000 });
    } finally { release(); }
    await expect(confirm).toHaveCount(0);
    expect(events).toEqual(scenario === "unchanged" ? ["read", "accepted"] : scenario === "interrupted" ? ["read", "read"] : ["read"]);
    expect(opens).toBe(1);
  });
}
