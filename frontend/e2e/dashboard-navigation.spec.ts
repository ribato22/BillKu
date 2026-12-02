import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

const password = "BillKu-sidebar-test";

async function registerOwner(page: Page) {
  const response = await page.request.post("/api/v1/auth/register", {
    data: { email: randomUUID() + "@example.test", password, businessName: "Studio Arunika" },
  });
  expect(response.ok()).toBe(true);
  return (await response.json()).data.accessToken as string;
}

test("owners can reach every section without seeing the entire menu on entry", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  await registerOwner(page);
  await page.goto("/dashboard");
  const nav = page.getByRole("navigation", { name: "Menu Utama" });
  await expect(nav.getByRole("link")).toHaveText(["Ringkasan", "Faktur", "Pelanggan", "Pembayaran"]);
  await expect(nav.getByRole("link", { name: "Ringkasan" })).toHaveAttribute("aria-current", "page");

  const sections = [
    { name: "Penjualan", path: "/dashboard/quotations" },
    { name: "Operasional", path: "/dashboard/stock" },
    { name: "Laporan", path: "/dashboard/reports/balance-sheet" },
    { name: "Pengaturan", path: "/dashboard/settings/tax" },
  ];
  for (const section of sections) {
    const toggle = nav.getByRole("button", { name: section.name, exact: true });
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await toggle.focus();
    await toggle.press("Enter");
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(nav.getByRole("button", { expanded: true })).toHaveCount(1);
    await expect(nav.locator(`a[href="${section.path}"]`)).toBeVisible();
    const names = await nav.getByRole("link").allTextContents();
    expect(new Set(names).size).toBe(names.length);
  }
  const search = page.getByRole("searchbox", { name: "Cari menu" });
  await search.fill("wHaTsApP");
  const result = nav.getByRole("link", { name: /WhatsApp/i });
  await expect(result).toHaveAttribute("href", "/dashboard/settings/whatsapp");
  await result.click();
  await expect(page).toHaveURL(/\/dashboard\/settings\/whatsapp$/);
  await expect(nav.getByRole("button", { name: "Pengaturan" })).toHaveAttribute("aria-expanded", "true");
  await expect(nav.getByRole("link", { name: /WhatsApp/i })).toHaveAttribute("aria-current", "page");
  await expect(search).toHaveValue("");
});

test("the most specific destination stays highlighted on English deep links", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "en", url: baseURL! }]);
  await registerOwner(page);
  await page.goto("/dashboard/invoices/new");
  const nav = page.getByRole("navigation", { name: "Main Menu" });
  await expect(nav.getByRole("link", { name: "Invoices" })).toHaveAttribute("aria-current", "location");
  await page.getByRole("searchbox", { name: "Search menu" }).fill("reconciliation");
  await nav.getByRole("link", { name: /reconciliation/i }).click();
  await expect(page).toHaveURL(/\/dashboard\/payments\/reconciliation$/);
  await page.reload();
  await expect(nav.getByRole("button", { name: "Operations" })).toHaveAttribute("aria-expanded", "true");
  await expect(nav.locator("[aria-current]")).toHaveCount(1);
  await expect(nav.getByRole("link", { name: /reconciliation/i })).toHaveAttribute("aria-current", "page");

  await page.setViewportSize({ width: 800, height: 550 });
  await page.goto("/dashboard/audit-logs");
  await expect(nav.getByRole("link", { name: "Audit Logs" })).toBeInViewport({ ratio: 0.99 });
  const search = page.getByRole("searchbox", { name: "Search menu" });
  await search.focus();
  await search.press("Control+b");
  await expect(page.getByRole("button", { name: "Toggle menu" })).toBeFocused();
});

test("a phone user can search, recover from no matches, and follow a menu item", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  await page.setViewportSize({ width: 360, height: 800 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await registerOwner(page);
  await page.goto("/dashboard");
  const menu = page.getByRole("button", { name: "Buka atau tutup menu" });
  await menu.click();
  const drawer = page.getByRole("dialog");
  const search = drawer.getByRole("searchbox", { name: "Cari menu" });
  await search.fill("zyx123abc");
  await expect(drawer.getByRole("status")).toContainText(/tidak ditemukan/i);
  await drawer.getByRole("button", { name: "Hapus pencarian" }).click();
  await expect(search).toBeFocused();
  await search.fill("saldo");
  await search.press("Escape");
  await expect(drawer).toBeVisible();
  await expect(search).toHaveValue("");
  await search.fill("laba");
  await drawer.getByRole("link", { name: "Laba Rugi" }).click();
  await expect(page).toHaveURL(/\/dashboard\/reports\/profit-loss$/);
  await expect(drawer).toBeHidden();
  await expect(menu).toBeFocused();
  await menu.click();
  await expect(drawer.getByRole("link", { name: "Laba Rugi" })).toHaveAttribute("aria-current", "page");
  await drawer.getByRole("button", { name: "Tutup menu" }).click();
  await expect(drawer).toBeHidden();
  await expect(menu).toBeFocused();
});

for (const role of ["staff", "admin"] as const) {
  test(`${role} gets a flat menu with only authorized destinations`, async ({ page }) => {
    const ownerToken = await registerOwner(page);
    const email = randomUUID() + "@example.test";
    const invite = await page.request.post("/api/v1/team/invite", {
      headers: { Authorization: "Bearer " + ownerToken }, data: { email, role },
    });
    expect(invite.ok()).toBe(true);
    const invitePath = (await invite.json()).data.invitePath as string;
    const token = new URLSearchParams(invitePath.split("#")[1]).get("token");
    const accepted = await page.request.post("/api/v1/auth/accept-invite", { data: { email, password, token } });
    expect(accepted.ok()).toBe(true);
    await page.goto("/dashboard");
    await expect(page).toHaveURL(/\/dashboard\/invoices$/);
    const nav = page.getByRole("navigation", { name: /menu utama|main menu/i });
    await expect(nav.locator('a[href="/dashboard/invoices"]')).toHaveAttribute("aria-current", "page");
    await expect(nav.getByRole("button")).toHaveCount(0);
    await expect(page.getByRole("searchbox", { name: /cari menu|search menu/i })).toHaveCount(0);
    const destinations = await nav.getByRole("link").evaluateAll(links => links.map(link => link.getAttribute("href")).sort());
    const allowed = ["/dashboard/invoices", "/dashboard/customers", "/dashboard/products"];
    if (role === "admin") allowed.push("/dashboard/team");
    expect(destinations).toEqual(allowed.sort());
  });
}
