import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { isUUID } from 'class-validator';
import type { CurrentUserData } from '../auth/decorators';
import { isPeriodClosed } from '../common/period-lock';
import { PrismaService } from '../prisma/prisma.service';
import { bankOwner } from './bank-imports';
import { digest, type EntryWithReceipt, entryVersion, inInvoiceUnits, matchAuditId, rowView, withReceipt } from './bank-match';
import { posReceipts, settlementBank, type QrisDates } from './bank-pos';
import { maxQrisReceipts } from './bank-pos.dto';
import type { PosConfirmation, PosSelection, PosUnlink } from './bank-pos.dto';
import { documentAmount } from './payment-receipt';

type Tx = Prisma.TransactionClient;
const stale = () => new ConflictException('Mutasi, rekening, atau struk berubah. Periksa kembali pencairan kasir.');
const available = (row: EntryWithReceipt) => !row.invoiceId && !row.paymentId && !row.recordId && !row.recordKind &&
  !row.allocations.length && row.direction === 'incoming';

async function entry(tx: Tx, user: CurrentUserData, id: string) {
  const { closedThrough } = await bankOwner(tx, user);
  const row = await tx.bankStatementEntry.findFirst({ where: { id, businessId: user.businessId }, include: withReceipt });
  if (!row) throw new NotFoundException('Mutasi tidak ditemukan.');
  return { row, closedThrough };
}

function validate(input: PosSelection) {
  const ids = input?.transactionIds;
  if ((input?.qrisBatch !== undefined && typeof input.qrisBatch !== 'boolean') ||
      !Array.isArray(ids) || !ids.length || ids.length > (input.qrisBatch ? maxQrisReceipts : 20) || new Set(ids).size !== ids.length ||
      ids.some(id => typeof id !== 'string' || !id.trim() || id.length > 128) ||
      !Number.isSafeInteger(input.fee) || input.fee < 0) {
    if (input?.qrisBatch) throw new BadRequestException('Pilih 1–500 struk QRIS berbeda dan periksa biayanya.');
    throw new BadRequestException('Pilih 1–20 struk berbeda. Isi biaya yang dipotong, atau nol jika tidak ada.');
  }
}

// Without a selection we are inspecting a saved payout for a possible unlink.
// Rebuild both previews from the same sources as the final write.
async function review(tx: Tx, row: EntryWithReceipt, closedThrough: string | null, input?: PosSelection) {
  const { businessId, id, currencyCode, currencyMinorUnit } = row;
  if (input ? !available(row) || input.expectedVersion !== entryVersion(row) :
    row.recordKind !== 'pos' || row.recordId !== id || row.invoiceId || row.paymentId || row.allocations.length) throw stale();
  const bank = await settlementBank(tx, row);
  if (!bank) throw new ConflictException('Pilih rekening bank yang berlaku pada tanggal pencairan.');
  const match = await tx.posBankMatch.findUnique({ where: { entryId: id }, select: {
    feeExpense: { select: { id: true, amount: true, date: true, businessId: true, cashAccountId: true,
      currencyCode: true, updatedAt: true, categoryType: true } },
    allocations: { select: { transactionId: true } },
  } });
  if (input ? !!match : !match) throw stale();
  const ids = input?.transactionIds ?? match!.allocations.map(item => item.transactionId);
  const selected = await posReceipts(tx, row, bank, { ids, linked: !input, qrisBatch: input?.qrisBatch });
  if (!ids.length || ids.length > maxQrisReceipts || selected.length !== ids.length) throw stale();
  const closed = isPeriodClosed(closedThrough, row.date) || selected.some(item => isPeriodClosed(closedThrough, item.createdAt));
  if (input && closed) throw new ConflictException('Periode mutasi atau penjualan kasir sudah ditutup.');

  const receipts = selected.map(item => item.line);
  const gross = receipts.reduce((sum, item) => sum + BigInt(item.amount), 0n);
  const fee = gross - row.amount;
  if (input && fee !== BigInt(input.fee)) {
    throw new BadRequestException('Total struk dikurangi biaya harus tepat sama dengan nominal mutasi.');
  }
  if (fee < 0n || fee > BigInt(Number.MAX_SAFE_INTEGER)) throw stale();
  const currency = await tx.currency.findUniqueOrThrow({ where: { code: currencyCode }, select: { minorUnit: true } });
  const catalogFee = fee === 0n ? 0n :
    inInvoiceUnits({ ...row, amount: fee }, { currencyCode, currencyMinorUnit: currency.minorUnit });
  if (catalogFee === null || catalogFee > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new BadRequestException('Biaya tidak dapat dicatat tanpa pembulatan.');
  }
  const expense = match?.feeExpense;
  if (match && (expense ? !catalogFee || expense.businessId !== businessId || expense.cashAccountId !== bank.id ||
      expense.amount !== catalogFee || expense.currencyCode !== currencyCode || expense.categoryType !== 'operational' ||
      expense.date.getTime() !== row.date.getTime() : !!catalogFee)) throw stale();
  const reviewVersion = digest([entryVersion(row), row.date, row.reference, row.accountKey, bank, closedThrough,
    currency.minorUnit, Number(fee), currencyMinorUnit, selected, expense?.id, expense?.updatedAt]);
  const result = { reviewVersion, receipts, gross: documentAmount(gross), fee: Number(fee), net: documentAmount(row.amount), closed };
  return { result, bankId: bank.id, catalogFee, expenseId: expense?.id };
}

async function write(tx: Tx, user: CurrentUserData, id: string, input: PosConfirmation | PosUnlink) {
  const { businessId, userId } = user;
  const selection = 'transactionIds' in input ? input : undefined;
  const reason = 'reason' in input && typeof input.reason === 'string' ? input.reason.trim() : undefined;
  const { expectedVersion, requestId } = input;
  if (!isUUID(requestId, '4') || !input.reviewVersion || (!selection && (!reason || reason.length > 500))) {
    throw new BadRequestException('Periksa pratinjau, referensi dan alasan melepas tautan.');
  }
  const { row, closedThrough } = await entry(tx, user, id);
  const signature = digest([expectedVersion, requestId.toLowerCase(), input.reviewVersion, reason,
    selection && [...selection.transactionIds].sort(), selection?.fee, ...(selection?.qrisBatch ? ['qrisBatch'] : [])]);
  if (entryVersion(row) !== expectedVersion) {
    // A response may be lost before a month closes. Replay only the exact
    // latest event. A subsequent unlink must never resurrect the old match.
    if (Number(expectedVersion?.split('.')[0]) + 1 === row.matchVersion) {
      const prior = await tx.auditLog.findFirst({ where: { businessId, userId, resource: 'bank-reconciliation',
        resourceId: id, id: matchAuditId(id, row.matchVersion) }, select: { changes: true } });
      if (prior?.changes && JSON.parse(prior.changes).posSignature === signature) return rowView(row);
    }
    throw stale();
  }
  const { result, bankId, catalogFee, expenseId } = await review(tx, row, closedThrough, selection);
  if (result.closed) throw new ConflictException('Periode mutasi atau penjualan kasir sudah ditutup.');
  if (result.reviewVersion !== input.reviewVersion) throw stale();
  const posReceipts = result.receipts.map(item => item.receiptNumber);
  const label = 'Kasir · ' + posReceipts[0] + (posReceipts.length > 1 ? ' (+' + (posReceipts.length - 1) + ')' : '');
  const claimed = await tx.bankStatementEntry.updateMany({
    where: { id, businessId, matchVersion: row.matchVersion },
    data: { recordId: selection ? id : null, recordKind: selection ? 'pos' : null,
      recordLabel: selection ? label : null, matchVersion: { increment: 1 } },
  });
  if (!claimed.count) throw stale();

  let feeExpenseId = expenseId;
  if (selection) {
    if (catalogFee) {
      const fee = await tx.expense.create({ data: {
        businessId, categoryType: 'operational', description: 'Biaya pencairan kasir · ' + row.reference,
        cashAccountId: bankId, currencyCode: row.currencyCode, amount: catalogFee, date: row.date,
      } });
      feeExpenseId = fee.id;
    }
    await tx.posBankMatch.create({ data: { entryId: id, feeExpenseId,
      allocations: { create: selection.transactionIds.map(transactionId => ({ transactionId })) } } });
  } else {
    await tx.posBankMatch.delete({ where: { entryId: id } });
    if (feeExpenseId) {
      if (await tx.bankStatementEntry.count({ where: { businessId, recordKind: 'expense', recordId: feeExpenseId } })) throw stale();
      const removed = await tx.expense.deleteMany({ where: { id: feeExpenseId, businessId, cashAccountId: bankId,
        amount: catalogFee, currencyCode: row.currencyCode, date: row.date, transferFee: null, createRequest: null } });
      if (removed.count !== 1) throw stale();
    }
  }
  const changes = {
    posSignature: signature, recordKind: 'pos', recordId: id, posReceipts, posFee: result.fee, feeExpenseId,
    currencyCode: row.currencyCode, currencyMinorUnit: row.currencyMinorUnit, gross: result.gross, net: result.net,
    transactionIds: result.receipts.map(item => item.id),
    ...(selection ? { mode: 'linkPos', recordLabel: label } : { mode: 'unlinkPos', sourceRecordLabel: row.recordLabel, reason }),
  };
  await tx.auditLog.create({ data: {
    id: matchAuditId(id, row.matchVersion + 1), businessId, userId, resource: 'bank-reconciliation', resourceId: id,
    action: selection ? 'match' : 'correct', changes: JSON.stringify(changes),
  } });
  return rowView(await tx.bankStatementEntry.findUniqueOrThrow({ where: { businessId, id }, include: withReceipt }));
}

@Injectable()
export class BankPosService {
  constructor(private readonly db: PrismaService) {}

  async candidates(user: CurrentUserData, id: string, q = '', page = 1, pageSize = 20, batch?: QrisDates) {
    if (typeof q !== 'string' || q.length > 128 || !Number.isSafeInteger(page) || page < 1 || page > 1000000 ||
        !Number.isInteger(pageSize) || pageSize < 1 || pageSize > (batch ? maxQrisReceipts : 100)) {
      throw new BadRequestException('Periksa pencarian dan halaman struk kasir.');
    }
    return this.db.$transaction(async tx => {
      const { row, closedThrough } = await entry(tx, user, id);
      const bank = available(row) && !isPeriodClosed(closedThrough, row.date) && await settlementBank(tx, row);
      const found = bank ? await posReceipts(tx, row, bank, { closedThrough, q: q.trim(), qrisBatch: !!batch, dates: batch }) : [];
      const receipts = found.map(item => item.line).sort((a, b) =>
        Number(BigInt(b.amount) === row.amount) - Number(BigInt(a.amount) === row.amount) || a.dayDistance - b.dayDistance);
      return { receipts: receipts.slice((page - 1) * pageSize, page * pageSize),
        page, totalPages: Math.ceil(receipts.length / pageSize), total: receipts.length };
    });
  }

  async preview(user: CurrentUserData, id: string, input: PosSelection) {
    validate(input);
    return this.db.$transaction(async tx => {
      const { row, closedThrough } = await entry(tx, user, id);
      return (await review(tx, row, closedThrough, input)).result;
    });
  }

  async detail(user: CurrentUserData, id: string) {
    return this.db.$transaction(async tx => {
      const { row, closedThrough } = await entry(tx, user, id);
      return (await review(tx, row, closedThrough)).result;
    });
  }

  async match(user: CurrentUserData, id: string, input: PosConfirmation) {
    validate(input);
    try {
      return await this.db.$transaction(tx => write(tx, user, id, input));
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw stale();
      throw error;
    }
  }

  async unlink(user: CurrentUserData, id: string, input: PosUnlink) {
    return this.db.$transaction(tx => write(tx, user, id, input));
  }
}
