import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { posRefundLabel } from './bank-records';

type Audit = { id: string; createdAt: Date; actorEmail: string; action: 'match' | 'correct'; changes: string | null };

function readDetails(changes: string | null): Record<string, unknown> {
  try {
    const value = changes && JSON.parse(changes);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

export async function bankHistory(tx: Prisma.TransactionClient, businessId: string, entryId: string, skip: number, take: number) {
  const entry = await tx.bankStatementEntry.findFirst({ where: { id: entryId, businessId }, select: { id: true } });
  if (!entry) throw new NotFoundException('Mutasi tidak ditemukan.');
  const total = await tx.auditLog.count({ where: { businessId, resource: 'bank-reconciliation', resourceId: entryId, action: { in: ['match', 'correct'] } } });
  // SQLite insertion order breaks timestamp ties, including legacy IDs and double-digit revisions.
  const audits = await tx.$queryRaw<Audit[]>`
    SELECT a.id, a.created_at AS createdAt, u.email AS actorEmail, a.action, a.changes
    FROM audit_logs a JOIN users u ON u.id = a.user_id
    WHERE a.business_id = ${businessId} AND a.resource = 'bank-reconciliation' AND a.resource_id = ${entryId}
      AND a.action IN ('match', 'correct')
    ORDER BY a.created_at DESC, a.rowid DESC LIMIT ${take} OFFSET ${skip}`;
  const events = audits.map(({ changes, ...event }) => ({ ...event, details: readDetails(changes) }));

  // Older audit records contain only invoice IDs. Resolve the visible numbers in one tenant-scoped query.
  const missingNumbers = new Set<string>();
  for (const { details } of events) {
    if (typeof details.invoiceId === 'string' && typeof details.invoiceNumber !== 'string') missingNumbers.add(details.invoiceId);
    if (typeof details.sourceInvoiceId === 'string' && typeof details.sourceInvoiceNumber !== 'string') missingNumbers.add(details.sourceInvoiceId);
  }
  const invoices = missingNumbers.size ? await tx.invoice.findMany({
    where: { businessId, customer: { businessId }, id: { in: [...missingNumbers] } }, select: { id: true, invoiceNumber: true },
  }) : [];
  const numbers = new Map(invoices.map(i => [i.id, i.invoiceNumber]));
  const numberFor = (snapshot: unknown, id: unknown) =>
    typeof snapshot === 'string' ? snapshot : typeof id === 'string' ? numbers.get(id) ?? null : null;

  const data = events.map(({ details, ...event }) => {
    const { mode, sourceReceiptEffect, targetReceiptEffect, createdPayment } = details;
    const isMatch = event.action === 'match';
    const pos = mode === 'linkPos' || mode === 'unlinkPos';
    const allocated = mode === 'allocate' || mode === 'reallocate' || mode === 'unallocate' ||
      mode === 'linkReceipts' || mode === 'unlinkReceipts';
    return {
      ...event,
      action: pos || allocated ? mode : isMatch ? 'match' : mode === 'move' || mode === 'unlink' || mode === 'relink' ? mode : 'correct',
      ...(pos && Array.isArray(details.posReceipts) && {
        posReceipts: details.posReceipts.filter(value => typeof value === 'string'),
        posFee: details.posFee, currencyMinorUnit: details.currencyMinorUnit,
      }),
      ...(pos && Array.isArray(details.posRefunds) && details.posRefunds.length > 0 && {
        posRefunds: details.posRefunds.flatMap(row => typeof row?.id === 'string' && typeof row.receiptNumber === 'string'
          ? [posRefundLabel(row.receiptNumber, row.id)] : []),
        posRefundTotal: details.posRefundTotal,
      }),
      ...(allocated && Array.isArray(details.lines) && { lines: details.lines.map(({ invoiceNumber, previousAmount, amount, receiptEffect, excess, previousExcess }) =>
        ({ invoiceNumber, previousAmount, amount, receiptEffect, ...(excess && { excess }), ...(previousExcess && { previousExcess }) })) }),
      ...(typeof details.excess === 'number' && { excess: details.excess, currencyMinorUnit: details.currencyMinorUnit }),
      ...(details.recordKind === 'posRefund' && { recordKind: 'posRefund' }),
      ...(typeof details.sourceRecordLabel === 'string' && { sourceRecordLabel: details.sourceRecordLabel }),
      ...(typeof details.recordLabel === 'string' && { targetRecordLabel: details.recordLabel }),
      sourceInvoiceNumber: isMatch ? null : numberFor(details.sourceInvoiceNumber, details.sourceInvoiceId),
      targetInvoiceNumber: numberFor(details.invoiceNumber, details.invoiceId),
      sourceReceiptEffect: !isMatch && (sourceReceiptEffect === 'cancel' || sourceReceiptEffect === 'cancelled' || sourceReceiptEffect === 'keep') ? sourceReceiptEffect : null,
      targetReceiptEffect: isMatch ? (createdPayment === true ? 'create' : createdPayment === false ? 'keep' : null)
        : targetReceiptEffect === 'create' || targetReceiptEffect === 'keep' ? targetReceiptEffect : null,
      reason: !isMatch && typeof details.reason === 'string' ? details.reason : null,
    };
  });
  return { total, data };
}
