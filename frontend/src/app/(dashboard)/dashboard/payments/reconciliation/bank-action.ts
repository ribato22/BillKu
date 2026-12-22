import { z } from "zod";
import type { BankEntry } from "./reconciliation";

const id = z.string().regex(/^[a-z0-9_-]{1,128}$/i);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const reason = z.string().trim().min(1).max(500);
const amount = z.int().positive();
const common = z.strictObject({ expectedVersion: z.string().regex(/^\d{1,10}\.[a-f0-9]{64}$/) });
const reviewed = common.extend({ reviewVersion: digest });
const invoice = common.extend({
  invoiceId: id, paymentId: id.optional(), nearbyVersion: digest.optional(), sourceVersion: digest.optional(),
  saveExcess: z.literal(true).optional(), expectedRemaining: amount.optional(),
});
const metadata = z.strictObject({
  entryId: id, date: z.iso.date(), amount, localId: z.uuidv4(),
  currencyCode: z.string().regex(/^[A-Z]{3}$/), currencyMinorUnit: z.int().min(0).max(9),
});

// Only restore supported operations and their original fields. Never use a
// stored URL, nor persist customer names, receipt links or account details.
export const bankAction = z.discriminatedUnion("action", [
  metadata.extend({ action: z.literal("confirm"), body: invoice.extend({ reviewVersion: digest.optional() }) }),
  metadata.extend({ action: z.literal("correction"), body: invoice.extend({
    invoiceId: id.optional(), mode: z.enum(["move", "unlink", "relink"]), reason, reviewVersion: digest,
  }) }),
  metadata.extend({ action: z.literal("allocations"), body: reviewed.extend({
    allocations: z.array(z.strictObject({ invoiceId: id, amount })).max(20).refine(rows =>
      rows.length !== 1 && new Set(rows.map(row => row.invoiceId)).size === rows.length),
    excessInvoiceId: id.optional(), sourceVersion: digest.optional(), reason: reason.optional(),
  }) }),
  metadata.extend({ action: z.literal("receipts"), body: reviewed.extend({
    paymentIds: z.array(id).max(20).refine(ids => ids.length !== 1 && new Set(ids).size === ids.length),
    reason: reason.optional(),
  }) }),
  metadata.extend({ action: z.literal("expense"), body: reviewed.extend({
    requestId: z.uuidv4(), description: z.string().trim().min(1).max(250),
    categoryType: z.enum(["operational", "material", "salary", "utilities", "marketing", "other"]),
    acceptWarnings: z.boolean(), separateExpense: z.literal(true).optional(),
  }) }),
  metadata.extend({ action: z.literal("record"), body: common.extend({
    id, kind: z.enum(["expense", "supplierPayment", "supplierRefund", "customerRefund", "posRefund"]),
  }) }),
  metadata.extend({ action: z.literal("unlink-record"), body: common.extend({ reason }) }),
]);

export type BankAction = z.infer<typeof bankAction>;

export function confirmedAction(item: BankAction, row: BankEntry) {
  const removed = row.status === "unmatched" && row.recordKind === null && row.recordId === null;
  const matched = row.status === "matched";
  switch (item.action) {
    case "expense": return matched && row.recordKind === "expense" && !!row.recordId;
    case "record": return matched && row.recordKind === item.body.kind && row.recordId === item.body.id;
    case "unlink-record": return removed;
    case "allocations": return item.body.allocations.length === 0 ? removed :
      matched && row.allocations?.length === item.body.allocations.length &&
      item.body.allocations.every(line => row.allocations?.some(a => a.invoiceId === line.invoiceId));
    case "receipts": return item.body.paymentIds.length === 0 ? removed :
      matched && row.recordKind === "receipts" && row.allocations?.length === item.body.paymentIds.length;
    case "correction": return item.body.mode === "unlink" ? removed : matched && row.invoiceId === item.body.invoiceId;
    case "confirm": return matched && row.invoiceId === item.body.invoiceId;
  }
}

export function reviewKind(item: BankAction) {
  switch (item.action) {
    case "expense": return "bankExpense";
    case "allocations": return item.body.allocations.length ? "bankSplit" : "bankSplitCancel";
    case "receipts": return item.body.paymentIds.length ? "bankReceipts" : "bankReceiptsUnlink";
    case "correction": return "bankCorrection";
    case "confirm": return "bankMatch";
    case "record": return "bankRecord";
    case "unlink-record": return "bankRecordUnlink";
  }
}
