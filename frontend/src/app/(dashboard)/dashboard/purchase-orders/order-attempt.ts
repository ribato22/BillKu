import { readSubmission } from "@/lib/submission-recovery";
import type { OrderAction } from "./order";

export function readAttempt(storageKey: string): OrderAction | null {
  try {
    const saved = readSubmission(storageKey);
    if (!saved) return null;
    const action = JSON.parse(saved);
    if (typeof action?.label !== "string" || (!action.body?.requestId && !action.status)) return null;
    if (action.status && (!action.orderId || !["sent", "cancelled"].includes(action.status) || action.body)) return null;
    if (!action.status && typeof action.body?.requestId !== "string") return null;
    if (action.orderId && !/^[a-z0-9_-]+$/i.test(action.orderId)) return null;
    if (action.receiptItemId && !/^\d+$/.test(action.receiptItemId)) return null;
    if (action.payment && (!action.orderId || !action.body?.requestId || action.status || action.receiptItemId)) return null;
    if (action.paymentId !== undefined && (!action.payment || !/^[a-z0-9_-]+$/i.test(action.paymentId))) return null;
    if (action.settlementId !== undefined && (!action.settleReturnId || !/^[a-z0-9_-]+$/i.test(action.settlementId))) return null;
    if (action.correctReturnId !== undefined) {
      if (!action.orderId || action.payment || action.status || action.receiptItemId || action.returnReceiptId || action.settleReturnId ||
        !/^[a-z0-9_-]+$/i.test(action.correctReturnId) || !Number.isSafeInteger(action.body.actualQty) || action.body.actualQty < 0 ||
        !action.body.expectedVersion || !action.body.reviewVersion || !action.body.reason) return null;
    }
    if (action.returnReceiptId !== undefined || action.settleReturnId !== undefined) {
      if (!action.orderId || !action.body?.requestId || action.payment || action.status || action.receiptItemId ||
        (action.returnReceiptId && action.settleReturnId) || !/^[a-z0-9_-]+$/i.test(action.returnReceiptId || action.settleReturnId || "")) return null;
    }
    return action;
  } catch { return null; }
}
