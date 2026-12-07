import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

test("retrying Generate after losing the response keeps one January draft on mobile", async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: "NEXT_LOCALE", value: "id", url: baseURL! }]);
  await page.setViewportSize({ width: 390, height: 844 });
  const account = await page.request.post("/api/v1/auth/register", { data: {
    email: randomUUID() + "@example.test", password: "BillKu-recurring-test", businessName: "Usaha Bulanan",
  } });
  expect(account.ok()).toBe(true);
  const headers = { Authorization: "Bearer " + (await account.json()).data.accessToken };
  const customer = await page.request.post("/api/v1/customers", { headers, data: { name: "Pelanggan Bulanan" } });
  expect(customer.ok()).toBe(true);
  const template = await page.request.post("/api/v1/recurring-invoices", { headers, data: {
    customerId: (await customer.json()).data.id, frequency: "monthly", nextDueDate: "2099-01-31",
    items: [{ description: "Langganan bulanan", qty: 1, unitPrice: 75000 }],
  } });
  expect(template.ok()).toBe(true);
  const templatePath = "/api/v1/recurring-invoices/" + (await template.json()).data.id;
  const generatePath = templatePath + "/generate";
  await page.goto("/dashboard/recurring");
  const generate = page.getByRole("button", { name: "Generate", exact: true });
  let firstId: string | undefined;
  await page.route("**" + generatePath, async route => {
    const committed = await route.fetch();
    expect(committed.ok()).toBe(true);
    firstId = (await committed.json()).data.id;
    await committed.dispose();
    await route.abort("connectionreset");
  }, { times: 1 });
  await generate.click();
  await expect(page.getByText("Gagal generate invoice")).toBeVisible();
  expect(firstId).toBeTruthy();
  await generate.click();
  await expect(page.getByText("Invoice berhasil digenerate!")).toBeVisible();
  await expect(page.getByText("Gagal generate invoice")).toHaveCount(0);
  const refreshed = await page.request.get(templatePath, { headers });
  expect((await refreshed.json()).data.nextDueDate.slice(0, 10)).toBe("2099-02-28");
  const list = await page.request.get("/api/v1/invoices", { headers });
  expect((await list.json()).data).toEqual([expect.objectContaining({ id: firstId, status: "draft", total: 75000 })]);
});
