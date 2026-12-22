import { z } from "zod";
import { creditStatus, readCreditAttempt } from "@/components/credit-note-attempt";
import { checkReturn, readReturnAttempt, returnAttemptKey } from "@/components/return-attempt";
import { authService } from "@/lib/auth";
import { jakartaDay } from "@/lib/jakarta-date";
import { formatMoney } from "@/lib/money";
import { checkSubmission, readSubmission } from "@/lib/submission-recovery";
import { checkDelivery, readDelivery } from "../delivery-notes/delivery-attempt";
import { readAttempt as readExpense } from "../expenses/expense-attempt";
import { checkBalance, readBalanceAttempt } from "../payments/customer-balances/balance-attempt";
import { attemptKey, readAttempt as readPayment } from "../payments/payment-attempt";
import { checkCorrection, correctionKey, readCorrection } from "../payments/manual-correction-attempt";
import { checkSettlement, readSettlement, settlementKey } from "../payments/reconciliation/pos-attempt";
import { reviewKind } from "../payments/reconciliation/bank-action";
import { changeKey, checkImportAttempt, importKey, readImportAttempt } from "../payments/reconciliation/import-attempt";
import { checkSale, readSale, saleKey } from "../pos/sale-attempt";
import { orderPath, orderRequestPath, type OrderAction } from "../purchase-orders/order";
import { readAttempt as readPurchase } from "../purchase-orders/order-attempt";
import { readTransfer, transferEndpoint } from "../reports/transfer-attempt";
import { readCashCount, cashCountPath } from "../reports/cash-count-attempt";
import { checkClosing, readClosing } from "../reports/closing-attempt";
import { checkStock, readPendingChange, resultingStock } from "../stock/stock-attempt";

type ReviewStatus = "saved" | "changed" | "missing" | "deleted";

export type ReviewEntry = {
  id: string;
  kind: "payment" | "transfer" | "balance" | "expense" | "purchase" | "credit" | "delivery" | "return" |
    "stockCount" | "stockAdjustment" | "closeBooks" | "reopenBooks" | "paymentCorrection" | "posSale" | "posChange" | "posDrawer" | "posDrawerChange" |
    "posSettlement" | "posUnlink" | "physicalCash" | "bankImport" | "bankImportChange" | "bankImportMove" |
    "bankImportCancel" | ReturnType<typeof reviewKind>;
  href: string;
  date?: string;
  label?: string;
  check: () => Promise<ReviewStatus>;
};

function validId(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9_-]+$/i.test(value);
}

// A missing date must stay visible even when reviewing an earlier period.
function day(value: unknown) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(value)) return;
  const date = new Date(value);
  if (Number.isFinite(date.getTime())) return jakartaDay.format(date);
}

// Only expose document numbers, never the free-text labels used in forms.
function numberLabel(value: unknown) {
  if (typeof value === "string" && /^[a-z]{1,10}[-/]\d[\d/-]{0,39}$/i.test(value)) return value;
}

async function get(path: string) {
  const response = await authService.fetchWithAuth(path, { method: "GET", cache: "no-store" });
  if (!response.ok) throw new Error("Status unavailable");
  return (await response.json()).data;
}

async function checkPurchase(action: OrderAction): Promise<ReviewStatus> {
  if (!action.status) {
    const result = await checkSubmission(orderRequestPath(action));
    if (result.status === "saved" && (!result.orderId || (action.orderId && action.orderId !== result.orderId))) {
      throw new Error("Unexpected purchase");
    }
    return result.status;
  }

  // Older status changes have no request key. Inspect the order just like the purchase form.
  const response = await authService.fetchWithAuth(orderPath(action), { method: "GET", cache: "no-store" });
  if (response.status === 404) return "deleted";
  if (!response.ok) throw new Error("Status unavailable");
  const { data } = await response.json();
  if (data?.id !== action.orderId || !Array.isArray(data.history) ||
    !["draft", "sent", "received", "cancelled"].includes(data.status)) throw new Error("Unexpected purchase");
  if (data.status === action.status || (action.status === "sent" && data.status === "received")) return "saved";
  if (!data.history.length && (data.status === "draft" || data.status === "sent")) return "missing";
  return "changed";
}

// Keep only the identifiers needed to check the receipt. A pending correction
// can affect an earlier sale, so leave it undated for every month-end review.
const receiptChange = z.object({
  saleId: z.string().regex(/^[a-z0-9_-]+$/i), receiptNumber: z.string(),
  body: z.object({ requestId: z.uuidv4(), mode: z.enum(["correct", "void", "return", "reviseReturn", "cancelReturn"]) }),
});

function entryFor(key: string, scope: string, paymentScope: string): ReviewEntry | undefined {
  if (key === importKey(scope) || key === changeKey(scope)) {
    if (readSubmission(key) === null) return;
    const item = readImportAttempt(key);
    const csv = key === importKey(scope);
    // A batch can cross several periods. Keep every pending import visible
    // before closing, without exposing file contents or an owner's reason.
    return {
      id: key + ":" + (item?.body.requestId ?? "damaged"),
      kind: csv ? "bankImport" : item?.kind === "move" ? "bankImportMove" :
        item?.kind === "cancel" ? "bankImportCancel" : "bankImportChange",
      href: "/dashboard/payments/reconciliation?review=" + (csv ? "import" : "import-change"),
      check: async () => {
        if (!item) throw Error("Invalid import reference");
        return (await checkImportAttempt(key, item)).status;
      },
    };
  }
  if (key === settlementKey(scope)) {
    const raw = readSubmission(key);
    if (raw === null) return;
    const item = readSettlement(raw);
    // A single bank entry can include earlier receipts and refunds. Keep it in
    // the month-end review even when the bank entry is dated next month.
    return {
      id: key + ":" + (item && "action" in item ? item.localId : item?.body.requestId ?? "damaged"),
      kind: item && "action" in item ? reviewKind(item) : item && "reason" in item.body ? "posUnlink" : "posSettlement",
      href: "/dashboard/payments/reconciliation",
      label: item ? formatMoney(item.amount, item.currencyCode, item.currencyMinorUnit) : undefined,
      check: async () => {
        if (!item) throw Error("Invalid settlement reference");
        return checkSettlement(key, item);
      },
    };
  }
  if (key === "pos-drawer-change:" + scope) {
    const raw = readSubmission(key);
    if (!raw) return;
    const id = z.string().regex(/^[a-z0-9_-]{1,128}$/i);
    const { sessionId, movementId, body } = z.object({
      sessionId: id, movementId: id, body: z.object({ requestId: z.uuidv4() }),
    }).parse(JSON.parse(raw));
    return {
      id: key + ":" + body.requestId, kind: "posDrawerChange", href: "/dashboard/pos",
      check: async () => {
        const rows = await get("/pos/sessions/" + sessionId + "/drawer");
        if (!Array.isArray(rows)) throw new Error("Unexpected drawer history");
        const row = rows.find(item => item.sessionId === sessionId && item.id === movementId);
        if (!row) throw new Error("Movement unavailable");
        return row.history?.some((item: { requestId: string }) => item.requestId === body.requestId) ? "saved" : "missing";
      },
    };
  }
  if (key === "pos-drawer:" + scope) {
    const raw = readSubmission(key);
    if (!raw) return;
    const { sessionId, body } = z.object({
      sessionId: z.string().regex(/^[a-z0-9_-]+$/i), body: z.object({ requestId: z.uuidv4() }),
    }).parse(JSON.parse(raw));
    return {
      id: key + ":" + body.requestId, kind: "posDrawer", href: "/dashboard/pos",
      check: async () => {
        const rows = await get("/pos/sessions/" + sessionId + "/drawer");
        if (!Array.isArray(rows)) throw new Error("Unexpected drawer history");
        return rows.some(row => row.requestId === body.requestId && row.sessionId === sessionId) ? "saved" : "missing";
      },
    };
  }
  if (key === "pos-change:" + scope) {
    const raw = readSubmission(key);
    if (!raw) return;
    const { saleId, receiptNumber, body } = receiptChange.parse(JSON.parse(raw));
    return {
      id: key + ":" + body.requestId, kind: "posChange", href: "/dashboard/pos", label: numberLabel(receiptNumber),
      check: async () => {
        const detail = await get("/pos/transactions/" + saleId + "/adjustments");
        if (detail?.sale?.id !== saleId || !Array.isArray(detail.history)) throw new Error("Unexpected receipt");
        return detail.history.some((entry: { requestId: string }) => entry.requestId === body.requestId) ? "saved" : "missing";
      },
    };
  }
  if (key === saleKey(scope)) {
    const attempt = readSale(key);
    if (!attempt) return;
    return {
      id: key + ":" + attempt.body.requestId, kind: "posSale", href: "/dashboard/pos",
      label: formatMoney(attempt.total, attempt.currencyCode, attempt.currencyMinorUnit),
      check: async () => (await checkSale(attempt)).status,
    };
  }
  if (key === correctionKey(scope)) {
    const attempt = readCorrection(key);
    if (!attempt) return;
    return {
      id: key + ":" + attempt.body.requestId, kind: "paymentCorrection", href: "/dashboard/payments",
      // Both sides matter if a correction moves cash across month-end.
      date: [day(attempt.date), day(attempt.body.date)].filter(Boolean).sort()[0], label: numberLabel(attempt.sourceInvoiceNumber),
      check: async () => (await checkCorrection(attempt)).status,
    };
  }
  if (key === "monthly-close:" + scope) {
    const ref = readClosing(key);
    if (!ref) return;
    return {
      id: key + ":" + ref.requestId, kind: ref.action === "close" ? "closeBooks" : "reopenBooks",
      href: "/dashboard/reports/profit-loss?review=month", label: ref.month + " WIB",
      check: () => checkClosing(ref),
    };
  }
  if (key === "stock:" + scope) {
    const change = readPendingChange(key);
    if (!change) return;
    const { body } = change;
    const count = "actualStock" in body;
    // Stock movements get their posting time from the server, never the device.
    return {
      id: key + ":" + body.requestId, kind: count ? "stockCount" : "stockAdjustment",
      href: "/dashboard/stock", label: body.expectedStock + " → " + resultingStock(change),
      check: () => checkStock(change),
    };
  }
  if (key === "billku:expense-attempt:" + scope) {
    const expense = readExpense(key);
    if (!expense) return;
    return {
      id: key + ":" + expense.idempotencyKey, kind: "expense", href: "/dashboard/expenses",
      date: day(expense.form.date), label: formatMoney(expense.amount, expense.currencyCode),
      check: async () => {
        const data = await get("/expenses/requests/" + expense.idempotencyKey);
        if (data?.status === "saved" && data.expenseId) return "saved";
        if (data?.status === "missing" || data?.status === "deleted") return data.status;
        throw new Error("Unexpected expense");
      },
    };
  }
  if (key === "customer-balance:" + scope) {
    const balance = readBalanceAttempt(key);
    if (!balance) return;
    return {
      id: key + ":" + balance.body.requestId, kind: "balance", href: "/dashboard/payments/customer-balances",
      label: numberLabel(balance.source.invoiceNumber), date: day(balance.change?.original.date ?? balance.body.date),
      check: async () => (await checkBalance(balance)).status,
    };
  }
  if (key === "purchase:" + scope) {
    const action = readPurchase(key);
    if (!action || (action.orderId !== undefined && !validId(action.orderId)) ||
      (!action.status && !validId(action.body?.requestId))) return;
    return {
      id: key + ":" + (action.body?.requestId ?? action.orderId + ":" + action.status),
      kind: "purchase", href: "/dashboard/purchase-orders", date: day(action.body?.date ?? action.body?.orderDate),
      label: action.orderId ? numberLabel(action.label.split(" · ")[0]) : undefined,
      check: () => checkPurchase(action),
    };
  }
  if (key === "delivery:" + scope) {
    const attempt = readDelivery(key);
    if (!attempt) return;
    return {
      id: key + ":" + attempt.action + ":" + (attempt.action === "confirm" ? attempt.noteId : attempt.body.requestId),
      kind: "delivery", href: "/dashboard/delivery-notes", label: numberLabel(attempt.invoiceNumber),
      date: attempt.action === "create" ? day(attempt.body.deliveryDate) : undefined,
      check: () => checkDelivery(attempt),
    };
  }

  const suffix = key.slice(key.lastIndexOf(":") + 1);
  if (!validId(suffix)) return;
  if (key === "cash-count:opening-cash:" + scope + ":" + suffix && /^[A-Z]{3}$/.test(suffix)) {
    const count = readCashCount(key);
    if (!count) return;
    return {
      id: key + ":" + count.body.requestId, kind: "physicalCash", label: suffix,
      href: "/dashboard/reports/balance-sheet?currencyCode=" + suffix + "&review=cash-count",
      date: day(count.date),
      check: async () => (await checkSubmission(cashCountPath(count.accountId) + "/requests/" + count.body.requestId)).status,
    };
  }
  if (key === "transfer:opening-cash:" + scope + ":" + suffix && /^[A-Z]{3}$/.test(suffix)) {
    const attempt = readTransfer(key);
    if (!attempt || !validId(attempt.body.requestId)) return;
    const change = "transferId" in attempt ? attempt : null;
    if (change && (!validId(change.transferId) || change.review.currencyCode !== suffix ||
      !Array.isArray(change.review.accounts) || !["cancel", "correct"].includes(change.body.action))) return;
    if (!("transferId" in attempt) && (!validId(attempt.body.sourceId) || !validId(attempt.body.targetId) ||
      !Number.isSafeInteger(attempt.body.amount) || attempt.body.amount <= 0 || !day(attempt.body.date))) return;
    const path = transferEndpoint + (change ? "/" + change.transferId + "/correction" : "");
    return {
      id: key + ":" + attempt.body.requestId, kind: "transfer", label: suffix,
      href: "/dashboard/reports/balance-sheet?currencyCode=" + suffix + "&review=transfer",
      date: day("transferId" in attempt ? attempt.review.date : attempt.body.date),
      check: async () => (await checkSubmission(path + "/requests/" + attempt.body.requestId)).status,
    };
  }
  if (key === attemptKey(paymentScope, suffix)) {
    const attempt = readPayment(paymentScope, suffix);
    if (!attempt) return;
    return {
      id: key + ":" + attempt.key, kind: "payment", href: "/dashboard/payments/new?invoiceId=" + suffix,
      date: day(attempt.fields?.date), label: numberLabel(attempt.fields?.invoiceNumber),
      check: async () => {
        const data = await get("/invoices/" + suffix + "/payments/attempts/" + attempt.key);
        if (data?.state === "cancelled") return "deleted";
        if (data?.state === "missing") return "missing";
        const payment = data?.payment;
        if (data?.state === "recorded" && payment?.id && payment.invoiceId === suffix && Number.isSafeInteger(payment.amount)) {
          return "saved";
        }
        throw new Error("Unexpected payment");
      },
    };
  }
  const href = "/dashboard/invoices/" + suffix;
  if (key === "credit-note:" + scope + ":" + suffix) {
    const attempt = readCreditAttempt(key, suffix);
    if (!attempt) return;
    const ref = attempt.action === "create" ? attempt.body.requestId : attempt.noteId;
    if (!validId(ref)) return;
    return {
      id: key + ":" + attempt.action + ":" + ref, kind: "credit", href,
      date: attempt.action === "create" ? day(attempt.body.issueDate) : undefined,
      label: attempt.action !== "create" ? numberLabel(attempt.number) : undefined,
      check: () => creditStatus(attempt, suffix),
    };
  }
  if (key === "invoice-return:" + scope + ":" + suffix) {
    const attempt = readReturnAttempt(key, suffix);
    if (!attempt) return;
    return {
      id: key + ":" + attempt.requestId, kind: "return", href,
      check: async () => (await checkReturn(attempt, suffix)).status,
    };
  }
}

export function reviewEntries(businessId: string, userId: string): ReviewEntry[] {
  if (!validId(businessId) || !validId(userId) || typeof window === "undefined") return [];
  const scope = businessId + ":" + userId;
  const paymentScope = userId + ":" + businessId;
  const keys = new Set<string>();
  try {
    if (authService.getCacheScope() !== businessId) return [];
    for (const key of Object.keys(localStorage)) keys.add(key);
  } catch { return []; }
  try {
    for (const key of Object.keys(sessionStorage)) {
      // Normalize old owner-only tab keys. The original readers give a newer
      // local submission precedence without migrating or deleting anything.
      const id = key.slice(key.lastIndexOf(":") + 1);
      if (key === "billku:payment-attempt:" + businessId + ":" + id) keys.add(attemptKey(paymentScope, id));
      else if (key === "invoice-return:" + businessId + ":" + id) keys.add(returnAttemptKey(businessId, userId, id));
      else keys.add(key);
    }
  } catch { /* Shared submissions are still available. */ }

  const rows: ReviewEntry[] = [];
  for (const key of keys) {
    try {
      const entry = entryFor(key, scope, paymentScope);
      if (entry) rows.push(entry);
    } catch { /* Skip a damaged reference without hiding the others. */ }
  }
  return rows.sort((a, b) => (a.date ?? "").localeCompare(b.date ?? "") || a.id.localeCompare(b.id));
}
