import { z } from "zod";
import { authService } from "@/lib/auth";
import { readSubmission } from "@/lib/submission-recovery";
import type { Sale } from "./types";

const id = z.string().regex(/^[a-z0-9_-]+$/i);
const amount = z.int().nonnegative();
export const saleAttempt = z.object({
  sessionId: id,
  currencyCode: z.string().regex(/^[A-Z]{3}$/),
  currencyMinorUnit: z.int().min(0).max(20),
  total: amount,
  body: z.object({
    requestId: z.uuidv4(),
    paymentMethod: z.enum(["cash", "transfer", "qris", "debit_card", "credit_card", "ewallet"]),
    discount: amount, taxPercent: z.int().min(0).max(100),
    cashReceived: amount.optional(), cashAccountId: id.optional(),
    items: z.array(z.object({
      productId: id, productName: z.string().min(1).max(500),
      qty: z.int().positive().max(2147483647), unitPrice: amount,
    })).min(1).max(100),
  }),
});
export type Attempt = z.infer<typeof saleAttempt>;
export const saleKey = (scope: string) => "pos-sale:" + scope;

export function readSale(key: string) {
  const raw = readSubmission(key);
  return raw === null ? null : saleAttempt.parse(JSON.parse(raw));
}

export function confirmed(sale: Sale, item: Attempt) {
  if (!sale?.receiptNumber || !Array.isArray(sale.items) || sale.sessionId !== item.sessionId ||
      sale.currencyCode !== item.currencyCode || sale.currencyMinorUnit !== item.currencyMinorUnit ||
      (!sale.correctedAt && (String(sale.total) !== String(item.total) || sale.paymentMethod !== item.body.paymentMethod))) {
    throw Error("Unexpected receipt");
  }
  return { status: "saved", sale } as const;
}

export async function checkSale(item: Attempt) {
  const response = await authService.fetchWithAuth("/pos/requests/" + item.body.requestId, {
    method: "GET", cache: "no-store", signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw Error("Status unavailable");
  const { data } = await response.json();
  if (data?.status === "missing") return { status: "missing" } as const;
  if (data?.status !== "saved") throw Error("Unexpected status");
  return confirmed(data.sale, item);
}
