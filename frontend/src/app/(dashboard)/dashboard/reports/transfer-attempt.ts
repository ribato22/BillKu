import { readSubmission } from "@/lib/submission-recovery";
import type { ChangeAttempt } from "./transfer-change";
import type { StatementDates, Transfer } from "./transfer-fields";

export const transferEndpoint = "/reports/internal-transfers";
export type Pair = { outgoingId: string; incomingId: string; existingId?: string; pairVersion: string };
export type References = StatementDates & { outgoingReference: string; incomingReference: string };
export type NewTransfer = {
  body: Transfer & Partial<Pair> & { requestId: string; sourceVersion?: string };
  references?: References;
};
export type TransferAttempt = NewTransfer | ChangeAttempt;

export function readTransfer(key: string): TransferAttempt | null {
  try {
    const item = JSON.parse(readSubmission(key) ?? "null");
    if (!item?.body?.requestId) return null;
    if (item.transferId && (!item.review?.accounts?.length || item.body.reviewVersion !== item.review.reviewVersion)) return null;
    return item;
  } catch { return null; }
}
