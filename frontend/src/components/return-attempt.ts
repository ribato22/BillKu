import { authService } from "@/lib/auth";
import { readSubmission, retainSubmission } from "@/lib/submission-recovery";
import type { ReturnSubmission } from "./invoice-return-form";

export function returnAttemptKey(businessId: string, userId: string, invoiceId: string) {
  return ["invoice-return", businessId, userId, invoiceId].join(":");
}

function validId(id: unknown) {
  return typeof id === "string" && /^[a-z0-9_-]+$/i.test(id);
}

function parseAttempt(raw: string | null): ReturnSubmission | null {
  if (!raw) return null;
  try {
    const value: ReturnSubmission = JSON.parse(raw);
    if (!validId(value?.requestId) || !/^[a-f0-9]{64}$/i.test(value.expectedVersion) ||
      typeof value.reason !== "string" || !value.reason.trim() ||
      (value.refundMethod !== undefined && !["cash", "transfer", "ewallet", "qris", "other"].includes(value.refundMethod)) ||
      (value.cashAccountId !== undefined && !validId(value.cashAccountId)) ||
      !Array.isArray(value.items) || !value.items.every(item => validId(item?.invoiceItemId) &&
        Number.isFinite(item.qty) && item.qty > 0 && typeof item.restock === "boolean")) return null;
    if (value.revisionId !== undefined) {
      return validId(value.revisionId) && Number.isSafeInteger(value.confirmedRefundDelta) &&
        value.confirmedRefundAmount === undefined ? value : null;
    }
    return value.items.length && Number.isSafeInteger(value.confirmedRefundAmount) &&
      value.confirmedRefundAmount >= 0 && value.confirmedRefundDelta === undefined ? value : null;
  } catch { return null; }
}

// The owner-only form used to keep attempts under the business alone in this tab.
function legacyAttempt(key: string, invoiceId: string) {
  const [prefix, business, user, invoice] = key.split(":");
  if (prefix !== "invoice-return" || !user || invoice !== invoiceId || authService.getCacheScope() !== business) return null;
  const legacyKey = ["invoice-return", business, invoiceId].join(":");
  try {
    const raw = sessionStorage.getItem(legacyKey);
    const attempt = parseAttempt(raw);
    return attempt ? { legacyKey, raw, attempt } : null;
  } catch { return null; }
}

export function readReturnAttempt(key: string, invoiceId: string): ReturnSubmission | null {
  if (!key.endsWith(":" + invoiceId)) return null;
  const raw = readSubmission(key);
  return raw === null ? legacyAttempt(key, invoiceId)?.attempt ?? null : parseAttempt(raw);
}

export function migrateReturnAttempt(key: string, invoiceId: string) {
  const previous = legacyAttempt(key, invoiceId);
  if (!previous) return;
  const mode = readSubmission(key) === null ? "new" : "resume";
  if (retainSubmission(key, previous.attempt, mode)) {
    try {
      if (sessionStorage.getItem(previous.legacyKey) === previous.raw) sessionStorage.removeItem(previous.legacyKey);
    } catch { /* A later visit can finish migrating this tab. */ }
  }
}

type ReturnStatus = { invoiceId: string } & (
  { status: "saved"; returnNumber: string } | { status: "missing" | "changed"; returnNumber?: never }
);

export async function checkReturn(attempt: ReturnSubmission, invoiceId: string): Promise<ReturnStatus> {
  const path = "/invoices/" + encodeURIComponent(invoiceId) + "/returns/requests/" + encodeURIComponent(attempt.requestId);
  const query = attempt.revisionId ? "?revisionId=" + encodeURIComponent(attempt.revisionId) : "";
  const response = await authService.fetchWithAuth(path + query, { method: "GET", cache: "no-store" });
  if (!response.ok) throw new Error("Status unavailable");
  const data = (await response.json())?.data;
  if (data?.invoiceId === invoiceId) {
    if (data.status === "missing" || data.status === "changed") return { invoiceId, status: data.status };
    if (data.status === "saved" && typeof data.returnNumber === "string" && data.returnNumber.trim()) {
      return { invoiceId, status: "saved", returnNumber: data.returnNumber };
    }
  }
  throw new Error("Unknown return status");
}
