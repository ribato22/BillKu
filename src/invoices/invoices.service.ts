import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { InvoiceNumberingService } from '../invoice-numbering/invoice-numbering.service';
import { CreateInvoiceDto, InvoiceItemDto, UpdateInvoiceDto } from './dto';
import { nanoid } from 'nanoid';
import { InvoiceStatus, DiscountType, Prisma } from '@prisma/client';
import { getInvoiceBalance, invoiceBalanceRelations } from './invoice-balance';
import { documentAmount, paymentView, paymentViewSelect, receiptAccessSelect, receiptNumber } from '../payments/payment-receipt';
import { activeLinkWhere, hasLinkAccess } from '../customers/link-access';
import { captureIssuedCosts } from './invoice-margin';
import { assertPeriodOpen } from '../common/period-lock';
import { pendingCount, requireNoPendingPayment } from '../payment-gateway/pending-payment';
import { matchesCheckoutMode } from '../payment-gateway/checkout-mode';
import { lineAmount } from './line-amount';
import { documentTotals } from './document-totals';

function activeRefunds(businessId: string) {
  return {
    where: { businessId, reversedAt: null, refundAmount: { gt: 0n } },
    select: { currencyCode: true, refundAmount: true },
  } as const;
}

function invoiceConflict() {
  return new ConflictException({
    statusCode: 409, error: 'Conflict', code: 'INVOICE_VERSION_CONFLICT',
    message: 'Faktur telah berubah. Muat ulang dan periksa perubahan sebelum melanjutkan.',
  });
}

function nextRevision(current: Date, expectedUpdatedAt?: string) {
  if (expectedUpdatedAt !== undefined && current.toISOString() !== expectedUpdatedAt) throw invoiceConflict();
  // Two writes within the same millisecond must not share a revision.
  return new Date(Math.max(Date.now(), current.getTime() + 1));
}

function invoiceItems(items: InvoiceItemDto[], amountFor = (item: InvoiceItemDto, _index: number) => lineAmount(item.qty, item.unitPrice)) {
  return items.map((item, index) => ({
    productId: item.productId || null,
    description: item.description,
    qty: item.qty,
    unitPrice: BigInt(item.unitPrice),
    total: amountFor(item, index),
  }));
}

@Injectable()
export class InvoicesService {
  constructor(
    private prisma: PrismaService,
    private invoiceNumbering: InvoiceNumberingService,
  ) {}

  /**
   * List invoices with pagination and filters
   */
  async findAll(
    businessId: string,
    options: {
      page?: number;
      pageSize?: number;
      status?: string | string[];
      customerId?: string;
    } = {},
  ) {
    const { page = 1, pageSize = 20, status, customerId } = options;
    const skip = (page - 1) * pageSize;

    const where: Prisma.InvoiceWhereInput = {
      businessId,
      customer: { businessId },
      ...(status
        ? Array.isArray(status)
          ? { status: { in: status as InvoiceStatus[] } }
          : { status: status as InvoiceStatus }
        : {}),
      ...(customerId ? { customerId } : {}),
    };

    const [invoices, total] = await Promise.all([
      this.prisma.invoice.findMany({
        where,
        skip,
        take: pageSize,
        orderBy: { createdAt: 'desc' },
        include: {
          customer: { select: { id: true, name: true, email: true } },
          currency: { select: { code: true, symbol: true } },
          ...invoiceBalanceRelations,
          salesReturns: activeRefunds(businessId),
          _count: { select: { items: true, payments: true, paymentLinks: pendingCount } },
        },
      }),
      this.prisma.invoice.count({ where }),
    ]);

    return {
      data: invoices.map((inv) => this.serializeInvoice(inv)),
      meta: { page, pageSize, total },
    };
  }

  /**
   * Get invoice by ID with full details
   */
  async findOne(businessId: string, id: string) {
    const invoice = await this.prisma.invoice.findFirst({
      where: { id, businessId, customer: { businessId } },
      include: {
        _count: { select: { paymentLinks: pendingCount } },
        business: {
          select: {
            name: true,
            address: true,
            logoUrl: true,
            bankName: true,
            bankAccountNumber: true,
            bankAccountName: true,
          },
        },
        customer: true,
        currency: true,
        items: { include: { product: { omit: { unitCost: true, unitCostCurrencyCode: true, stockValue: true } } } },
        payments: { select: paymentViewSelect },
        balanceUses: invoiceBalanceRelations.balanceUses,
        salesReturns: activeRefunds(businessId),
        creditNotes: {
          select: {
            ...invoiceBalanceRelations.creditNotes.select, id: true, creditNoteNumber: true,
            salesReturn: { select: { returnNumber: true } },
            issueDate: true, total: true, reason: true, appliedAt: true, cancelledAt: true,
          },
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    if (!invoice) {
      throw new NotFoundException('Invoice not found');
    }

    return this.serializeInvoice(invoice, true);
  }

  /**
   * Get invoice by ID with business info for export (PDF/CSV)
   */
  async findOneForExport(businessId: string, id: string) {
    const invoice = await this.prisma.invoice.findFirst({
      where: { id, businessId, customer: { businessId } },
      include: {
        _count: { select: { paymentLinks: pendingCount } },
        business: true,
        customer: true,
        currency: true,
        items: true,
        ...invoiceBalanceRelations,
        salesReturns: {
          where: { businessId, reversedAt: null },
          select: { returnNumber: true, createdAt: true, currencyCode: true, total: true, creditAmount: true, refundAmount: true },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        },
      },
    });

    if (!invoice) {
      throw new NotFoundException('Invoice not found');
    }

    requireNoPendingPayment(invoice._count.paymentLinks);
    return {
      ...invoice, publicId: hasLinkAccess(invoice) ? invoice.publicId : null, ...getInvoiceBalance(invoice),
      salesReturns: invoice.salesReturns.filter(row => row.currencyCode === invoice.currencyCode),
    };
  }

  /**
   * Get invoice by public ID (for public links)
   */
  async findByPublicId(publicId: string | null) {
    if (!publicId) throw new NotFoundException('Invoice not found');
    const now = new Date();
    const invoice = await this.prisma.invoice.findFirst({
      where: { publicId, status: { in: ['sent', 'partial', 'paid'] }, ...activeLinkWhere(now) },
      select: {
        invoiceNumber: true, issueDate: true, dueDate: true, status: true, notes: true,
        currencyCode: true, currencyMinorUnit: true, subtotal: true, discountAmount: true, taxAmount: true, total: true,
        businessId: true, customerId: true,
        _count: { select: { paymentLinks: pendingCount } },
        business: { select: { name: true, address: true, bankName: true, bankAccountNumber: true, bankAccountName: true } },
        customer: { select: { name: true, businessId: true } },
        items: { select: { description: true, qty: true, unitPrice: true, total: true } },
        ...invoiceBalanceRelations,
        payments: {
          // Keep all payments in the balance, including those with a closed receipt link.
          select: { ...receiptAccessSelect, amount: true, date: true, method: true, currencyCode: true,
            balanceUse: { select: { id: true } } },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        },
        salesReturns: {
          where: { reversedAt: null },
          select: { businessId: true, currencyCode: true, publicId: true, accessRevokedAt: true, accessExpiresAt: true,
            returnNumber: true, total: true, creditAmount: true, refundAmount: true, createdAt: true },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        },
        paymentLinks: {
          where: { status: 'ACTIVE', paidAt: null, expiresAt: { gt: now }, config: { isActive: true }, ...activeLinkWhere(now) },
          orderBy: { createdAt: 'desc' },
          select: { id: true, amount: true, paymentUrl: true, checkoutSandbox: true, config: { select: { businessId: true, isSandbox: true } } },
        },
      },
    });

    if (!invoice || invoice.customer.businessId !== invoice.businessId) {
      throw new NotFoundException('Invoice not found');
    }

    const { totalPaid, totalCredited, remaining, overpaid } = getInvoiceBalance(invoice);
    const pendingPosting = invoice._count.paymentLinks > 0;
    const collectible = !pendingPosting && invoice.status !== 'paid' && remaining > 0n;
    const link = collectible && invoice.currencyCode === 'IDR' && invoice.currencyMinorUnit === 0 && remaining <= BigInt(Number.MAX_SAFE_INTEGER)
      ? invoice.paymentLinks.find(entry => entry.config.businessId === invoice.businessId && entry.amount === remaining && matchesCheckoutMode(entry))
      : undefined;
    return {
      invoiceNumber: invoice.invoiceNumber, issueDate: invoice.issueDate, dueDate: invoice.dueDate,
      status: invoice.status, notes: invoice.notes, currencyCode: invoice.currencyCode, currencyMinorUnit: invoice.currencyMinorUnit,
      subtotal: documentAmount(invoice.subtotal), discountAmount: documentAmount(invoice.discountAmount), taxAmount: documentAmount(invoice.taxAmount),
      total: documentAmount(invoice.total), totalPaid: documentAmount(totalPaid), totalCredited: documentAmount(totalCredited),
      remaining: documentAmount(remaining), overpaid: documentAmount(overpaid), paymentLinkId: link?.id ?? null,
      ...(pendingPosting && { pendingPosting }),
      customer: { name: invoice.customer.name },
      business: { name: invoice.business.name, address: invoice.business.address },
      receipts: invoice.payments.filter(p => p.currencyCode === invoice.currencyCode && p.amount > 0n && hasLinkAccess(p, now)).map(p => ({
        publicId: p.receiptPublicId, receiptNumber: receiptNumber(p.receiptPublicId, p.originalReceiptNumber),
        ...(p.balanceUse && { fromCustomerBalance: true }),
        date: p.date, amount: documentAmount(p.amount), method: p.method,
      })),
      // Closing a proof link does not erase a credit or refund from the customer ledger.
      salesReturns: invoice.salesReturns.filter(row =>
        row.businessId === invoice.businessId && row.currencyCode === invoice.currencyCode
      ).map(row => ({
        publicId: hasLinkAccess(row, now) ? row.publicId : null, returnNumber: row.returnNumber, createdAt: row.createdAt,
        total: documentAmount(row.total), creditAmount: documentAmount(row.creditAmount), refundAmount: documentAmount(row.refundAmount),
      })),
      bankTransfer: collectible && invoice.business.bankName && invoice.business.bankAccountNumber ? {
        bankName: invoice.business.bankName, accountNumber: invoice.business.bankAccountNumber, accountName: invoice.business.bankAccountName,
      } : null,
      items: invoice.items.map(item => ({
        description: item.description, qty: Number(item.qty), unitPrice: documentAmount(item.unitPrice), total: documentAmount(item.total),
      })),
    };
  }

  /**
   * Create a new invoice
   */
  async create(businessId: string, data: CreateInvoiceDto, userId?: string) {
    const clientRequestId = data.clientRequestId?.toLowerCase();
    // Hash what was submitted, independently of later edits, tax defaults and JSON key order.
    const payloadHash = clientRequestId && createHash('sha256').update(JSON.stringify([
      data.customerId, data.issueDate, data.dueDate, data.notes, data.currencyCode,
      data.taxEnabled, data.taxRateBps, data.discountType, data.discountValue,
      data.items.map(item => [item.productId, item.description, item.qty, item.unitPrice]),
    ])).digest('hex');
    const replay = async (tx: Prisma.TransactionClient) => {
      if (!clientRequestId) return null;
      const prior = await tx.invoiceCreateRequest.findUnique({
        where: { businessId_clientRequestId: { businessId, clientRequestId } },
        include: { invoice: { include: { customer: true, currency: true, items: true } } },
      });
      if (!prior) return null;
      if (prior.payloadHash !== payloadHash) throw new ConflictException('Referensi ini sudah dipakai untuk faktur yang berbeda.');
      if (prior.invoice?.businessId !== businessId || prior.invoice.customer.businessId !== businessId) {
        throw new ConflictException('Draf dari permintaan ini sudah tidak tersedia.');
      }
      return this.serializeInvoice(prior.invoice);
    };
    try {
      return await this.prisma.$transaction(async tx => {
        const previous = await replay(tx);
        if (previous) return previous;
        const invoice = await this.createWithinTransaction(tx, businessId, data);
        if (clientRequestId && payloadHash) {
          await tx.invoiceCreateRequest.create({ data: { businessId, clientRequestId, payloadHash, invoiceId: invoice.id } });
        }
        if (userId) await tx.auditLog.create({ data: {
          businessId, userId, action: 'create', resource: 'invoice', resourceId: invoice.id,
          changes: JSON.stringify({ customerId: data.customerId, items: data.items.length }),
        } });
        return invoice;
      });
    } catch (error) {
      // A concurrent commit may have claimed this key. The losing number reservation was rolled back.
      if (!clientRequestId || !(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') throw error;
      const previous = await replay(this.prisma);
      if (!previous) throw error;
      return previous;
    }
  }

  async createWithinTransaction(tx: Prisma.TransactionClient, businessId: string, data: CreateInvoiceDto,
    quotedAmountFor?: (item: InvoiceItemDto, index: number) => bigint) {
    // Number reservation and invoice creation must commit together.
    const invoiceNumber = await this.invoiceNumbering.allocate(tx, businessId, new Date(data.issueDate));
    await this.checkProducts(tx, businessId, data.items);
    // Verify customer exists
    const customer = await tx.customer.findFirst({
      where: { id: data.customerId, businessId, deletedAt: null },
    });
    if (!customer) {
      throw new BadRequestException('Customer not found');
    }

    const business = await tx.business.findUniqueOrThrow({
      where: { id: businessId }, select: { defaultCurrencyCode: true, defaultTaxEnabled: true, defaultTaxRateBps: true },
    });
    const currencyCode = data.currencyCode ?? business.defaultCurrencyCode;
    const taxEnabled = data.taxEnabled ?? business.defaultTaxEnabled;
    const taxRateBps = data.taxRateBps ?? business.defaultTaxRateBps;
    const currency = await tx.currency.findUnique({
      where: { code: currencyCode },
    });
    if (!currency) {
      throw new BadRequestException(`Currency ${currencyCode} not found`);
    }

    // Calculate totals
    const items = invoiceItems(data.items, quotedAmountFor);
    const { subtotal, discountAmount, taxAmount, total } = this.calculateTotals(
      items,
      taxEnabled,
      taxRateBps,
      data.discountType as DiscountType | undefined,
      data.discountValue || 0,
    );

    const invoice = await tx.invoice.create({
      data: {
        businessId,
        customerId: data.customerId,
        invoiceNumber,
        publicId: nanoid(12),
        notes: data.notes,
        issueDate: new Date(data.issueDate),
        dueDate: new Date(data.dueDate),
        status: 'draft',
        currencyCode,
        currencyMinorUnit: currency.minorUnit,
        taxEnabled, taxRateBps,
        subtotal: BigInt(subtotal),
        discountType: data.discountType as DiscountType || null,
        discountValue: data.discountValue || 0,
        discountAmount: BigInt(discountAmount),
        taxAmount: BigInt(taxAmount),
        total: BigInt(total),
        items: { create: items },
      },
      include: {
        customer: true,
        currency: true,
        items: true,
      },
    });

    return this.serializeInvoice(invoice);
  }

  /**
   * Update an invoice (only draft status)
   */
  async update(businessId: string, id: string, data: UpdateInvoiceDto) {
    const invoice = await this.prisma.$transaction(async tx => {
      const existing = await tx.invoice.findFirst({
        where: { id, businessId }, include: {
          items: { select: { total: true } },
          _count: { select: { paymentLinks: pendingCount } },
          payments: { orderBy: { date: 'asc' }, take: 1, select: { date: true } },
        },
      });

      if (!existing) {
        throw new NotFoundException('Invoice not found');
      }

      const updatedAt = nextRevision(existing.updatedAt, data.expectedUpdatedAt);
      if (existing.status !== 'draft') {
        throw new BadRequestException('Can only edit draft invoices');
      }
      requireNoPendingPayment(existing._count.paymentLinks);
      // Legacy drafts can already have a receipt. Changing their lines would
      // also change the basis for profit recognized in the receipt's month.
      if (existing.payments.length) await assertPeriodOpen(tx, businessId, existing.payments[0].date);

      // If updating customer, verify exists
      if (data.customerId) {
        const customer = await tx.customer.findFirst({
          where: { id: data.customerId, businessId, deletedAt: null },
        });
        if (!customer) {
          throw new BadRequestException('Customer not found');
        }
      }

      await this.checkProducts(tx, businessId, data.items ?? []);
      const replacement = data.items && invoiceItems(data.items);
      // Monetary changes use the same version of the stored items as the draft update.
      let totals = {};
      if (data.items || data.taxEnabled !== undefined || data.taxRateBps !== undefined || data.discountType !== undefined || data.discountValue !== undefined) {
        const calculated = this.calculateTotals(
          replacement ?? existing.items,
          data.taxEnabled ?? existing.taxEnabled,
          data.taxRateBps ?? existing.taxRateBps,
          (data.discountType as DiscountType) ?? existing.discountType,
          data.discountValue ?? existing.discountValue,
        );
        totals = {
          subtotal: BigInt(calculated.subtotal),
          discountAmount: BigInt(calculated.discountAmount),
          taxAmount: BigInt(calculated.taxAmount),
          total: BigInt(calculated.total),
        };
      }

      // Delete old items if replacing
      if (data.items) {
        await tx.invoiceItem.deleteMany({ where: { invoiceId: id } });
      }

      return tx.invoice.update({
        where: { id, businessId, status: 'draft', updatedAt: existing.updatedAt },
        data: {
          updatedAt,
          customerId: data.customerId,
          notes: data.notes,
          issueDate: data.issueDate ? new Date(data.issueDate) : undefined,
          dueDate: data.dueDate ? new Date(data.dueDate) : undefined,
          taxEnabled: data.taxEnabled,
          taxRateBps: data.taxRateBps,
          discountType: data.discountValue === 0 ? null : data.discountType ?? undefined,
          discountValue: data.discountValue,
          ...totals,
          ...(replacement && { items: { create: replacement } }),
        },
        include: {
          customer: true,
          currency: true,
          items: true,
        },
      });
    }).catch((error) => {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
        if (data.expectedUpdatedAt !== undefined) throw invoiceConflict();
        throw new BadRequestException('The draft or a related record changed. Reload the invoice.');
      }
      throw error;
    });

    return this.serializeInvoice(invoice);
  }

  /**
   * Update invoice status
   */
  async updateStatus(businessId: string, id: string, status: string, expectedUpdatedAt?: string) {
    const invoice = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.invoice.findFirst({
        where: { id, businessId }, select: { total: true, status: true, updatedAt: true, _count: { select: { paymentLinks: pendingCount } } },
      });
      if (!existing) throw new NotFoundException('Invoice not found');
      const updatedAt = nextRevision(existing.updatedAt, expectedUpdatedAt);
      requireNoPendingPayment(existing._count.paymentLinks);
      if (status === 'paid' && existing.total !== 0n) {
        throw new BadRequestException('Record a payment to settle this invoice');
      }
      const sendingDraft = status === 'sent' && existing.status === 'draft';
      const closingZeroInvoice = status === 'paid' && (existing.status === 'draft' || existing.status === 'sent');
      if (!sendingDraft && !closingZeroInvoice) {
        throw new BadRequestException(`Cannot transition from ${existing.status} to ${status}`);
      }
      await captureIssuedCosts(tx, id, businessId, existing.status);
      return tx.invoice.update({
        where: { id, businessId, status: existing.status, updatedAt: existing.updatedAt },
        data: { status: status as InvoiceStatus, updatedAt },
        include: { customer: true, currency: true },
      });
    }).catch((error) => {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') throw invoiceConflict();
      throw error;
    });

    return this.serializeInvoice(invoice);
  }

  /**
   * Delete invoice (only draft)
   */
  async remove(businessId: string, id: string) {
    const existing = await this.prisma.invoice.findFirst({
      where: { id, businessId },
    });

    if (!existing) {
      throw new NotFoundException('Invoice not found');
    }

    if (existing.status !== 'draft') {
      throw new BadRequestException('Can only delete draft invoices');
    }

    const removed = await this.prisma.invoice.deleteMany({
      where: { id, businessId, status: 'draft', payments: { none: {} }, cancelledPayments: { none: {} },
        paymentLinks: { none: {} }, creditNotes: { none: {} }, salesReturns: { none: {} } },
    });
    if (!removed.count) {
      throw new BadRequestException('Only a draft without payments or checkout links can be deleted');
    }
    return { success: true };
  }

  // === Private Helpers ===

  private async checkProducts(tx: Prisma.TransactionClient, businessId: string, items: { productId?: string }[]) {
    const productIds = [...new Set(items.flatMap(item => item.productId ? [item.productId] : []))];
    if (productIds.length && await tx.product.count({ where: { businessId, id: { in: productIds } } }) !== productIds.length) {
      throw new BadRequestException('Product not found');
    }
  }

  private calculateTotals(
    items: { total: bigint }[],
    taxEnabled: boolean,
    taxRateBps: number,
    discountType?: DiscountType | null,
    discountValue = 0,
  ) {
    const subtotal = Number(items.reduce((sum, item) => sum + item.total, 0n));

    return documentTotals(subtotal, taxEnabled, taxRateBps, discountType, discountValue);
  }

  private serializeInvoice(invoice: any, includeCreditNotes = false) {
    const { creditNotes, _count, balanceUses, salesReturns, ...details } = invoice;
    const balance = creditNotes && invoice.payments ? getInvoiceBalance(invoice) : null;
    // A cash refund reduces proceeds, but does not reopen a settled invoice.
    const refundAmount = salesReturns?.reduce((sum: bigint, row: { currencyCode: string; refundAmount: bigint }) =>
      row.currencyCode === invoice.currencyCode ? sum + row.refundAmount : sum, 0n) ?? 0n;
    return {
      ...details,
      ...(_count?.items !== undefined && { _count: { items: _count.items, payments: _count.payments } }),
      ...(_count?.paymentLinks > 0 && { pendingPosting: true }),
      publicId: hasLinkAccess(invoice) ? invoice.publicId : null,
      ...(balance && {
        totalPaid: Number(balance.totalPaid), totalCredited: Number(balance.totalCredited),
        remaining: Number(balance.remaining), overpaid: Number(balance.overpaid),
      }),
      ...(balance && refundAmount > 0n && {
        refundAmount: documentAmount(refundAmount), netPaid: documentAmount(balance.totalPaid - refundAmount),
      }),
      ...(includeCreditNotes && {
        creditNotes: creditNotes.filter((note: { customerId: string; businessId: string; currencyCode: string }) =>
          note.customerId === invoice.customerId && note.businessId === invoice.businessId && note.currencyCode === invoice.currencyCode
        ).map((note: { total: bigint; appliedAmount: bigint }) => ({
          ...note, total: Number(note.total), appliedAmount: Number(note.appliedAmount),
        })),
      }),
      taxRateBps: Number(invoice.taxRateBps),
      subtotal: Number(invoice.subtotal),
      discountAmount: Number(invoice.discountAmount),
      taxAmount: Number(invoice.taxAmount),
      total: Number(invoice.total),
      items: invoice.items?.map((item: any) => ({
        ...item,
        qty: Number(item.qty),
        unitPrice: Number(item.unitPrice),
        total: Number(item.total),
        product: item.product && item.product.businessId === invoice.businessId ? {
          ...item.product,
          price: Number(item.product.price),
        } : undefined,
      })),
      payments: invoice.payments?.map((p: any) => ({
        ...(p.receiptPublicId ? paymentView(p) : p),
        ...(balanceUses?.length && p.receiptPublicId ? { canCancel: false } : {}),
        amount: Number(p.amount),
      })),
    };
  }
}
