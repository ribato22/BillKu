import { BadRequestException, Controller, Get, Header, Query, UseGuards } from '@nestjs/common';
import { CurrentUser, CurrentUserData } from '../auth/decorators';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { jakartaDateKey, jakartaDateRange, jakartaDay, posBankWindowDays } from '../common/jakarta-calendar';
import { isPeriodClosed } from '../common/period-lock';
import { PrismaService } from '../prisma/prisma.service';
import { bankOwner } from './bank-imports';
import { inInvoiceUnits } from './bank-match';
import { documentAmount } from './payment-receipt';

const pageSize = 20;

@Controller('bank-reconciliation')
@UseGuards(JwtAuthGuard)
export class BankPosFeeReviewController {
  constructor(private readonly db: PrismaService) {}

  @Get('pos-fee-review')
  @Header('Cache-Control', 'private, no-store')
  async list(@CurrentUser() user: CurrentUserData, @Query('page') page = '1') {
    if (typeof page !== 'string' || !/^[1-9]\d{0,5}$/.test(page)) throw new BadRequestException('Periksa nomor halaman.');
    return this.db.$transaction(async tx => {
      const { businessId } = user;
      const { closedThrough } = await bankOwner(tx, user);
      const refunds = await tx.pOSReturn.findMany({
        where: { businessId, paymentMethod: 'qris', cancelledAt: null, bankRefund: null, total: { gt: 0n },
          transaction: { businessId, session: { businessId }, voidedAt: null, currencyMinorUnit: { not: null } } },
        select: { createdAt: true, total: true, currencyCode: true, currencyMinorUnit: true, cashAccountId: true,
          transaction: { select: { receiptNumber: true, currencyCode: true } } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      });
      if (!refunds.length) return { data: [], meta: { total: 0 } };
      const codes = [...new Set(refunds.map(r => r.currencyCode))];
      const currencies = await tx.currency.findMany({ where: { code: { in: codes } }, select: { code: true, minorUnit: true } });
      const digits = new Map(currencies.map(c => [c.code, c.minorUnit]));
      const entries = await tx.bankStatementEntry.findMany({
        where: { businessId, direction: 'incoming', recordKind: 'pos', currencyCode: { in: codes },
          date: { gte: jakartaDateRange(jakartaDay(refunds.at(-1)!.createdAt)).gte,
            lt: jakartaDateRange(jakartaDay(refunds[0].createdAt) + posBankWindowDays).lt },
          posRefunds: { none: {} }, posMatch: {
            feeExpense: { businessId, amount: { gt: 0n }, cashAccount: { businessId, kind: 'bank' } },
            allocations: { some: { transaction: { businessId, paymentMethod: 'qris', voidedAt: null } } },
          } },
        include: { posMatch: { select: { feeExpense: { select: { amount: true, currencyCode: true,
          cashAccount: { select: { id: true, accountKey: true, date: true, currencyCode: true } } } } } } },
        orderBy: [{ date: 'desc' }, { id: 'desc' }],
      });

      // Both lists run newest first. A refund can point to several possible
      // deposits. Never allocate it, infer a fee correction or sum the hints.
      let first = 0;
      const flagged = entries.flatMap(row => {
        const expense = row.posMatch?.feeExpense;
        const account = expense?.cashAccount;
        const currencyMinorUnit = digits.get(row.currencyCode);
        if (!expense || !account || currencyMinorUnit === undefined || account.accountKey !== row.accountKey ||
            account.currencyCode !== row.currencyCode || expense.currencyCode !== row.currencyCode) return [];
        const fee = inInvoiceUnits({ ...row, amount: expense.amount, currencyMinorUnit }, row);
        if (!fee) return [];
        const day = jakartaDay(row.date);
        const from = Math.max(jakartaDay(account.date), day - posBankWindowDays);
        while (first < refunds.length && jakartaDay(refunds[first].createdAt) > day) first++;
        let refundCount = 0;
        let latest;
        for (let i = first; i < refunds.length && jakartaDay(refunds[i].createdAt) >= from; i++) {
          const item = refunds[i];
          if ((item.cashAccountId && item.cashAccountId !== account.id) || item.currencyCode !== row.currencyCode ||
              item.transaction.currencyCode !== row.currencyCode) continue;
          const amount = inInvoiceUnits({ ...row, amount: item.total, currencyMinorUnit: item.currencyMinorUnit }, row);
          if (!amount || amount > fee) continue;
          refundCount++;
          latest ??= { refund: documentAmount(amount), refundDate: jakartaDateKey(item.createdAt),
            receiptNumber: item.transaction.receiptNumber };
        }
        return latest ? [{ id: row.id, accountId: account.id, account: row.account, reference: row.reference,
          date: jakartaDateKey(row.date), closed: isPeriodClosed(closedThrough, row.date), currencyCode: row.currencyCode,
          currencyMinorUnit: row.currencyMinorUnit, fee: documentAmount(fee), refundCount, ...latest }] : [];
      });
      const start = (Number(page) - 1) * pageSize;
      return { data: flagged.slice(start, start + pageSize), meta: { total: flagged.length } };
    });
  }
}
