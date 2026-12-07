import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

test.use({ timezoneId: "America/Los_Angeles" });

test("profit and loss shows the applied Jakarta period on a phone outside WIB", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  await page.setViewportSize({ width: 390, height: 800 });
  const signup = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", businessName: "Uji Kalender", password: "Calendar-test-password",
  } });
  expect(signup.ok()).toBe(true);
  await page.clock.setFixedTime(new Date("2025-02-28T17:00:00Z"));
  await page.goto("/dashboard/reports/profit-loss");
  const from = page.getByLabel("Tanggal Mulai"), to = page.getByLabel("Tanggal Akhir");
  await expect(from).toHaveValue("2025-02-01");
  await expect(to).toHaveValue("2025-03-01");
  const period = page.getByText(/^Periode:.*\(WIB\)$/);
  await expect(period).toContainText("1/2/2025 – 1/3/2025");
  await from.fill("2025-03-01");
  await expect(period).toContainText("1/2/2025 – 1/3/2025");
  await page.getByRole("button", { name: "Buat Laporan" }).click();
  await expect(period).toContainText("1/3/2025 – 1/3/2025");
});
