import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomBytes } from 'node:crypto';
import { getInvoiceBalance, invoiceBalanceSelect } from '../invoices/invoice-balance';
import { pendingCount } from '../payment-gateway/pending-payment';
import { PrismaService } from '../prisma/prisma.service';
import { activeLinkWhere, hasLinkAccess, LinkAccess, linkAccessSelect } from './link-access';

const publicIdFields = { publicId: true } as const;

function statementView(link: LinkAccess & { publicId: string }) {
  return { publicId: link.publicId, ...(link.accessExpiresAt && { expiresAt: link.accessExpiresAt }) };
}

const statementInvoiceFields = {
  ...invoiceBalanceSelect, ...linkAccessSelect, publicId: true, invoiceNumber: true, issueDate: true, dueDate: true, currencyMinorUnit: true,
  status: true, _count: { select: { paymentLinks: pendingCount } },
} as const;
type StatementInvoice = Prisma.InvoiceGetPayload<{ select: typeof statementInvoiceFields }>;

// Match existing monetary responses for safe integers without rounding very large balances.
function jsonAmount(value: bigint) {
  return value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER) ? value.toString() : Number(value);
}

function currencyGroups(invoices: StatementInvoice[], businessId: string) {
  const byCurrency = new Map<string, { invoice: StatementInvoice; balance: ReturnType<typeof getInvoiceBalance> }[]>();
  for (const invoice of invoices) {
    // Some historical invoices reference a customer owned by another business.
    if (invoice.businessId !== businessId) continue;
    const balance = getInvoiceBalance(invoice);
    const open = invoice.status !== 'paid' && balance.remaining > 0n;
    const available = balance.overpaid > 0n && invoice._count.paymentLinks === 0;
    if (!open && !available) continue;
    const entries = byCurrency.get(invoice.currencyCode);
    if (entries) entries.push({ invoice, balance });
    else byCurrency.set(invoice.currencyCode, [{ invoice, balance }]);
  }
  return [...byCurrency].map(([currencyCode, entries]) => {
    // Keep all historical minor units significant if a currency's configured precision has changed.
    const currencyMinorUnit = entries.reduce((max, { invoice }) => Math.max(max, invoice.currencyMinorUnit), 0);
    let remaining = 0n;
    let available = 0n;
    const rows = entries.flatMap(({ invoice, balance }) => {
      const scale = 10n ** BigInt(currencyMinorUnit - invoice.currencyMinorUnit);
      // A statement shares only the aggregate credit. Paid invoices and the
      // history of refunds and allocations remain private.
      if (balance.overpaid > 0n) {
        available += balance.overpaid * scale;
        return [];
      }
      const pendingPosting = invoice._count.paymentLinks > 0;
      if (!pendingPosting) remaining += balance.remaining * scale;
      return {
        ...(pendingPosting && { pendingPosting }),
        publicId: hasLinkAccess(invoice) ? invoice.publicId : null,
        invoiceNumber: invoice.invoiceNumber, issueDate: invoice.issueDate, dueDate: invoice.dueDate,
        total: jsonAmount(invoice.total * scale), totalPaid: jsonAmount(balance.totalPaid * scale),
        totalCredited: jsonAmount(balance.totalCredited * scale), remaining: jsonAmount(balance.remaining * scale),
      };
    });
    return { currencyCode, currencyMinorUnit, remaining: jsonAmount(remaining),
      ...(available > 0n && { available: jsonAmount(available) }), invoices: rows };
  });
}

@Injectable()
export class CustomerStatementsService {
  constructor(private readonly prisma: PrismaService) {}

  private async customerLink(db: Prisma.TransactionClient, businessId: string, id: string) {
    const customer = await db.customer.findFirst({
      where: { id, businessId, deletedAt: null }, select: { statementLink: { select: { ...publicIdFields, ...linkAccessSelect } } },
    });
    if (!customer) throw new NotFoundException('Pelanggan tidak ditemukan.');
    return customer.statementLink;
  }

  async getLink(businessId: string, id: string) {
    const link = await this.customerLink(this.prisma, businessId, id);
    return link && hasLinkAccess(link) ? statementView(link) : { publicId: null };
  }

  async publish(businessId: string, id: string, userId: string) {
    return this.prisma.$transaction(async tx => {
      const existing = await this.customerLink(tx, businessId, id);
      if (existing && hasLinkAccess(existing)) return statementView(existing);
      const publicId = randomBytes(16).toString('hex');
      const link = await tx.customerStatementLink.upsert({
        where: { customerId: id }, create: { customerId: id, publicId },
        update: { publicId, accessRevokedAt: null, accessExpiresAt: null }, select: publicIdFields,
      });
      await tx.auditLog.create({ data: { businessId, userId, action: 'share', resource: 'customer-statement', resourceId: id } });
      return link;
    });
  }

  async revoke(businessId: string, id: string, userId: string, expectedPublicId?: string) {
    return this.prisma.$transaction(async tx => {
      const existing = await this.customerLink(tx, businessId, id);
      if (expectedPublicId !== undefined && expectedPublicId !== existing?.publicId) {
        throw new ConflictException('Tautan rekap telah berubah. Muat ulang sebelum mencabutnya.');
      }
      if (existing && !existing.accessRevokedAt) {
        await tx.customerStatementLink.update({ where: { customerId: id }, data: { accessRevokedAt: new Date() } });
        await tx.auditLog.create({ data: { businessId, userId, action: 'revoke', resource: 'customer-statement', resourceId: id } });
      }
      return { publicId: null };
    });
  }

  async publicStatement(publicId: string) {
    const missing = () => new NotFoundException('Rekap tagihan tidak tersedia.');
    if (!/^[a-f0-9]{32}$/.test(publicId)) throw missing();
    const link = await this.prisma.customerStatementLink.findFirst({
      where: { publicId, customer: { deletedAt: null }, ...activeLinkWhere() },
      select: { customer: { select: {
        name: true, businessId: true, business: { select: { name: true } },
        invoices: { where: { OR: [{ status: { in: ['sent', 'partial'] } }, { status: 'paid', payments: { some: {} } }] }, select: statementInvoiceFields,
          orderBy: [{ currencyCode: 'asc' }, { dueDate: 'asc' }, { invoiceNumber: 'asc' }, { id: 'asc' }] },
      } } },
    });
    if (!link) throw missing();
    const { customer } = link;
    return { businessName: customer.business.name, customerName: customer.name, groups: currencyGroups(customer.invoices, customer.businessId) };
  }
}
