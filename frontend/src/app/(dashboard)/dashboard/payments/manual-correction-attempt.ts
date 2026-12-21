import { z } from "zod";
import { authService } from "@/lib/auth";
import { readSubmission } from "@/lib/submission-recovery";

const id = z.string().regex(/^[a-z0-9_-]{1,128}$/i);
export const paymentMethods = ["cash", "transfer", "ewallet", "qris", "other"] as const;
const method = z.enum(paymentMethods);
export const correctionAttempt = z.object({
  sourceInvoiceId: id, sourceInvoiceNumber: z.string(), targetInvoiceNumber: z.string(),
  paymentId: id, date: z.string().min(10),
  currencyCode: z.string().regex(/^[A-Z]{3}$/), currencyMinorUnit: z.int().min(0).max(9),
  body: z.object({
    targetInvoiceId: id, amount: z.int().positive(), reviewVersion: z.string().regex(/^[a-f0-9]{64}$/),
    reason: z.string().trim().min(1).max(500), requestId: z.uuidv4(),
    date: z.iso.date().optional(), method: method.optional(), cashAccountId: id.nullable().optional(),
  }),
  // Retain the reviewed destination for display only. The API revalidates the version on retry.
  destination: z.object({ date: z.iso.date(), method, account: z.string().nullable() }).optional(),
});
export type ManualCorrectionAttempt = z.infer<typeof correctionAttempt>;
export const correctionKey = (scope: string) => "payment-correction:" + scope;
export const correctionPath = (item: ManualCorrectionAttempt) =>
  "/invoices/" + item.sourceInvoiceId + "/payments/" + item.paymentId + "/correction";

export function readCorrection(key: string) {
  const raw = readSubmission(key);
  if (raw === null) return null;
  return correctionAttempt.parse(JSON.parse(raw));
}

const saved = z.object({
  status: z.literal("saved"), invoiceId: id, paymentId: id, invoiceNumber: z.string(),
  receiptPublicId: z.string().regex(/^[a-f0-9]{32}$/).nullable(), receiptNumber: z.string(),
});
const outcome = z.discriminatedUnion("status", [
  saved, z.object({ status: z.literal("deleted") }), z.object({ status: z.literal("missing") }),
]);
export type CorrectionResult = z.infer<typeof outcome>;

export function readResult(value: unknown, item: ManualCorrectionAttempt) {
  const result = outcome.parse(value);
  if (result.status === "saved" && result.invoiceId !== item.body.targetInvoiceId) throw Error("Unexpected replacement");
  return result;
}

export async function checkCorrection(item: ManualCorrectionAttempt, signal?: AbortSignal) {
  const response = await authService.fetchWithAuth(correctionPath(item) + "/requests/" + item.body.requestId, {
    method: "GET", cache: "no-store", signal,
  });
  if (!response.ok) throw Error("Status unavailable");
  return readResult((await response.json()).data, item);
}
