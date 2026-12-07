import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { InvoiceNumberingService } from '../invoice-numbering/invoice-numbering.service';
import { CreateInvoiceDto, UpdateInvoiceDto } from './dto';
import { nanoid } from 'nanoid';
import { InvoiceStatus, DiscountType, Prisma } from '@prisma/client';
import { getInvoiceBalance, invoiceBalanceRelations } from './invoice-balance';
import { documentAmount, paymentViewSelect, receiptNumber } from '../payments/payment-receipt';
import { captureIssuedCosts } from './invoice-margin';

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
          _count: { select: { items: true, payments: true } },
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
        items: { include: { product: { omit: { unitCost: true, unitCostCurrencyCode: true } } } },
        payments: { select: paymentViewSelect },
        creditNotes: {
          select: {
            ...invoiceBalanceRelations.creditNotes.select, id: true, creditNoteNumber: true,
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
        business: true,
        customer: true,
        currency: true,
        items: true,
        payments: true,
        creditNotes: invoiceBalanceRelations.creditNotes,
      },
    });

    if (!invoice) {
      throw new NotFoundException('Invoice not found');
    }

    return { ...invoice, ...getInvoiceBalance(invoice) };
  }

  /**
   * Get invoice by public ID (for public links)
   */
  async findByPublicId(publicId: string) {
    const invoice = await this.prisma.invoice.findFirst({
      where: { publicId, status: { in: ['sent', 'partial', 'paid'] } },
      select: {
        invoiceNumber: true, issueDate: true, dueDate: true, status: true, notes: true,
        currencyCode: true, currencyMinorUnit: true, subtotal: true, discountAmount: true, taxAmount: true, total: true,
        businessId: true, customerId: true,
        business: { select: { name: true, address: true, bankName: true, bankAccountNumber: true, bankAccountName: true } },
        customer: { select: { name: true, businessId: true } },
        items: { select: { description: true, qty: true, unitPrice: true, total: true } },
        ...invoiceBalanceRelations,
        payments: {
          select: { receiptPublicId: true, amount: true, date: true, method: true, currencyCode: true },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        },
        paymentLinks: {
          where: { status: 'ACTIVE', paidAt: null, expiresAt: { gt: new Date() }, config: { isActive: true } },
          orderBy: { createdAt: 'desc' },
          select: { id: true, amount: true, config: { select: { businessId: true } } },
        },
      },
    });

    if (!invoice || invoice.customer.businessId !== invoice.businessId) {
      throw new NotFoundException('Invoice not found');
    }

    const { totalPaid, totalCredited, remaining, overpaid } = getInvoiceBalance(invoice);
    const collectible = invoice.status !== 'paid' && remaining > 0n;
    const link = collectible && invoice.currencyCode === 'IDR' && invoice.currencyMinorUnit === 0 && remaining <= BigInt(Number.MAX_SAFE_INTEGER)
      ? invoice.paymentLinks.find(entry => entry.config.businessId === invoice.businessId && entry.amount === remaining)
      : undefined;
    return {
      invoiceNumber: invoice.invoiceNumber, issueDate: invoice.issueDate, dueDate: invoice.dueDate,
      status: invoice.status, notes: invoice.notes, currencyCode: invoice.currencyCode, currencyMinorUnit: invoice.currencyMinorUnit,
      subtotal: documentAmount(invoice.subtotal), discountAmount: documentAmount(invoice.discountAmount), taxAmount: documentAmount(invoice.taxAmount),
      total: documentAmount(invoice.total), totalPaid: documentAmount(totalPaid), totalCredited: documentAmount(totalCredited),
      remaining: documentAmount(remaining), overpaid: documentAmount(overpaid), paymentLinkId: link?.id ?? null,
      customer: { name: invoice.customer.name },
      business: { name: invoice.business.name, address: invoice.business.address },
      receipts: invoice.payments.filter(p => p.currencyCode === invoice.currencyCode && p.amount > 0n).map(p => ({
        publicId: p.receiptPublicId, receiptNumber: receiptNumber(p.receiptPublicId),
        date: p.date, amount: documentAmount(p.amount), method: p.method,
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
  async create(businessId: string, data: CreateInvoiceDto) {
    return this.prisma.$transaction(tx => this.createWithinTransaction(tx, businessId, data));
  }

  async createWithinTransaction(tx: Prisma.TransactionClient, businessId: string, data: CreateInvoiceDto) {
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
    const { subtotal, discountAmount, taxAmount, total } = this.calculateTotals(
      data.items,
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
        items: {
          create: data.items.map((item) => ({
            productId: item.productId || null,
            description: item.description,
            qty: item.qty,
            unitPrice: BigInt(item.unitPrice),
            total: BigInt(Math.round(item.qty * item.unitPrice)),
          })),
        },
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
        where: { id, businessId }, include: { items: { select: { qty: true, unitPrice: true } } },
      });

      if (!existing) {
        throw new NotFoundException('Invoice not found');
      }

      if (existing.status !== 'draft') {
        throw new BadRequestException('Can only edit draft invoices');
      }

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
      // Monetary changes use the same version of the stored items as the draft update.
      let totals = {};
      if (data.items || data.taxEnabled !== undefined || data.taxRateBps !== undefined || data.discountType !== undefined || data.discountValue !== undefined) {
        const calculated = this.calculateTotals(
          data.items ?? existing.items.map(item => ({ qty: Number(item.qty), unitPrice: Number(item.unitPrice) })),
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
        where: { id, businessId, status: 'draft' },
        data: {
          customerId: data.customerId,
          notes: data.notes,
          issueDate: data.issueDate ? new Date(data.issueDate) : undefined,
          dueDate: data.dueDate ? new Date(data.dueDate) : undefined,
          taxEnabled: data.taxEnabled,
          taxRateBps: data.taxRateBps,
          discountType: data.discountType as DiscountType,
          discountValue: data.discountValue,
          ...totals,
          ...(data.items
            ? {
                items: {
                  create: data.items.map((item) => ({
                    productId: item.productId || null,
                    description: item.description,
                    qty: item.qty,
                    unitPrice: BigInt(item.unitPrice),
                    total: BigInt(Math.round(item.qty * item.unitPrice)),
                  })),
                },
              }
            : {}),
        },
        include: {
          customer: true,
          currency: true,
          items: true,
        },
      });
    }).catch((error) => {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
        throw new BadRequestException('The draft or a related record changed. Reload the invoice.');
      }
      throw error;
    });

    return this.serializeInvoice(invoice);
  }

  /**
   * Update invoice status
   */
  async updateStatus(businessId: string, id: string, status: string) {
    const invoice = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.invoice.findFirst({
        where: { id, businessId }, select: { total: true, status: true },
      });
      if (!existing) throw new NotFoundException('Invoice not found');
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
        where: { id, businessId, status: existing.status },
        data: { status: status as InvoiceStatus },
        include: { customer: true, currency: true },
      });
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
      where: { id, businessId, status: 'draft', payments: { none: {} }, paymentLinks: { none: {} }, creditNotes: { none: {} } },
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
    items: { qty: number; unitPrice: number }[],
    taxEnabled: boolean,
    taxRateBps: number,
    discountType?: DiscountType | null,
    discountValue = 0,
  ) {
    const subtotal = items.reduce(
      (sum, item) => sum + Math.round(item.qty * item.unitPrice),
      0,
    );

    if (!Number.isSafeInteger(subtotal) || subtotal < 0 || !Number.isSafeInteger(discountValue) ||
        discountValue < 0 || !Number.isSafeInteger(taxRateBps) || taxRateBps < 0) {
      throw new BadRequestException("Invalid invoice subtotal, discount or tax rate");
    }
    let discountAmount = 0;
    if (discountType === 'percent' && discountValue) {
      discountAmount = Number((BigInt(subtotal) * BigInt(discountValue) + 50n) / 100n);
    } else if (discountType === 'amount' && discountValue) {
      discountAmount = discountValue;
    }

    if (!Number.isSafeInteger(discountAmount) || discountAmount > subtotal) {
      throw new BadRequestException("Invalid invoice subtotal or discount");
    }
    const afterDiscount = subtotal - discountAmount;
    const taxAmount = taxEnabled
      ? Number((BigInt(afterDiscount) * BigInt(taxRateBps) + 5000n) / 10000n)
      : 0;
    const total = afterDiscount + taxAmount;

    if (!Number.isSafeInteger(total)) throw new BadRequestException("Invoice amount exceeds the supported precision");
    return { subtotal, discountAmount, taxAmount, total };
  }

  private serializeInvoice(invoice: any, includeCreditNotes = false) {
    const { creditNotes, ...details } = invoice;
    const balance = creditNotes && invoice.payments ? getInvoiceBalance(invoice) : null;
    return {
      ...details,
      ...(balance && {
        totalPaid: Number(balance.totalPaid), totalCredited: Number(balance.totalCredited),
        remaining: Number(balance.remaining), overpaid: Number(balance.overpaid),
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
        ...p,
        amount: Number(p.amount),
      })),
    };
  }
}
