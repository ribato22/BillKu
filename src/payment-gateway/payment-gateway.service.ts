import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  UnauthorizedException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import {
  PaymentGatewayConfig,
  PaymentGatewayProvider,
  PaymentLink,
  PaymentLinkStatus,
  InvoiceStatus,
} from '@prisma/client';
import { PaymentAdapterFactory, PaymentStatus } from './adapters';
import { CreateGatewayConfigDto, UpdateGatewayConfigDto, CreatePaymentLinkDto } from './dto';
import { randomUUID } from 'node:crypto';
import { getInvoiceBalance, invoiceBalanceRelations } from '../invoices/invoice-balance';
import { assertPeriodOpen, isPeriodClosed } from '../common/period-lock';
import { finishPendingPayment, listPendingPayments, loadPending, pendingCount, postOrHold, requireNoPendingPayment } from './pending-payment';
import { checkoutReturnUrl } from '../invoices/public-invoice-url';
import { hasLinkAccess, linkAccessSelect } from '../customers/link-access';
import { checkoutMode, matchesCheckoutMode } from './checkout-mode';

type CheckCaller = { type: 'owner'; businessId: string; userId: string } | { type: 'customer' | 'automatic' };

@Injectable()
export class PaymentGatewayService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly adapterFactory: PaymentAdapterFactory,
  ) {}

  // ============== Gateway Config Management ==============

  async getConfigs(businessId: string) {
    return this.prisma.paymentGatewayConfig.findMany({
      where: { businessId },
      orderBy: { createdAt: 'desc' },
      omit: { serverKey: true, signatureSecretKey: true },
    });
  }

  async createConfig(businessId: string, dto: CreateGatewayConfigDto) {
    // Check if adapter exists for this provider
    if (!this.adapterFactory.hasAdapter(dto.provider)) {
      throw new BadRequestException(`Provider ${dto.provider} is not yet supported`);
    }
    const serverKey = dto.serverKey?.trim();
    if (!serverKey) throw new BadRequestException('Server Key wajib diisi.');

    return this.prisma.paymentGatewayConfig.create({
      omit: { serverKey: true, signatureSecretKey: true },
      data: {
        businessId,
        provider: dto.provider,
        serverKey,
        signatureSecretKey: dto.signatureSecretKey?.trim() || undefined,
        clientKey: dto.clientKey,
        merchantId: dto.merchantId,
        isActive: dto.isActive ?? true,
        isSandbox: dto.isSandbox ?? true,
      },
    });
  }

  async updateConfig(businessId: string, configId: string, dto: UpdateGatewayConfigDto) {
    const config = await this.prisma.paymentGatewayConfig.findFirst({
      where: { id: configId, businessId },
    });

    if (!config) {
      throw new NotFoundException('Payment gateway config not found');
    }

    return this.prisma.paymentGatewayConfig.update({
      where: { id: configId },
      data: {
        ...dto,
        serverKey: dto.serverKey?.trim() || undefined,
        signatureSecretKey: dto.signatureSecretKey?.trim() || undefined,
      },
      omit: { serverKey: true, signatureSecretKey: true },
    });
  }

  async deleteConfig(businessId: string, configId: string) {
    const config = await this.prisma.paymentGatewayConfig.findFirst({
      where: { id: configId, businessId },
    });

    if (!config) {
      throw new NotFoundException('Payment gateway config not found');
    }

    return this.prisma.paymentGatewayConfig.delete({
      where: { id: configId },
      omit: { serverKey: true, signatureSecretKey: true },
    });
  }

  // ============== Payment Link Management ==============

  async createPaymentLink(businessId: string, invoiceId: string, dto: CreatePaymentLinkDto) {
    // Get invoice with customer details
    const invoice = await this.prisma.invoice.findFirst({
      where: { id: invoiceId, businessId, customer: { businessId, deletedAt: null } },
      include: { customer: true, ...invoiceBalanceRelations, _count: { select: { paymentLinks: pendingCount } } },
    });

    if (!invoice) {
      throw new NotFoundException('Invoice not found');
    }

    requireNoPendingPayment(invoice._count.paymentLinks);
    const { remaining } = getInvoiceBalance(invoice);
    if (invoice.status === InvoiceStatus.paid || remaining === 0n) {
      throw new BadRequestException('Invoice is already paid');
    }
    // Avoid inviting a customer to pay a draft we can no longer issue.
    if (invoice.status === 'draft') await assertPeriodOpen(this.prisma, businessId, invoice.issueDate);
    const config = await this.getActiveConfig(businessId, dto.provider);
    if (
      invoice.currencyCode !== 'IDR' ||
      invoice.currencyMinorUnit !== 0 ||
      !Number.isSafeInteger(Number(remaining))
    ) {
      throw new BadRequestException('Midtrans membutuhkan nominal Rupiah utuh yang dapat diproses.');
    }
    const activeLinks = await this.prisma.paymentLink.findMany({
      where: { invoiceId, status: 'ACTIVE', paidAt: null },
      include: { config: true },
      orderBy: { createdAt: 'desc' },
    });
    if (activeLinks.some(link => !matchesCheckoutMode(link))) {
      throw new ConflictException('Periksa mode Midtrans pada tautan lama sebelum membuat tautan baru.');
    }
    const current = activeLinks.find(
      (link) => link.configId === config.id && link.amount === remaining && link.expiresAt > new Date() && hasLinkAccess(link),
    );
    for (const link of activeLinks) {
      if (link.id !== current?.id) await this.cancelActiveLink(link);
    }
    if (current) {
      const latest = await this.getPaymentLink(businessId, invoiceId);
      if (latest?.id === current.id) return latest;
      throw new ConflictException('Tagihan atau tautan pembayaran sudah berubah. Muat ulang faktur.');
    }
    const externalId = `INV-${randomUUID()}`;
    const linkId = randomUUID();
    const adapter = this.adapterFactory.getAdapter(config.provider);

    const result = await adapter.createPaymentLink(
      {
        invoiceId: invoice.id,
        externalId,
        amount: Number(remaining),
        customerName: invoice.customer.name,
        customerEmail: invoice.customer.email || undefined,
        customerPhone: invoice.customer.phone || undefined,
        description: `Pembayaran ${invoice.invoiceNumber}`,
        expiryDuration: dto.expiryMinutes || 1440,
        redirectUrl: dto.redirectUrl ?? checkoutReturnUrl(linkId),
      },
      {
        serverKey: config.serverKey,
        clientKey: config.clientKey || undefined,
        merchantId: config.merchantId || undefined,
        isSandbox: config.isSandbox,
      },
    );

    try {
      return await this.prisma.$transaction(async (tx) => {
        // Writing first serializes competing checkout creations on SQLite.
        const link = await tx.paymentLink.create({
          data: {
            id: linkId,
            invoiceId,
            configId: config.id,
            externalId: result.externalId,
            checkoutSandbox: config.isSandbox,
            paymentUrl: result.paymentUrl,
            amount: remaining,
            expiresAt: result.expiresAt,
            webhookData: JSON.stringify(result.rawResponse),
          },
        });
        const latest = await tx.invoice.findUniqueOrThrow({
          where: { id: invoiceId },
          include: { customer: { select: { deletedAt: true } }, ...invoiceBalanceRelations, _count: { select: { paymentLinks: pendingCount } } },
        });
        requireNoPendingPayment(latest._count.paymentLinks);
        if (latest.status === 'draft') await assertPeriodOpen(tx, businessId, latest.issueDate);
        const other = await tx.paymentLink.findFirst({
          where: { invoiceId, status: 'ACTIVE', paidAt: null, id: { not: link.id } },
        });
        if (
          other || latest.customer.deletedAt ||
          latest.status === 'paid' ||
          latest.currencyCode !== invoice.currencyCode ||
          getInvoiceBalance(latest).remaining !== remaining
        ) {
          throw new ConflictException('Tagihan atau tautan pembayaran sudah berubah. Muat ulang faktur.');
        }
        return link;
      });
    } catch (error) {
      // The failed transaction never published this checkout URL to a customer.
      await adapter.cancelPaymentLink(result.paymentUrl, config);
      throw error;
    }
  }

  async getPaymentLink(businessId: string, invoiceId: string) {
    const invoice = await this.prisma.invoice.findFirst({
      where: { id: invoiceId, businessId },
      include: {
        ...invoiceBalanceRelations,
        _count: { select: { paymentLinks: pendingCount } },
        business: { select: { closedThrough: true } },
        paymentLinks: {
          where: {
            status: 'ACTIVE',
            paidAt: null,
            expiresAt: { gt: new Date() },
            config: { isActive: true },
          },
          include: { config: { select: { provider: true, isSandbox: true } } },
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    if (!invoice) {
      throw new NotFoundException('Invoice not found');
    }

    const { remaining } = getInvoiceBalance(invoice);
    if (invoice._count.paymentLinks) return null;
    if (invoice.status === 'draft' && isPeriodClosed(invoice.business.closedThrough, invoice.issueDate)) return null;
    if (remaining === 0n || invoice.status === 'paid' || invoice.currencyCode !== 'IDR') return null;
    return invoice.paymentLinks.find(link => link.amount === remaining && hasLinkAccess(link) && matchesCheckoutMode(link)) ?? null;
  }

  // Public method for customer payment page
  async getPaymentLinkById(linkId: string) {
    const link = await this.prisma.paymentLink.findFirst({
      where: { id: linkId },
      include: {
        pendingPayment: { select: { processedAt: true } },
        receipt: { select: { ...linkAccessSelect, receiptPublicId: true, invoiceId: true, amount: true, currencyCode: true } },
        invoice: {
          include: {
            customer: { select: { name: true, businessId: true } },
            business: { select: { name: true, address: true, closedThrough: true } },
            _count: { select: { paymentLinks: pendingCount } },
            items: { select: { description: true, qty: true, unitPrice: true, total: true } },
            salesReturns: {
              where: { reversedAt: null },
              select: { businessId: true, currencyCode: true, refundAmount: true },
            },
            ...invoiceBalanceRelations,
          },
        },
        config: {
          select: {
            provider: true,
            isSandbox: true,
            isActive: true,
            businessId: true,
          },
        },
      },
    });

    if (!link || !hasLinkAccess(link) || link.invoice.customer.businessId !== link.invoice.businessId || link.config.businessId !== link.invoice.businessId) {
      throw new NotFoundException('Payment link not found');
    }

    const balance = getInvoiceBalance(link.invoice);
    const refundAmount = link.invoice.salesReturns
      .filter(row => row.businessId === link.invoice.businessId && row.currencyCode === link.invoice.currencyCode)
      .reduce((sum, row) => sum + row.refundAmount, 0n);
    let status = link.paidAt ? PaymentLinkStatus.PAID : link.status;
    if (status === 'ACTIVE') {
      if (link.expiresAt <= new Date()) status = 'EXPIRED';
      else if (
        !link.config.isActive || !matchesCheckoutMode(link) ||
        link.invoice._count.paymentLinks > 0 ||
        (link.invoice.status === 'draft' && isPeriodClosed(link.invoice.business.closedThrough, link.invoice.issueDate)) ||
        link.invoice.status === 'paid' ||
        link.invoice.currencyCode !== 'IDR' ||
        link.invoice.currencyMinorUnit !== 0 ||
        link.amount > BigInt(Number.MAX_SAFE_INTEGER) ||
        balance.remaining !== link.amount
      )
        status = 'CANCELLED';
    }
    const issuedPaidLink = status === 'PAID' && link.invoice.status !== 'draft';
    const receipt = link.receipt;
    const invoiceAccessible = link.invoice.status !== 'draft' && hasLinkAccess(link.invoice);
    const receiptPublicId = issuedPaidLink && link.paidAt && receipt && hasLinkAccess(receipt) &&
      receipt.invoiceId === link.invoiceId && receipt.currencyCode === link.invoice.currencyCode &&
      receipt.amount === link.amount && receipt.amount > 0n ? receipt.receiptPublicId : null;
    return {
      id: link.id, receiptPublicId,
      ...(link.pendingPayment?.processedAt === null && { pendingPosting: true }),
      paymentUrl: status === 'ACTIVE' ? link.paymentUrl : null,
      amount: link.amount.toString(),
      status,
      expiresAt: link.accessExpiresAt && link.accessExpiresAt < link.expiresAt ? link.accessExpiresAt : link.expiresAt,
      paidAt: link.paidAt,
      provider: link.config.provider,
      isSandbox: checkoutMode(link),
      invoice: {
        accessible: invoiceAccessible,
        ...(link.invoice._count.paymentLinks > 0 && { pendingPosting: true }),
        publicId: issuedPaidLink && invoiceAccessible ? link.invoice.publicId : null,
        invoiceNumber: link.invoice.invoiceNumber,
        issueDate: link.invoice.issueDate,
        dueDate: link.invoice.dueDate,
        subtotal: link.invoice.subtotal.toString(),
        discountAmount: link.invoice.discountAmount.toString(),
        subtotalAfterDiscount: (link.invoice.subtotal - link.invoice.discountAmount).toString(),
        taxAmount: link.invoice.taxAmount.toString(),
        total: link.invoice.total.toString(),
        status: link.invoice.status,
        totalPaid: balance.totalPaid.toString(),
        refundAmount: refundAmount.toString(),
        netPaid: (balance.totalPaid - refundAmount).toString(),
        totalCredited: balance.totalCredited.toString(),
        remaining: balance.remaining.toString(),
        currencyMinorUnit: link.invoice.currencyMinorUnit,
        currencyCode: link.invoice.currencyCode,
        items: link.invoice.items.map((item) => ({
          description: item.description,
          qty: item.qty.toString(),
          unitPrice: item.unitPrice.toString(),
          total: item.total.toString(),
        })),
      },
      customer: {
        name: link.invoice.customer.name,
      },
      business: {
        name: link.invoice.business.name,
        address: link.invoice.business.address,
      },
    };
  }

  async cancelPaymentLink(businessId: string, linkId: string) {
    const link = await this.prisma.paymentLink.findFirst({
      where: { id: linkId },
      include: { invoice: true, config: true },
    });

    if (!link || link.invoice.businessId !== businessId) {
      throw new NotFoundException('Payment link not found');
    }

    if (link.status === 'PAID' || link.paidAt) throw new ConflictException('Tautan sudah dibayar.');
    if (link.status === 'ACTIVE') await this.cancelActiveLink(link);
    return this.prisma.paymentLink.findUniqueOrThrow({ where: { id: linkId } });
  }

  private async cancelActiveLink(link: PaymentLink & { config: PaymentGatewayConfig }) {
    if (!matchesCheckoutMode(link)) throw new ConflictException('Periksa mode Midtrans pada tautan ini.');
    const adapter = this.adapterFactory.getAdapter(link.config.provider);
    const outcome = await adapter.cancelPaymentLink(link.paymentUrl, link.config);
    let status: PaymentLinkStatus = 'CANCELLED';
    if (outcome !== 'cancelled') {
      if (!link.externalId) throw new ConflictException('Nomor transaksi Midtrans tidak tersedia.');
      const verified = await adapter.getPaymentStatus(link.externalId, link.config);
      if (verified) {
        const result = await this.applyVerifiedStatus(link, verified);
        if (result.status === 'PAID')
          throw new ConflictException('Pembayaran sudah diterima. Muat ulang faktur.');
        if (result.status !== 'ACTIVE') return;
      }
      const inactiveAttempt = !verified || verified.status === 'failed';
      if (outcome !== 'not_found' || !inactiveAttempt || link.expiresAt > new Date()) {
        throw new ConflictException(
          'Transaksi Midtrans belum ditutup. Tunggu konfirmasi sebelum mengganti tautan.',
        );
      }
      status = 'EXPIRED';
    }
    await this.prisma.paymentLink.updateMany({
      where: { id: link.id, status: 'ACTIVE', paidAt: null },
      data: { status },
    });
  }

  // ============== Webhook Processing ==============

  async listRecovery(businessId: string, userId: string) {
    const links = await this.prisma.paymentLink.findMany({
      where: { status: 'ACTIVE', paidAt: null, externalId: { not: null },
        config: { provider: 'MIDTRANS', businessId, isActive: true },
        invoice: { businessId, business: { userId }, customer: { businessId }, currencyCode: 'IDR', currencyMinorUnit: 0 } },
      select: { id: true, invoiceId: true, amount: true, lastCheckedAt: true, expiresAt: true, checkoutSandbox: true, paymentUrl: true,
        config: { select: { isSandbox: true } }, invoice: { select: { invoiceNumber: true } } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    return links.filter(row => row.amount > 0n && row.amount <= BigInt(Number.MAX_SAFE_INTEGER)).map(row => ({
      linkId: row.id, invoiceId: row.invoiceId, invoiceNumber: row.invoice.invoiceNumber,
      amount: Number(row.amount), currencyCode: 'IDR', isSandbox: checkoutMode(row),
      expiresAt: row.expiresAt, lastCheckedAt: row.lastCheckedAt,
    }));
  }

  // A redirect is a reason to ask Midtrans, never evidence of payment.
  async checkSettlement(linkId: string, caller: CheckCaller, now = new Date()) {
    const owner = caller.type === 'owner' ? { businessId: caller.businessId, business: { userId: caller.userId } } : {};
    const link = await this.prisma.paymentLink.findFirst({
      where: { id: linkId, invoice: owner, config: { provider: 'MIDTRANS' } },
      include: { config: true, pendingPayment: { select: { processedAt: true } }, invoice: {
        select: { businessId: true, customer: { select: { businessId: true } }, currencyCode: true, currencyMinorUnit: true },
      } },
    });
    if (!link || link.config.businessId !== link.invoice.businessId || link.invoice.customer.businessId !== link.invoice.businessId ||
        (caller.type === 'customer' && !hasLinkAccess(link, now))) throw new NotFoundException('Tautan pembayaran tidak tersedia.');
    if (link.paidAt || link.status === 'PAID') {
      return { status: 'PAID', ...(link.pendingPayment?.processedAt === null && { pendingPosting: true }) };
    }
    if (link.status !== 'ACTIVE') return { status: link.status };
    const invalid = !link.config.isActive || !link.externalId || !matchesCheckoutMode(link) || link.invoice.currencyCode !== 'IDR' ||
      link.invoice.currencyMinorUnit !== 0 || link.amount < 1n || link.amount > BigInt(Number.MAX_SAFE_INTEGER);
    const unique = !invalid && await this.prisma.paymentLink.count({
      where: { externalId: link.externalId, config: { provider: 'MIDTRANS' } },
    }) === 1;
    if (!unique && caller.type !== 'automatic') throw new ConflictException('Periksa mode, nomor dan nominal transaksi Midtrans.');
    // One remote status request per link per interval, including concurrent returns and restarts.
    const cutoff = new Date(now.getTime() - (caller.type === 'automatic' ? 15 * 60_000 : 15_000));
    const claim = await this.prisma.paymentLink.updateMany({
      where: { id: link.id, status: 'ACTIVE', paidAt: null, externalId: link.externalId,
        OR: [{ lastCheckedAt: null }, { lastCheckedAt: { lte: cutoff } }] },
      data: { lastCheckedAt: now },
    });
    if (!claim.count) return { status: 'WAIT' };
    // Rotate invalid legacy attempts out of this batch as well. They must
    // neither contact the provider nor starve other shops on the next run.
    if (!unique || !link.externalId) return { status: 'UNAVAILABLE' };
    const verified = await this.adapterFactory.getAdapter('MIDTRANS').getPaymentStatus(link.externalId, link.config);
    if (!verified) return { status: 'UNAVAILABLE' };
    const result = await this.applyVerifiedStatus(link, verified);
    return { status: result.status === 'ACTIVE' ? verified.status === 'failed' ? 'FAILED' : 'PENDING' : result.status,
      ...(result.pendingPosting && { pendingPosting: true }) };
  }

  async listPending(businessId: string, userId: string) {
    return listPendingPayments(this.prisma, businessId, userId);
  }

  async retryPending(businessId: string, userId: string, linkId: string) {
    const pending = await loadPending(this.prisma, businessId, userId, linkId);
    const { link } = pending;
    if (!pending.processedAt) {
      // Never hold a database transaction over a provider request.
      const adapter = this.adapterFactory.getAdapter(link.config.provider);
      const verified = await adapter.getPaymentStatus(pending.externalId, link.config);
      if (!verified) throw new ServiceUnavailableException('Status transaksi Midtrans belum tersedia.');
      await this.prisma.$transaction(tx => finishPendingPayment(tx, businessId, userId, link, verified));
    }
    return { status: 'PAID', invoiceId: link.invoiceId, linkId, pendingPosting: false };
  }

  async processWebhook(provider: PaymentGatewayProvider, payload: unknown, signature?: string) {
    const adapter = this.adapterFactory.getAdapter(provider);

    const parsed = adapter.parseWebhookPayload(payload);
    if (!parsed.isValid || !parsed.externalId || !parsed.paidAmount) {
      throw new BadRequestException('Notifikasi pembayaran tidak lengkap.');
    }
    const links = await this.prisma.paymentLink.findMany({
      where: { externalId: parsed.externalId, config: { provider } },
      include: { config: true },
      take: 2,
    });
    if (links.length !== 1) throw new NotFoundException('Tautan pembayaran tidak ditemukan atau tidak unik.');
    const [link] = links;
    if (!matchesCheckoutMode(link)) throw new ConflictException('Mode Midtrans telah berubah.');
    if (!adapter.validateWebhook(payload, signature, link.config)) {
      throw new UnauthorizedException('Tanda tangan notifikasi tidak valid.');
    }
    if (BigInt(parsed.paidAmount) !== link.amount)
      throw new BadRequestException('Nominal notifikasi tidak cocok.');
    // Midtrans signs the order, response code and amount. Read the actual payment state from its authenticated API.
    const verified = await adapter.getPaymentStatus(parsed.externalId, link.config);
    if (!verified) throw new ServiceUnavailableException('Status transaksi Midtrans belum tersedia.');
    return this.applyVerifiedStatus(link, verified);
  }

  private async applyVerifiedStatus(
    link: PaymentLink & { config: PaymentGatewayConfig },
    verified: PaymentStatus,
  ) {
    if (
      !matchesCheckoutMode(link) || verified.externalId !== link.externalId ||
      verified.currency !== 'IDR' ||
      !verified.paidAmount || !Number.isSafeInteger(verified.paidAmount) || verified.paidAmount < 1 ||
      BigInt(verified.paidAmount) !== link.amount
    ) {
      throw new BadRequestException('Detail transaksi Midtrans tidak cocok.');
    }
    const status = this.mapWebhookStatus(verified.status);
    const receipt = JSON.stringify(verified);
    return this.prisma.$transaction(async (tx) => {
      if (status === 'PAID') {
        const paidAt = verified.paidAt;
        if (!paidAt || !Number.isFinite(paidAt.getTime())) {
          throw new ServiceUnavailableException('Tanggal pembayaran Midtrans belum dapat diverifikasi.');
        }
        // A successful claim always commits with a receipt or a durable hold.
        // Replayed webhooks cannot bypass the owner's pending-payment review.
        const claimed = await tx.paymentLink.updateMany({
          where: { id: link.id, status: { not: 'PAID' }, paidAt: null },
          data: { status, paidAt, webhookData: receipt },
        });
        if (claimed.count > 0) await postOrHold(tx, link, verified);
      } else if (status === 'EXPIRED' || status === 'CANCELLED') {
        await tx.paymentLink.updateMany({
          where: { id: link.id, status: 'ACTIVE', paidAt: null },
          data: { status, webhookData: receipt },
        });
      }
      const stored = await tx.paymentLink.findUniqueOrThrow({
        where: { id: link.id },
        select: { status: true, paidAt: true, pendingPayment: { select: { processedAt: true } } },
      });
      return { success: true, status: stored.paidAt ? PaymentLinkStatus.PAID : stored.status,
        ...(stored.pendingPayment?.processedAt === null && { pendingPosting: true }) };
    });
  }

  // ============== Helper Methods ==============

  private async getActiveConfig(businessId: string, provider?: PaymentGatewayProvider) {
    const where: Record<string, unknown> = { businessId, isActive: true };
    if (provider) {
      where.provider = provider;
    }

    const config = await this.prisma.paymentGatewayConfig.findFirst({
      where,
      orderBy: { createdAt: 'desc' },
    });

    if (!config) {
      throw new BadRequestException(
        'No active payment gateway configured. Please configure a payment gateway first.',
      );
    }

    return config;
  }

  private mapWebhookStatus(status?: string): PaymentLinkStatus {
    switch (status) {
      case 'paid':
        return PaymentLinkStatus.PAID;
      case 'expired':
        return PaymentLinkStatus.EXPIRED;
      case 'cancelled':
        return PaymentLinkStatus.CANCELLED;
      default:
        return PaymentLinkStatus.ACTIVE;
    }
  }

  getSupportedProviders() {
    return this.adapterFactory.getSupportedProviders();
  }
}
