import { BadRequestException, ConflictException } from '@nestjs/common';
import { ExpenseCategory, Prisma } from '@prisma/client';
import { Transform } from 'class-transformer';
import { IsBoolean, IsEnum, IsOptional, IsString, IsUUID, Matches, MaxLength, isUUID } from 'class-validator';
import { assertPeriodOpen } from '../common/period-lock';
import { bankDateRange, jakartaDateRange, jakartaDay } from '../common/jakarta-calendar';
import { importWarnings } from './bank-imports';
import { digest, entryVersion, inInvoiceUnits, rowView, type EntryWithReceipt } from './bank-match';
import { findRecords, linkRecord, registerRefundScope } from './bank-records';
import { assertCashAccount } from './cash-account';

export class BankExpenseInput {
  @IsEnum(ExpenseCategory) categoryType!: ExpenseCategory;
  @Transform(({ obj }) => obj.description) @IsString() @MaxLength(250) description!: string;
  @IsString() @MaxLength(80) expectedVersion!: string;
}

export class ConfirmBankExpense extends BankExpenseInput {
  @IsUUID('4') requestId!: string;
  @IsString() @Matches(/^[a-f0-9]{64}$/) reviewVersion!: string;
  @IsOptional() @Transform(({ obj }) => obj.acceptWarnings) @IsBoolean() acceptWarnings?: boolean;
  @IsOptional() @Transform(({ obj }) => obj.separateExpense) @IsBoolean() separateExpense?: boolean;
}

export async function expenseFromStatement(tx: Prisma.TransactionClient, userId: string, row: EntryWithReceipt,
  input: BankExpenseInput, confirm?: ConfirmBankExpense, mode: 'save' | 'check' = 'save') {
  const { businessId, accountKey, currencyCode, date, id } = row;
  const { expectedVersion, categoryType } = input;
  const description = typeof input.description === 'string' ? input.description.trim() : '';
  if (!description || description.length > 250 || !Object.values(ExpenseCategory).includes(categoryType)) {
    throw new BadRequestException('Periksa kategori dan keterangan pengeluaran.');
  }
  const request = confirm && {
    businessId, idempotencyKey: confirm.requestId?.toLowerCase(),
    payloadHash: digest(['bank-expense', userId, id, expectedVersion, categoryType, description,
      confirm.reviewVersion, confirm.acceptWarnings === true, ...(confirm.separateExpense === true ? ['separate-expense'] : [])]),
  };
  if (request) {
    if (!isUUID(request.idempotencyKey, '4')) throw new BadRequestException('Referensi pengeluaran tidak valid.');
    const prior = await tx.expenseCreateRequest.findUnique({ where: { businessId_idempotencyKey: {
      businessId, idempotencyKey: request.idempotencyKey,
    } } });
    if (prior) {
      if (prior.payloadHash !== request.payloadHash || !prior.expenseId ||
          row.recordKind !== 'expense' || row.recordId !== prior.expenseId) {
        throw new ConflictException('Permintaan sudah digunakan atau pencocokan berubah. Muat ulang mutasi.');
      }
      return rowView(row);
    }
  }
  if (row.direction !== 'outgoing' || row.invoiceId || row.paymentId || row.allocations.length || row.recordId ||
      expectedVersion !== entryVersion(row)) {
    throw new ConflictException('Pilih mutasi keluar yang belum dicocokkan dan muat ulang jika datanya berubah.');
  }
  await assertPeriodOpen(tx, businessId, date);
  const currency = await tx.currency.findUniqueOrThrow({ where: { code: currencyCode } });
  const amount = inInvoiceUnits(row, { currencyCode, currencyMinorUnit: currency.minorUnit });
  if (!amount || amount > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new BadRequestException('Nominal mutasi tidak dapat dicatat tanpa pembulatan.');
  }
  const account = await tx.openingBalance.findFirst({ where: { businessId, currencyCode, accountKey, kind: 'bank' },
    select: { id: true } });
  await assertCashAccount(tx, businessId, currencyCode, date, account?.id);
  // The picker requires a registered bank. An unassigned same-day refund must
  // still protect against a second expense before the bank is registered.
  if (!account && await tx.pOSReturn.findFirst({
    where: { ...registerRefundScope(row, jakartaDateRange(jakartaDay(date))), cashAccountId: null },
    select: { id: true },
  })) throw new ConflictException('Daftarkan rekening di Saldo awal lalu periksa refund kasir dengan nominal yang sama.');
  const records = await findRecords(tx, row);
  const sameDay = records.filter(r => r.dayDistance === 0);
  const nearbyCount = records.length - sameDay.length;
  // A transfer can be debited with its fee, or as two statement lines. Before
  // pairing, neither the principal nor the fee is offered by the record picker.
  if (account && !sameDay.length) {
    const transfers = await tx.internalTransfer.findMany({ where: {
      businessId, sourceId: account.id, currencyCode, cancelledAt: null, date: bankDateRange(date),
    }, select: { id: true, amount: true, fee: true } });
    const ids = transfers.filter(t => amount === t.amount || amount === t.fee || amount === t.amount + t.fee).map(t => t.id);
    if (ids.length && await tx.bankStatementEntry.count({ where: {
      businessId, recordKind: 'internalOut', recordId: { in: ids },
    } }) < ids.length) {
      throw new ConflictException('Periksa transfer internal dan biayanya di Buku Kas. Pasangkan mutasi transfer terlebih dahulu.');
    }
  }
  // Unlinking or moving a statement never deletes its expense. Track the
  // original source even when the bank, date or amount was later corrected.
  const origin = 'bank-expense:' + digest([businessId, id]) + ':';
  if (row.matchVersion > 0) {
    const created = await tx.auditLog.findMany({ where: { businessId, id: { startsWith: origin },
      action: 'create', resource: 'expense' }, select: { resourceId: true } });
    const hidden = created.map(e => e.resourceId).filter(key => !sameDay.some(r => r.kind === 'expense' && r.id === key));
    if (hidden.length && await tx.expense.count({ where: { businessId, id: { in: hidden } } })) {
      throw new ConflictException('Pengeluaran dari mutasi ini masih ada. Periksa rekening dan nominalnya sebelum mencocokkan kembali.');
    }
  }
  const warnings = await importWarnings(tx, businessId, accountKey, [row]);
  const reviewVersion = digest([expectedVersion, description, categoryType, account?.id, accountKey,
    currencyCode, date, String(amount), currency.minorUnit, records, warnings]);
  if (!confirm || !request) {
    return { reviewVersion, existingCount: sameDay.length, nearbyCount,
      possibleDuplicate: warnings.length > 0, accountRegistered: !!account };
  }
  if (confirm.reviewVersion !== reviewVersion) throw new ConflictException('Mutasi atau transaksi berubah. Tinjau ulang pengeluaran.');
  if (sameDay.length) throw new ConflictException('Sudah ada transaksi yang sesuai. Periksa dan cocokkan catatan yang ada.');
  if (nearbyCount && confirm.separateExpense !== true) {
    throw new ConflictException('Periksa transaksi dengan nominal sama pada tanggal berdekatan sebelum membuat pengeluaran baru.');
  }
  if (warnings.length && confirm.acceptWarnings !== true) {
    throw new ConflictException('Periksa kemungkinan mutasi ganda di rekening lain.');
  }
  if (mode === 'check') return rowView(row);

  // The statement, expense, retry receipt and both audit events commit together.
  const expense = await tx.expense.create({ data: {
    businessId, categoryType, description, amount, currencyCode, date, cashAccountId: account?.id,
  } });
  await tx.expenseCreateRequest.create({ data: { ...request, expenseId: expense.id } });
  await tx.auditLog.create({ data: { id: origin + row.matchVersion, businessId, userId, action: 'create', resource: 'expense', resourceId: expense.id,
    changes: JSON.stringify({ entryId: id, categoryType, description, amount: Number(amount), currencyCode,
      cashAccountId: account?.id, duplicateAcknowledged: warnings.length > 0, nearbyCount }) } });
  return linkRecord(tx, row, userId, { expectedVersion, kind: 'expense', id: expense.id });
}
