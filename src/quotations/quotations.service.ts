import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CreateQuotationDto, ManageQuotationLinkDto, UpdateQuotationDto } from './dto';
import { documentMoney } from '../invoices/invoice-money';
import { lineAmount } from '../invoices/line-amount';
import { InvoicesService } from '../invoices/invoices.service';
import { Prisma, QuotationItem } from '@prisma/client';
import { escapeHtml } from '../pdf/escape-html';
import { PdfService } from '../pdf/pdf.service';
import { EmailService } from '../email/email.service';
import { WhatsAppService } from '../whatsapp/whatsapp.service';
import { AuditService } from '../audit/audit.service';
import { createHash, randomBytes } from 'node:crypto';
import { listQuotationLinks, publishSnapshot } from './quotation-approval';
import { jakartaDateKey } from '../common/jakarta-calendar';
import { publicQuotationUrl } from '../invoices/public-invoice-url';

function quotationLineTotal(item: Pick<QuotationItem, 'qty' | 'unitPrice' | 'total'>): bigint {
  // Earlier quotations were displayed and agreed using this rounding rule.
  return item.total ?? BigInt(Math.round(Number(item.qty) * Number(item.unitPrice)));
}

function newQuotationItems(items: CreateQuotationDto['items']) {
  let subtotal = 0n;
  return items.map(item => {
    const total = lineAmount(item.qty, item.unitPrice);
    subtotal += total;
    if (subtotal > BigInt(Number.MAX_SAFE_INTEGER)) throw new BadRequestException('Quotation amount is too large');
    return {
      productId: item.productId || null, description: item.description,
      qty: item.qty, unitPrice: BigInt(item.unitPrice), total,
    };
  });
}

// Bind a replay to the exact submitted terms, even if the resulting draft is edited later.
function revisionIdFor(sourceId: string, requestId: string, dto: CreateQuotationDto) {
  const items = dto.items.map(item => [item.productId ?? null, item.description, item.qty, item.unitPrice]);
  const terms = [sourceId, requestId, dto.customerId, new Date(dto.issueDate).toISOString(), new Date(dto.validUntil).toISOString(),
    dto.currencyCode ?? null, dto.notes ?? '', items];
  return createHash('sha256').update(JSON.stringify(terms)).digest('hex');
}

export type QuotationExport = Awaited<ReturnType<QuotationsService['findOneForExport']>>;
const revisionLinks = {
  previousRevision: { select: { id: true, quotationNumber: true } },
  nextRevision: { select: { id: true, quotationNumber: true } },
  approvalLinks: {
    select: {
      contentVersion: true, decision: true, decidedAt: true, decisionSource: true, generation: true,
      revokedAt: true, accessExpiresAt: true, firstOpenedAt: true, lastOpenedAt: true,
    },
    orderBy: { contentVersion: 'desc' }, take: 1,
  },
} as const;

@Injectable()
export class QuotationsService {
  private readonly logger = new Logger(QuotationsService.name);

  constructor(
    private prisma: PrismaService,
    private pdfService: PdfService,
    private emailService: EmailService,
    private whatsAppService: WhatsAppService,
    private invoices: InvoicesService,
    private audit: AuditService,
  ) {}

  /**
   * Generate next quotation number: QUO-YYYYMM-XXXX
   */
  private async generateNumber(tx: Prisma.TransactionClient, businessId: string, issueDate: Date): Promise<string> {
    const prefix = 'QUO-' + issueDate.toISOString().slice(0, 7).replace('-', '') + '-';
    const existing = await tx.quotation.findMany({
      where: { businessId, quotationNumber: { startsWith: prefix } }, select: { quotationNumber: true },
    });
    const max = existing.reduce((largest, row) => {
      const suffix = row.quotationNumber.slice(prefix.length);
      return /^\d+$/.test(suffix) ? Math.max(largest, Number(suffix)) : largest;
    }, 0);
    return prefix + String(max + 1).padStart(4, '0');
  }

  async findAll(businessId: string, status?: string) {
    const where: Record<string, unknown> = { businessId };
    if (status) where.status = status;

    const quotations = await this.prisma.quotation.findMany({
      where,
      include: {
        ...revisionLinks,
        customer: { select: { id: true, name: true, email: true, phone: true } },
        items: true,
      },
      orderBy: { createdAt: 'desc' },
    });

    return quotations.map((q) => this.serializeQuotation(q));
  }

  async findOne(businessId: string, id: string) {
    const quotation = await this.prisma.quotation.findFirst({
      where: { id, businessId },
      include: {
        ...revisionLinks,
        customer: true,
        items: { include: { product: { omit: { unitCost: true, unitCostCurrencyCode: true, stockValue: true } } } },
      },
    });

    if (!quotation) throw new NotFoundException('Quotation not found');
    return this.serializeQuotation(quotation);
  }

  /**
   * Get quotation with business info for export (PDF)
   */
  async findOneForExport(businessId: string, id: string, db: Prisma.TransactionClient = this.prisma) {
    const quotation = await db.quotation.findFirst({
      where: { id, businessId, customer: { businessId } },
      include: {
        business: true,
        customer: true,
        items: { include: { product: true } },
      },
    });

    if (!quotation) throw new NotFoundException('Quotation not found');
    const currency = await db.currency.findUnique({ where: { code: quotation.currencyCode } });
    if (!currency) throw new BadRequestException('Unknown quotation currency');
    const items = quotation.items.map(item => ({ ...item, total: quotationLineTotal(item) }));
    const total = items.reduce((sum, item) => sum + item.total, 0n);
    return { ...quotation, currency, items, total };
  }

  async publish(businessId: string, id: string, expectedVersion: number) {
    return this.prisma.$transaction(async tx => {
      const quote = await this.findOneForExport(businessId, id, tx);
      if (quote.contentVersion !== expectedVersion) throw new ConflictException('Isi penawaran berubah. Tinjau nominal terbaru.');
      return publishSnapshot(tx, quote);
    });
  }

  listLinks(businessId: string, id: string) {
    return listQuotationLinks(this.prisma, businessId, id);
  }

  async manageLink(businessId: string, id: string, userId: string, dto: ManageQuotationLinkDto, action: 'revoke' | 'regenerate') {
    return this.prisma.$transaction(async tx => {
      const link = await tx.quotationApprovalLink.findFirst({
        where: { quotationId: id, contentVersion: dto.expectedVersion, quotation: { businessId } },
        include: { quotation: { select: { customerId: true, contentVersion: true, nextRevision: { select: { id: true } } } } },
      });
      if (!link) throw new NotFoundException('Tautan penawaran tidak ditemukan.');
      if (action === 'regenerate' && (link.quotation.contentVersion !== link.contentVersion || link.quotation.nextRevision)) {
        throw new ConflictException('Tautan versi arsip tidak dapat dibuat ulang.');
      }
      if (action === 'revoke' && link.revokedAt) return { revoked: true } as const;
      const now = new Date();
      const publicId = action === 'regenerate' ? randomBytes(32).toString('base64url') : null;
      // Advance the revision on both actions so a stale dialog cannot reactivate a revoked URL.
      const updated = await tx.quotationApprovalLink.updateMany({
        where: { publicId: link.publicId, generation: dto.expectedGeneration },
        data: {
          generation: { increment: 1 },
          ...(publicId ? { publicId, createdAt: now, firstOpenedAt: null, lastOpenedAt: null, revokedAt: null,
            accessExpiresAt: null, sharedCustomerId: link.quotation.customerId } : { revokedAt: now }),
        },
      });
      if (!updated.count) throw new ConflictException('Tautan berubah. Periksa ulang sebelum melanjutkan.');
      await this.audit.log({
        businessId, userId, resource: 'quotation', resourceId: id, action,
        changes: { contentVersion: link.contentVersion, generation: link.generation,
          firstOpenedAt: link.firstOpenedAt, lastOpenedAt: link.lastOpenedAt, revokedAt: link.revokedAt },
      }, tx);
      return publicId ? { publicId, url: publicQuotationUrl(publicId) } : { revoked: true };
    });
  }

  private async linkForDelivery(quote: QuotationExport) {
    // A self-host without a public origin can still deliver the original PDF.
    if (!publicQuotationUrl(quote.id)) return undefined;
    const link = await this.publish(quote.businessId, quote.id, quote.contentVersion);
    return publicQuotationUrl(link.publicId);
  }

  /**
   * Public accessor for generating quotation HTML (used by controller fallback)
   */
  getQuotationHtml(quotation: QuotationExport): string {
    return this.generateQuotationHtml(quotation);
  }

  private async checkReferences(tx: Prisma.TransactionClient, businessId: string, customerId?: string, items?: CreateQuotationDto['items']) {
    if (customerId && !await tx.customer.findFirst({ where: { id: customerId, businessId, deletedAt: null }, select: { id: true } })) {
      throw new BadRequestException('Customer not found');
    }
    const productIds = [...new Set((items ?? []).flatMap(item => item.productId ? [item.productId] : []))];
    if (productIds.length && await tx.product.count({ where: { businessId, id: { in: productIds } } }) !== productIds.length) {
      throw new BadRequestException('Product not found');
    }
  }

  async create(businessId: string, dto: CreateQuotationDto, revision?: { sourceId: string; requestId: string; userId?: string }) {
    const revisionId = revision && revisionIdFor(revision.sourceId, revision.requestId, dto);
    const result = await this.prisma.$transaction(async tx => {
      let sourceCurrency: string | undefined;
      if (revision) {
        const source = await tx.quotation.findFirst({
          where: { id: revision.sourceId, businessId }, include: { nextRevision: { select: { id: true } } },
        });
        if (!source) throw new NotFoundException('Quotation not found');
        if (source.nextRevision) {
          if (source.nextRevision.id !== revisionId) throw new ConflictException('Revisi sudah tersedia. Muat ulang daftar penawaran.');
          return tx.quotation.findFirstOrThrow({
            where: { id: source.nextRevision.id, businessId, revisionOfId: source.id }, include: { ...revisionLinks, items: true, customer: true },
          });
        }
        if (source.status !== 'accepted' || source.convertedInvoiceId) throw new ConflictException('Hanya penawaran yang sudah disetujui dan belum dikonversi yang dapat direvisi.');
        sourceCurrency = source.currencyCode;
      }
      await this.checkReferences(tx, businessId, dto.customerId, dto.items);
      const issueDate = new Date(dto.issueDate);
      const quotationNumber = await this.generateNumber(tx, businessId, issueDate);
      const currencyCode = dto.currencyCode ?? sourceCurrency ?? (await tx.business.findUniqueOrThrow({
        where: { id: businessId }, select: { defaultCurrencyCode: true },
      })).defaultCurrencyCode;
      if (!await tx.currency.findUnique({ where: { code: currencyCode } })) throw new BadRequestException('Unknown quotation currency');

      const created = await tx.quotation.create({
        data: {
          ...(revision && { id: revisionId, revisionOfId: revision.sourceId }),
          businessId,
          customerId: dto.customerId,
          quotationNumber,
          issueDate,
          validUntil: new Date(dto.validUntil),
          notes: dto.notes,
          currencyCode,
          items: {
            create: newQuotationItems(dto.items),
          },
        },
        include: { ...revisionLinks, items: true, customer: true },
      });
      if (revision?.userId) await this.audit.log({
        businessId, userId: revision.userId, action: 'revise', resource: 'quotation', resourceId: created.id,
        changes: { previousQuotationId: revision.sourceId },
      }, tx);
      return created;
    }).catch(async error => {
      if (!revision || !(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') throw error;
      const prior = await this.prisma.quotation.findFirst({
        where: { id: revisionId, businessId, revisionOfId: revision.sourceId }, include: { ...revisionLinks, items: true, customer: true },
      });
      if (prior) return prior;
      throw new ConflictException('Revisi berubah. Muat ulang daftar penawaran.');
    });

    return this.serializeQuotation(result);
  }

  async update(businessId: string, id: string, dto: UpdateQuotationDto, userId?: string) {
    const result = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.quotation.findFirst({
        where: { id, businessId }, include: { ...revisionLinks, items: true, customer: true },
      });
      if (!existing) throw new NotFoundException('Quotation not found');
      const { expectedVersion, status, ...terms } = dto;
      const editing = Object.values(terms).some(value => value !== undefined);
      if (existing.nextRevision || existing.convertedInvoiceId || existing.status === 'converted') {
        throw new ConflictException('Penawaran ini sudah direvisi atau dikonversi.');
      }
      if (expectedVersion !== undefined && expectedVersion !== existing.contentVersion) {
        throw new ConflictException('Isi penawaran sudah berubah. Tinjau nominal terbaru sebelum melanjutkan.');
      }
      if (existing.status === 'accepted') {
        if (!editing && status === 'accepted') return existing;
        throw new ConflictException('Penawaran sudah disetujui. Buat revisi untuk mengubahnya.');
      }
      const deciding = status === 'accepted' || status === 'rejected';
      if (deciding && jakartaDateKey(new Date()) > jakartaDateKey(existing.validUntil)) {
        throw new ConflictException('Masa berlaku penawaran sudah berakhir.');
      }
      if (existing.status === 'rejected' && status && status !== 'rejected' && !editing) {
        throw new ConflictException('Simpan perubahan pada penawaran sebelum meminta keputusan baru.');
      }
      if (deciding && (editing || (expectedVersion === undefined && (existing.revisionOfId || existing.contentVersion > 0)))) {
        throw new ConflictException('Simpan perubahan lalu konfirmasi versi penawaran yang sudah ditinjau.');
      }
      if (existing.revisionOfId && editing && expectedVersion === undefined) {
        throw new ConflictException('Muat ulang revisi sebelum mengubahnya.');
      }
      if (dto.currencyCode && !await tx.currency.findUnique({ where: { code: dto.currencyCode } })) throw new BadRequestException('Unknown quotation currency');
      if (dto.currencyCode && dto.currencyCode !== existing.currencyCode && !dto.items) throw new BadRequestException('Isi harga tiap item dalam mata uang yang baru.');
      await this.checkReferences(tx, businessId, dto.customerId, dto.items);
      // If items provided, replace them
      if (dto.items) {
        await tx.quotationItem.deleteMany({ where: { quotationId: id } });
        await tx.quotationItem.createMany({
          data: newQuotationItems(dto.items).map(item => ({ ...item, quotationId: id })),
        });
      }

      const updated = await tx.quotation.update({
        where: { id, businessId, convertedInvoiceId: null, status: existing.status, contentVersion: existing.contentVersion, nextRevision: null },
        data: {
          ...(dto.customerId && { customerId: dto.customerId }),
          ...(dto.issueDate && { issueDate: new Date(dto.issueDate) }),
          ...(dto.validUntil && { validUntil: new Date(dto.validUntil) }),
          ...(dto.notes !== undefined && { notes: dto.notes }),
          ...(dto.currencyCode && { currencyCode: dto.currencyCode }),
          ...(editing && { contentVersion: { increment: 1 }, status: 'draft' as const }),
          ...(dto.status && { status: dto.status as 'draft' | 'sent' | 'accepted' | 'rejected' }),
          ...(status === 'accepted' && { acceptedAt: new Date() }),
        },
        include: { ...revisionLinks, items: true, customer: true },
      });
      if (status === 'accepted' && userId) await this.audit.log({
        businessId, userId, action: 'update', resource: 'quotation', resourceId: id,
        changes: { status, contentVersion: updated.contentVersion, acceptedAt: updated.acceptedAt?.toISOString() },
      }, tx);
      if (deciding) {
        await tx.quotationApprovalLink.updateMany({
          where: { quotationId: id, contentVersion: updated.contentVersion, decision: null },
          data: { decision: status, decidedAt: updated.updatedAt, decisionSource: 'staff' },
        });
      }
      return updated;
    });

    return this.serializeQuotation(result);
  }

  async remove(businessId: string, id: string) {
    const removed = await this.prisma.quotation.deleteMany({
      where: { id, businessId, status: { notIn: ['accepted', 'converted'] }, convertedInvoiceId: null, revisionOfId: null, nextRevision: null, approvalLinks: { none: {} } },
    });
    if (removed.count) return;
    if (!await this.prisma.quotation.findFirst({ where: { id, businessId }, select: { id: true } })) throw new NotFoundException('Quotation not found');
    throw new ConflictException('Riwayat penawaran yang dibagikan, disetujui, direvisi, atau dikonversi harus disimpan.');
  }

  /**
   * Send quotation via email with PDF attachment
   */
  private async reviewedForDelivery(businessId: string, id: string, expectedVersion?: number) {
    const quotation = await this.findOneForExport(businessId, id);
    if (expectedVersion !== undefined && quotation.contentVersion !== expectedVersion) throw new ConflictException('Isi penawaran berubah. Tinjau nominal terbaru.');
    return quotation;
  }

  async sendViaEmail(businessId: string, id: string, expectedVersion?: number) {
    const quotation = await this.reviewedForDelivery(businessId, id, expectedVersion);
    if (!quotation.customer.email) {
      throw new NotFoundException('Pelanggan belum memiliki email');
    }

    const smtp = this.emailService.billingConfig(quotation.business);
    if (!smtp) return { success: false, error: "SMTP belum dikonfigurasi." };
    const publicUrl = await this.linkForDelivery(quotation);
    // Generate PDF
    const pdfHtml = this.generateQuotationHtml(quotation);
    const pdfBuffer = await this.pdfService.generatePdf(pdfHtml);

    // Send email with PDF attachment
    const result = await this.emailService.send({
      to: quotation.customer.email,
      subject: `Penawaran ${quotation.quotationNumber} — ${quotation.business.name}`,
      html: this.generateEmailHtml(quotation, publicUrl),
      attachments: [
        {
          filename: `${quotation.quotationNumber}.pdf`,
          content: pdfBuffer,
          contentType: 'application/pdf',
        },
      ],
    }, smtp);

    // Update status to sent
    if (result.success) {
      await this.prisma.quotation.updateMany({
        where: { id, businessId, convertedInvoiceId: null, contentVersion: quotation.contentVersion, nextRevision: null, status: { in: ['draft', 'sent'] } },
        data: { status: 'sent' },
      });
    }

    return result;
  }

  /**
   * Send quotation via WhatsApp
   */
  async sendViaWhatsApp(businessId: string, id: string, expectedVersion?: number) {
    const quotation = await this.reviewedForDelivery(businessId, id, expectedVersion);
    if (!quotation.customer.phone) {
      throw new NotFoundException('Pelanggan belum memiliki nomor telepon');
    }

    // Build WhatsApp caption message
    const money = documentMoney(quotation.currency);
    const publicUrl = await this.linkForDelivery(quotation);
    const caption =
      `*Penawaran ${quotation.quotationNumber}*\n\n` +
      `Yth. ${quotation.customer.name},\n\n` +
      `Berikut penawaran dari ${quotation.business.name}:\n\n` +
      quotation.items
        .map(
          (item, i) =>
            `${i + 1}. ${item.description}\n   ${item.qty} x ${money.format(item.unitPrice)} = *${money.format(item.total)}*`,
        )
        .join('\n\n') +
      `\n\n*Total: ${money.format(quotation.total)}*\n` +
      `Berlaku s/d: ${quotation.validUntil.toLocaleDateString('id-ID')}\n` +
      (quotation.notes ? `\nCatatan: ${quotation.notes}\n` : '') +
      (publicUrl ? `\nTinjau penawaran dan berikan keputusan: ${publicUrl}` : '\nMohon konfirmasi persetujuan Anda. Terima kasih!');

    let result: { success: boolean; error?: string };

    // Try to generate PDF and send as document
    try {
      const pdfHtml = this.generateQuotationHtml(quotation);
      const pdfBuffer = await this.pdfService.generatePdf(pdfHtml);

      result = await this.whatsAppService.sendDocument(
        businessId,
        quotation.customer.phone,
        pdfBuffer,
        `${quotation.quotationNumber}.pdf`,
        caption,
      );
    } catch (pdfError) {
      // Fallback: send text-only if PDF generation fails
      this.logger.warn(`PDF generation failed, sending text-only: ${pdfError.message}`);
      result = await this.whatsAppService.sendMessage(
        businessId,
        quotation.customer.phone,
        caption,
      );
    }

    // Only update status to sent if the message was actually delivered
    let statusUpdated = false;
    if (result.success) {
      const saved = await this.prisma.quotation.updateMany({
        where: { id, businessId, convertedInvoiceId: null, contentVersion: quotation.contentVersion, nextRevision: null, status: { in: ['draft', 'sent'] } },
        data: { status: 'sent' },
      });
      statusUpdated = saved.count === 1;
    }

    return {
      ...result,
      statusUpdated,
    };
  }


  /**
   * Send quotation via both Email and WhatsApp
   */
  async sendViaBoth(businessId: string, id: string, expectedVersion?: number) {
    const version = expectedVersion ?? (await this.findOneForExport(businessId, id)).contentVersion;
    const results = { email: { success: false, error: '' }, whatsapp: { success: false, error: '' } };

    // Send email
    try {
      const emailResult = await this.sendViaEmail(businessId, id, version);
      results.email = { success: emailResult.success, error: emailResult.error || '' };
    } catch (error) {
      results.email = { success: false, error: error instanceof Error ? error.message : 'Email gagal' };
    }

    // Send WhatsApp
    try {
      const waResult = await this.sendViaWhatsApp(businessId, id, version);
      results.whatsapp = { success: waResult.success, error: waResult.error || '' };
    } catch (error) {
      results.whatsapp = { success: false, error: error instanceof Error ? error.message : 'WhatsApp gagal' };
    }

    // Status already updated by individual methods
    return results;
  }

  /**
   * Convert quotation to invoice
   */
  async convertToInvoice(businessId: string, id: string) {
    const invoiceId = await this.prisma.$transaction(async tx => {
      const quote = await tx.quotation.findFirst({
        where: { id, businessId }, include: { items: true, nextRevision: { select: { id: true } } },
      });
      if (!quote) throw new NotFoundException('Quotation not found');
      if (quote.convertedInvoiceId) {
        const linked = await tx.invoice.findFirst({
          where: { id: quote.convertedInvoiceId, businessId }, select: { id: true },
        });
        if (!linked) throw new ConflictException('The invoice previously created from this quotation is unavailable');
        return linked.id;
      }
      if (quote.status === 'converted') throw new ConflictException('Converted quotation has no linked invoice');
      if (quote.status === 'rejected') throw new BadRequestException('Cannot convert a rejected quotation');
      if (quote.nextRevision) throw new ConflictException('Gunakan revisi terbaru dari penawaran ini.');
      if (quote.revisionOfId && quote.status !== 'accepted') throw new ConflictException('Revisi perlu disetujui sebelum dikonversi ke faktur.');
      const now = new Date();
      const invoice = await this.invoices.createWithinTransaction(tx, businessId, {
        customerId: quote.customerId, notes: quote.notes ?? undefined, currencyCode: quote.currencyCode, issueDate: now.toISOString(),
        // Quote line prices are the agreed total; conversion must not introduce an additional charge.
        taxEnabled: false,
        dueDate: new Date(now.getTime() + 30 * 86400000).toISOString(),
        items: quote.items.map(item => ({
          productId: item.productId ?? undefined, description: item.description, qty: Number(item.qty), unitPrice: Number(item.unitPrice),
        })),
      }, (_item, index) => quotationLineTotal(quote.items[index]));
      const claimed = await tx.quotation.updateMany({
        where: { id, businessId, convertedInvoiceId: null, status: quote.status, contentVersion: quote.contentVersion, nextRevision: null },
        data: { status: 'converted', convertedInvoiceId: invoice.id, convertedWithApproval: quote.status === 'accepted' },
      });
      if (!claimed.count) throw new ConflictException('Quotation changed during conversion');
      return invoice.id;
    });
    return this.invoices.findOne(businessId, invoiceId);
  }

  /**
   * Serialize quotation to convert BigInt fields to Numbers
   */
  private serializeQuotation(quotation: any) {
    return {
      ...quotation,
      items: quotation.items?.map((item: any) => ({
        ...item,
        unitPrice: Number(item.unitPrice),
        total: Number(quotationLineTotal(item)),
        product: item.product
          ? {
              ...item.product,
              price: Number(item.product.price),
            }
          : undefined,
      })),
    };
  }

  /**
   * Generate HTML for quotation PDF
   */
  private generateQuotationHtml(quotation: QuotationExport): string {
    const money = documentMoney(quotation.currency);

    const itemRows = quotation.items
      .map(
        (item, i) => `
          <tr style="background:${i % 2 === 0 ? '#ffffff' : '#f8fafc'}">
            <td style="padding:12px 16px;text-align:center;border-bottom:1px solid #e2e8f0;color:#475569;font-size:13px">${i + 1}</td>
            <td style="padding:12px 16px;border-bottom:1px solid #e2e8f0;color:#1e293b;font-size:13px;font-weight:500">${escapeHtml(item.description)}</td>
            <td style="padding:12px 16px;text-align:center;border-bottom:1px solid #e2e8f0;color:#475569;font-size:13px">${item.qty}</td>
            <td style="padding:12px 16px;text-align:right;border-bottom:1px solid #e2e8f0;color:#475569;font-size:13px">${money.format(item.unitPrice)}</td>
            <td style="padding:12px 16px;text-align:right;border-bottom:1px solid #e2e8f0;color:#1e293b;font-size:13px;font-weight:600">${money.format(item.total)}</td>
          </tr>`,
      )
      .join('');

    const issueDate = quotation.issueDate.toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' });
    const validDate = quotation.validUntil.toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' });

    return `
      <div style="font-family:'Inter','Segoe UI','Helvetica Neue',Arial,sans-serif;max-width:800px;margin:0 auto;background:#ffffff">
        <!-- Header with gradient accent -->
        <div style="background:linear-gradient(135deg,#1e40af 0%,#3b82f6 100%);padding:32px 40px;color:#ffffff">
          <table style="width:100%"><tr>
            <td style="vertical-align:top">
              <div style="font-size:11px;text-transform:uppercase;letter-spacing:3px;opacity:0.85;margin-bottom:4px;color:#ffffff">Penawaran Harga</div>
              <div style="font-size:24px;font-weight:700;letter-spacing:-0.5px;color:#ffffff">${escapeHtml(quotation.quotationNumber)}</div>
            </td>
            <td style="text-align:right;vertical-align:top">
              <div style="font-size:20px;font-weight:700;color:#ffffff">${escapeHtml(quotation.business.name)}</div>
              ${quotation.business.address ? `<div style="font-size:12px;opacity:0.85;margin-top:4px;color:#ffffff">${escapeHtml(quotation.business.address)}</div>` : ''}
            </td>
          </tr></table>
        </div>

        <div style="padding:32px 40px">
          <!-- Customer & Date info -->
          <table style="width:100%;margin-bottom:32px"><tr>
            <td style="vertical-align:top;width:60%">
              <div style="font-size:10px;text-transform:uppercase;letter-spacing:1.5px;color:#94a3b8;font-weight:600;margin-bottom:8px">Ditujukan Kepada</div>
              <div style="font-size:16px;font-weight:700;color:#0f172a;margin-bottom:4px">${escapeHtml(quotation.customer.name)}</div>
              ${quotation.customer.email ? `<div style="font-size:13px;color:#64748b;margin-bottom:2px">${escapeHtml(quotation.customer.email)}</div>` : ''}
              ${quotation.customer.phone ? `<div style="font-size:13px;color:#64748b;margin-bottom:2px">${escapeHtml(quotation.customer.phone)}</div>` : ''}
              ${quotation.customer.address ? `<div style="font-size:13px;color:#64748b;line-height:1.4">${escapeHtml(quotation.customer.address)}</div>` : ''}
            </td>
            <td style="vertical-align:top;text-align:right">
              <table style="margin-left:auto">
                <tr>
                  <td style="padding:4px 12px 4px 0;font-size:12px;color:#94a3b8;text-align:right">Tanggal</td>
                  <td style="padding:4px 0;font-size:13px;color:#0f172a;font-weight:600">${issueDate}</td>
                </tr>
                <tr>
                  <td style="padding:4px 12px 4px 0;font-size:12px;color:#94a3b8;text-align:right">Berlaku s/d</td>
                  <td style="padding:4px 0;font-size:13px;color:#0f172a;font-weight:600">${validDate}</td>
                </tr>
              </table>
            </td>
          </tr></table>

          <!-- Items Table -->
          <table style="width:100%;border-collapse:collapse;margin-bottom:24px">
            <thead>
              <tr>
                <th style="padding:14px 16px;text-align:center;font-size:11px;text-transform:uppercase;letter-spacing:1px;color:#64748b;font-weight:600;border-bottom:2px solid #1e40af;background:#f1f5f9;width:50px">No</th>
                <th style="padding:14px 16px;text-align:left;font-size:11px;text-transform:uppercase;letter-spacing:1px;color:#64748b;font-weight:600;border-bottom:2px solid #1e40af;background:#f1f5f9">Deskripsi</th>
                <th style="padding:14px 16px;text-align:center;font-size:11px;text-transform:uppercase;letter-spacing:1px;color:#64748b;font-weight:600;border-bottom:2px solid #1e40af;background:#f1f5f9;width:60px">Qty</th>
                <th style="padding:14px 16px;text-align:right;font-size:11px;text-transform:uppercase;letter-spacing:1px;color:#64748b;font-weight:600;border-bottom:2px solid #1e40af;background:#f1f5f9;width:150px">Harga Satuan</th>
                <th style="padding:14px 16px;text-align:right;font-size:11px;text-transform:uppercase;letter-spacing:1px;color:#64748b;font-weight:600;border-bottom:2px solid #1e40af;background:#f1f5f9;width:150px">Total</th>
              </tr>
            </thead>
            <tbody>${itemRows}</tbody>
          </table>

          <!-- Total Section -->
          <table style="width:100%;margin-bottom:32px"><tr>
            <td style="width:60%"></td>
            <td>
              <table style="width:100%;border-collapse:collapse">
                <tr>
                  <td style="padding:16px 20px;text-align:right;font-size:14px;font-weight:600;color:#475569;background:#f1f5f9;border-radius:8px 0 0 8px">Total</td>
                  <td style="padding:16px 20px;text-align:right;font-size:18px;font-weight:800;color:#1e40af;background:#f1f5f9;border-radius:0 8px 8px 0;white-space:nowrap">${money.format(quotation.total)}</td>
                </tr>
              </table>
            </td>
          </tr></table>

          ${quotation.notes ? `
          <!-- Notes -->
          <div style="margin-bottom:32px;padding:16px 20px;background:#f8fafc;border-left:4px solid #3b82f6;border-radius:0 8px 8px 0">
            <div style="font-size:11px;text-transform:uppercase;letter-spacing:1px;color:#94a3b8;font-weight:600;margin-bottom:6px">Catatan</div>
            <div style="font-size:13px;color:#334155;line-height:1.6">${escapeHtml(quotation.notes)}</div>
          </div>` : ''}

          <!-- Terms -->
          <div style="margin-bottom:32px;padding:20px;border:1px solid #e2e8f0;border-radius:8px">
            <div style="font-size:11px;text-transform:uppercase;letter-spacing:1px;color:#94a3b8;font-weight:600;margin-bottom:8px">Syarat & Ketentuan</div>
            <div style="font-size:12px;color:#64748b;line-height:1.6">
              1. Harga sudah termasuk pajak kecuali disebutkan lain.<br>
              2. Penawaran ini berlaku sampai tanggal yang tertera di atas.<br>
              3. Pembayaran sesuai kesepakatan bersama.
            </div>
          </div>

          <!-- Signature Area -->
          <table style="width:100%;margin-top:20px"><tr>
            <td style="width:50%"></td>
            <td style="text-align:center;padding:20px">
              <div style="font-size:13px;color:#475569;margin-bottom:60px">Hormat kami,</div>
              <div style="font-size:14px;font-weight:700;color:#0f172a">${escapeHtml(quotation.business.name)}</div>
            </td>
          </tr></table>
        </div>

        <!-- Footer -->
        <div style="border-top:1px solid #e2e8f0;padding:16px 40px;text-align:center">
          <div style="font-size:10px;color:#94a3b8;letter-spacing:0.5px">Dokumen ini dibuat secara otomatis oleh BillKu • ${escapeHtml(quotation.quotationNumber)}</div>
        </div>
      </div>
    `;
  }

  /**
   * Generate HTML email body
   */
  private generateEmailHtml(quotation: QuotationExport, publicUrl?: string): string {
    const money = documentMoney(quotation.currency);
    return `
      <div style="font-family:'Segoe UI',sans-serif;max-width:600px;margin:0 auto">
        <h2 style="color:#2563eb">Penawaran ${escapeHtml(quotation.quotationNumber)}</h2>
        <p>Yth. ${escapeHtml(quotation.customer.name)},</p>
        <p>Terima kasih atas kepercayaan Anda. Berikut kami lampirkan penawaran dari <strong>${escapeHtml(quotation.business.name)}</strong>.</p>
        <table style="width:100%;border-collapse:collapse;margin:20px 0">
          <tr style="background:#f1f5f9">
            <td style="padding:10px;border:1px solid #ddd"><strong>No. Penawaran</strong></td>
            <td style="padding:10px;border:1px solid #ddd">${escapeHtml(quotation.quotationNumber)}</td>
          </tr>
          <tr>
            <td style="padding:10px;border:1px solid #ddd"><strong>Total</strong></td>
            <td style="padding:10px;border:1px solid #ddd;color:#2563eb;font-weight:bold">${money.format(quotation.total)}</td>
          </tr>
          <tr style="background:#f1f5f9">
            <td style="padding:10px;border:1px solid #ddd"><strong>Berlaku s/d</strong></td>
            <td style="padding:10px;border:1px solid #ddd">${quotation.validUntil.toLocaleDateString('id-ID')}</td>
          </tr>
        </table>
        <p>Detail penawaran dapat dilihat pada file PDF terlampir.</p>
        <p>${publicUrl ? `<a href="${escapeHtml(publicUrl)}">Tinjau penawaran dan berikan keputusan</a>` : 'Mohon konfirmasi persetujuan Anda.'}</p>
        <p style="margin-top:30px">Terima kasih,<br><strong>${escapeHtml(quotation.business.name)}</strong></p>
      </div>
    `;
  }
}
