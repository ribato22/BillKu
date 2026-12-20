import { z } from "zod";
import { authService } from "@/lib/auth";
import { readSubmission } from "@/lib/submission-recovery";

const stock = z.int().min(0).max(2147483647);
const base = { requestId: z.uuidv4(), expectedStock: stock };
const reason = z.string().max(500);
const schema = z.strictObject({
  target: z.strictObject({
    id: z.string().regex(/^[a-z0-9_-]+$/i), name: z.string(), currentStock: stock, unit: z.string(),
  }),
  body: z.union([
    z.strictObject({ ...base, actualStock: stock, reason: reason.regex(/\S/) }),
    z.strictObject({ ...base, adjustment: z.int().min(-2147483647).max(2147483647).refine(n => n !== 0), reason: reason.optional() }),
  ]),
});

export type Change = z.infer<typeof schema>;
export type Target = Change["target"];

export function resultingStock({ body }: Change) {
  return "actualStock" in body ? body.actualStock : body.expectedStock + body.adjustment;
}

export function readPendingChange(storageKey: string): Change | null {
  try {
    const raw = readSubmission(storageKey);
    if (!raw) return null;
    const change: Change = JSON.parse(raw);
    if (!schema.safeParse(change).success || change.body.expectedStock !== change.target.currentStock ||
      !stock.safeParse(resultingStock(change)).success) return null;
    // Preserve the exact original key order for compare-and-clear in other tabs.
    return change;
  } catch { return null; }
}

export async function checkStock(change: Change): Promise<"saved" | "missing" | "deleted"> {
  const { target, body } = change;
  const path = "/products/" + encodeURIComponent(target.id) + "/stock-requests/" + encodeURIComponent(body.requestId);
  const response = await authService.fetchWithAuth(path, { method: "GET", cache: "no-store" });
  if (!response.ok) throw new Error("Stock status unavailable");
  const data = (await response.json())?.data;
  if (data?.productId !== target.id) throw new Error("Unexpected product");
  if (data.status === "missing" || data.status === "deleted") return data.status;
  // Compare the saved movement, since the live product may have changed again.
  const next = resultingStock(change);
  if (data.status === "saved" && data.kind === ("actualStock" in body ? "count" : "adjustment") &&
    data.previousStock === body.expectedStock && data.currentStock === next &&
    data.delta === next - body.expectedStock) return "saved";
  throw new Error("Unexpected stock movement");
}
