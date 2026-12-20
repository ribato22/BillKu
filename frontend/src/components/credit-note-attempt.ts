import { authService } from "@/lib/auth";
import { readSubmission } from "@/lib/submission-recovery";

type CreditDraft = {
  requestId: string; customerId: string; invoiceId: string; currencyCode: string; issueDate: string;
  reason: string; items: [{ qty: 1; description: string; unitPrice: number }];
};

export type CreditAttempt =
  | { action: "create"; body: CreditDraft }
  | { action: "apply" | "reverse"; noteId: string; number: string; amount: number };

export function readCreditAttempt(storageKey: string, invoiceId: string): CreditAttempt | null {
  try {
    const raw = readSubmission(storageKey);
    if (!raw) return null;
    const attempt: CreditAttempt = JSON.parse(raw);
    if (attempt.action === "create") {
      const body = attempt.body;
      if (body.invoiceId !== invoiceId || !body.requestId || !/^[a-z0-9-]+$/i.test(body.requestId) ||
        !/^[A-Z]{3}$/.test(body.currencyCode) || typeof body.reason !== "string" ||
        body.items.length !== 1 || body.items[0].qty !== 1 || body.items[0].description !== body.reason ||
        !Number.isSafeInteger(body.items[0].unitPrice) || body.items[0].unitPrice <= 0) return null;
    } else if (!["apply", "reverse"].includes(attempt.action) || !attempt.noteId || !/^[a-z0-9_-]+$/i.test(attempt.noteId) ||
      typeof attempt.number !== "string" || !Number.isSafeInteger(attempt.amount) || attempt.amount <= 0) return null;
    return attempt;
  } catch { return null; }
}

export async function creditStatus(attempt: CreditAttempt, invoiceId: string) {
  const path = attempt.action === "create"
    ? "/credit-notes/requests/" + encodeURIComponent(attempt.body.requestId) + "?invoiceId=" + encodeURIComponent(invoiceId)
    : "/credit-notes/" + encodeURIComponent(attempt.noteId);
  const response = await authService.fetchWithAuth(path, { method: "GET", cache: "no-store" });
  const { data, message } = await response.json();
  if (attempt.action !== "create" && response.status === 404 && message === "Credit Note not found") return "deleted";
  if (!response.ok || !data || (data.invoiceId && data.invoiceId !== invoiceId)) throw new Error("Status unavailable");
  if (attempt.action === "create") {
    if (data.status === "saved" || data.status === "deleted" || data.status === "missing") return data.status;
  } else if (data.id === attempt.noteId && data.invoiceId === invoiceId && data.creditNoteNumber === attempt.number &&
    Number(data.total) === attempt.amount) {
    // A cancelled note can never be applied again, even when the original
    // application succeeded before the connection was lost.
    if (data.status === "cancelled") return attempt.action === "reverse" ? "saved" : "deleted";
    if (data.status === "applied") return attempt.action === "apply" ? "saved" : "missing";
    if (attempt.action === "apply" && ["draft", "issued"].includes(data.status)) return "missing";
  }
  throw new Error("Unexpected credit note");
}

export async function sendCredit(attempt: CreditAttempt, invoiceId: string) {
  if (attempt.action === "create") return authService.fetchWithAuth("/credit-notes", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(attempt.body),
  });
  const path = "/credit-notes/" + encodeURIComponent(attempt.noteId);
  if (attempt.action === "apply") return authService.fetchWithAuth(path + "/apply/" + encodeURIComponent(invoiceId), { method: "POST" });
  return authService.fetchWithAuth(path, {
    method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ status: "cancelled" }),
  });
}
