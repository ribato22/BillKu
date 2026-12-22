import { authService } from "@/lib/auth";
import { readSubmission } from "@/lib/submission-recovery";
import { endpoint, validReview, type Change, type Review, type Source, type Use } from "./balance";

export type Selection = { source: Source; kind: Use["kind"]; change?: Change };
export type BalanceAttempt = Selection & {
  review: Review;
  body: {
    requestId: string; reason: string; reviewVersion: string; confirmed?: boolean;
    action?: Change["action"]; kind?: Use["kind"]; date?: string; amount?: number;
    targetInvoiceId?: string; method?: string; cashAccountId?: string;
  };
};

// Keep only the fields needed to show the approved review if the last credit
// has been used up. Never cache a customer's history or links to receipts.
export function snapshot({ source, change, kind, review, body }: BalanceAttempt): BalanceAttempt {
  return {
    source: { ...source, targets: source.targets.filter(row => row.invoiceId === body.targetInvoiceId), history: [] },
    change: change && { action: change.action, original: {
      ...change.original, reason: "", actorName: "", receiptPublicId: null,
    } },
    kind, review, body,
  };
}

export function readBalanceAttempt(storageKey: string): BalanceAttempt | null {
  try {
    const saved = readSubmission(storageKey);
    if (!saved) return null;
    const attempt: BalanceAttempt = JSON.parse(saved);
    const { source, change, kind, review, body } = attempt;
    const validId = (id: string) => typeof id === "string" && /^[a-z0-9_-]+$/i.test(id);
    if (!validId(source.invoiceId) || !validId(body.requestId) || !/^[A-Z]{3}$/.test(source.currencyCode) ||
      !Number.isInteger(source.currencyMinorUnit) || source.currencyMinorUnit < 0 || source.currencyMinorUnit > 9 ||
      !Array.isArray(source.targets) || !["refund", "apply"].includes(kind) || typeof body.reason !== "string" ||
      body.reviewVersion !== review.reviewVersion || ((change || kind === "refund") && body.confirmed !== true)) return null;
    if (change ? !validId(change.original.id) || change.original.kind !== kind || change.action !== body.action ||
      !["correct", "cancel"].includes(change.action) : body.kind !== kind || !body.date) return null;
    if (change?.action !== "cancel" && (!Number.isSafeInteger(body.amount) || !(body.amount! > 0) ||
      (kind === "refund" ? !["cash", "transfer"].includes(body.method ?? "") : !validId(body.targetInvoiceId ?? "")))) return null;
    if (body.cashAccountId !== undefined && (kind !== "refund" || change?.action === "cancel" || !validId(body.cashAccountId))) return null;
    if (!validReview(review, source, body.amount ?? 0, body.targetInvoiceId ?? "", change?.original, body, true)) return null;
    return attempt;
  } catch { return null; }
}

export async function checkBalance({ source, change, body }: BalanceAttempt) {
  const query = new URLSearchParams({ sourceInvoiceId: source.invoiceId });
  if (change) query.set("useId", change.original.id);
  if (body.targetInvoiceId) query.set("targetInvoiceId", body.targetInvoiceId);
  const res = await authService.fetchWithAuth(endpoint + "/requests/" + encodeURIComponent(body.requestId) + "?" + query,
    { method: "GET", cache: "no-store" });
  if (!res.ok) throw new Error("Status unavailable");
  const { data } = await res.json();
  if (data?.status === "missing") return data;
  if ((data?.status === "saved" || data?.status === "deleted") && data.sourceInvoiceId === source.invoiceId) return data;
  throw new Error("Unrecognized balance request");
}
