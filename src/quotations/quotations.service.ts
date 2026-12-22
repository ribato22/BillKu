import { checkDocumentProducts } from '../products/document-products';
import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CreateQuotationDto, ManageQuotationLinkDto, UpdateQuotationDto } from './dto';
import { documentMoney } from '../invoices/invoice-money';
import { lineAmount } from '../invoices/line-amount';
import { documentTotals } from '../invoices/document-totals';
import { InvoicesService } from '../invoices/invoices.service';
import { Prisma, Quotation, QuotationItem } from '@prisma/client';
import { escapeHtml } from '../pdf/escape-html';
import { documentDate, documentHtml, documentItems, publicCurrency, publicDocumentLine } from '../pdf/document';
import { uploadedLogo } from '../pdf/business-logo';
import { PdfService } from '../pdf/pdf.service';
import { EmailService } from '../email/email.service';
import { WhatsAppService } from '../whatsapp/whatsapp.service';
import { AuditService } from '../audit/audit.service';
import { createHash, randomBytes } from 'node:crypto';
import { listQuotationLinks, publishSnapshot, readPublicQuotation } from './quotation-approval';
import { jakartaDateKey } from '../common/jakarta-calendar';
import { createDocumentOnce, documentAttempt } from '../common/document-request';
import { publicQuotationUrl } from '../invoices/public-invoice-url';

type PricedLine = Pick<QuotationItem, 'unitPrice' | 'total'> & { qty: number | Prisma.Decimal };

function quotationLineTotal(item: PricedLine): bigint {
  // Earlier quotations were displayed and agreed using this rounding rule.
  return item.total ?? BigInt(Math.round(Number(item.qty) * Number(item.unitPrice)));
}

function newQuotationItems(items: CreateQuotationDto['items']) {
  return items.map(item => ({
    productId: item.productId || null, description: item.description,
    qty: item.qty, unitPrice: BigInt(item.unitPrice), total: lineAmount(item.qty, item.unitPrice),
  }));
}

type Pricing = Pick<Quotation, 'discountType' | 'discountValue' | 'taxEnabled' | 'taxRateBps'>;

function pricingOf(dto: CreateQuotationDto | UpdateQuotationDto, prior?: Quotation): Pricing {
  if (prior && dto.currencyCode && dto.currencyCode !== prior.currencyCode &&
      prior.discountType === 'amount' && prior.discountValue > 0 && dto.discountValue === undefined) {
    throw new BadRequestException('Isi diskon dalam mata uang yang baru.');
  }
  return {
    discountType: dto.discountType ?? prior?.discountType ?? null,
    discountValue: dto.discountValue ?? prior?.discountValue ?? 0,
    taxEnabled: dto.taxEnabled ?? prior?.taxEnabled ?? false,
    taxRateBps: dto.taxRateBps ?? prior?.taxRateBps ?? 0,
  };
}

function quotationTotals(items: PricedLine[], pricing: Pricing) {
  const subtotal = items.reduce((sum, item) => sum + quotationLineTotal(item), 0n);
  return documentTotals(Number(subtotal), pricing.taxEnabled, pricing.taxRateBps, pricing.discountType, pricing.discountValue);
}

// Bind a replay to the exact submitted terms, even if the resulting draft is edited later.
function quotationTerms(dto: CreateQuotationDto) {
  const items = dto.items.map(item => [item.productId ?? null, item.description, item.qty, item.unitPrice]);
  const terms = [dto.customerId, new Date(dto.issueDate).toISOString(), new Date(dto.validUntil).toISOString(),
    dto.currencyCode ?? null, dto.notes ?? '', items];
  // Omitted pricing preserves the original request hash across an upgrade.
  const pricing = [dto.discountType, dto.discountValue, dto.taxEnabled, dto.taxRateBps];
  return pricing.some(v => v !== undefined) ? [...terms, pricing] : terms;
}

export type QuotationExport = Awaited<ReturnType<QuotationsService['findOneForExport']>>;

function assertCanShare(customer: { deletedAt: Date | null }) {
  if (customer.deletedAt) throw new ConflictException('Pulihkan pelanggan sebelum membuat tautan penawaran.');
}

function customerLayout(snapshot: Awaited<ReturnType<typeof readPublicQuotation>>) {
  const label = snapshot.state === 'archived' ? 'Arsip' : snapshot.state === 'accepted' ? 'Disetujui'
    : snapshot.state === 'rejected' ? 'Ditolak' : snapshot.state === 'converted' ? 'Sudah menjadi faktur' : 'Menunggu persetujuan';
  return {
    label, quotationNumber: snapshot.quotationNumber, notes: snapshot.notes,
    business: { name: snapshot.businessName, address: null, phone: null, email: null },
    customer: { name: snapshot.customerName, address: null, phone: null, email: null },
    currencyCode: snapshot.currencyCode, currency: publicCurrency(snapshot.currencyCode, snapshot.currencyMinorUnit),
    issueDate: new Date(snapshot.issueDate), validUntil: new Date(snapshot.validUntil),
    items: snapshot.items.map(publicDocumentLine), total: BigInt(snapshot.total),
    subtotal: BigInt(snapshot.subtotal ?? snapshot.total), discountAmount: BigInt(snapshot.discountAmount ?? 0),
    taxRateBps: snapshot.taxRateBps ?? 0, taxAmount: BigInt(snapshot.taxAmount ?? 0),
  };
}

function adjustmentLines(quote: QuotationExport | ReturnType<typeof customerLayout>) {
  const { format } = documentMoney(quote.currency);
  const lines: [string, string][] = [];
  if (quote.discountAmount > 0n || quote.taxAmount > 0n) lines.push(['Subtotal', format(quote.subtotal)]);
  if (quote.discountAmount > 0n) lines.push(['Diskon', '-' + format(quote.discountAmount)]);
  if (quote.taxAmount > 0n) {
    const rate = (quote.taxRateBps / 100).toLocaleString('id-ID', { maximumFractionDigits: 2 });
    lines.push([`Pajak (${rate}%)`, format(quote.taxAmount)]);
  }
  return lines;
}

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
    const totals = quotationTotals(items, quotation);
    return {
      ...quotation, currency, items, subtotal: BigInt(totals.subtotal), discountAmount: BigInt(totals.discountAmount),
      taxAmount: BigInt(totals.taxAmount), total: BigInt(totals.total),
    };
  }

  async publish(businessId: string, id: string, expectedVersion: number) {
    return this.prisma.$transaction(async tx => {
      const quote = await this.findOneForExport(businessId, id, tx);
      assertCanShare(quote.customer);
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
        include: { quotation: { select: {
          customerId: true, customer: { select: { deletedAt: true } },
          contentVersion: true, nextRevision: { select: { id: true } },
        } } },
      });
      if (!link) throw new NotFoundException('Tautan penawaran tidak ditemukan.');
      if (action === 'regenerate') {
        assertCanShare(link.quotation.customer);
        if (link.quotation.contentVersion !== link.contentVersion || link.quotation.nextRevision) {
          throw new ConflictException('Tautan versi arsip tidak dapat dibuat ulang.');
        }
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

  private async checkReferences(tx: Prisma.TransactionClient, businessId: string, customerId?: string, items?: CreateQuotationDto['items'], previous?: { productId: string | null }[]) {
    if (customerId && !await tx.customer.findFirst({ where: { id: customerId, businessId, deletedAt: null }, select: { id: true } })) {
      throw new BadRequestException('Customer not found');
    }
    await checkDocumentProducts(tx, businessId, items ?? [], previous);
  }

  creationAttempt(businessId: string, key: string) {
    return documentAttempt(this.prisma, businessId, 'quotation', key);
  }

  async create(businessId: string, dto: CreateQuotationDto, revision?: { sourceId: string; requestId: string; userId?: string }, userId?: string) {
    const payload = quotationTerms(dto);
    const revisionId = revision && createHash('sha256').update(JSON.stringify([revision.sourceId, revision.requestId, ...payload])).digest('hex');
    const create = async (tx: Prisma.TransactionClient) => {
      let previous: Quotation | undefined;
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
        previous = source;
      }
      await this.checkReferences(tx, businessId, dto.customerId, dto.items);
      const issueDate = new Date(dto.issueDate);
      const quotationNumber = await this.generateNumber(tx, businessId, issueDate);
      const currencyCode = dto.currencyCode ?? previous?.currencyCode ?? (await tx.business.findUniqueOrThrow({
        where: { id: businessId }, select: { defaultCurrencyCode: true },
      })).defaultCurrencyCode;
      if (!await tx.currency.findUnique({ where: { code: currencyCode } })) throw new BadRequestException('Unknown quotation currency');

      const pricing = pricingOf(dto, previous);
      const items = newQuotationItems(dto.items);
      quotationTotals(items, pricing);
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
          ...pricing,
          items: { create: items },
        },
        include: { ...revisionLinks, items: true, customer: true },
      });
      if (revision?.userId) await this.audit.log({
        businessId, userId: revision.userId, action: 'revise', resource: 'quotation', resourceId: created.id,
        changes: { previousQuotationId: revision.sourceId },
      }, tx);
      if (!revision && userId) await this.audit.log({
        businessId, userId, action: 'create', resource: 'quotation', resourceId: created.id,
      }, tx);
      return created;
    };

    if (!revision) {
      const result = await createDocumentOnce(this.prisma, {
        businessId, kind: 'quotation', clientRequestId: dto.clientRequestId, payload,
      }, create, (tx, id) => tx.quotation.findFirst({
        where: { id, businessId, customer: { businessId } }, include: { ...revisionLinks, items: true, customer: true },
      }));
      return this.serializeQuotation(result);
    }
    const result = await this.prisma.$transaction(create).catch(async error => {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') throw error;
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
      await this.checkReferences(tx, businessId, dto.customerId, dto.items, existing.items);
      const pricing = pricingOf(dto, existing);
      const replacement = dto.items && newQuotationItems(dto.items);
      quotationTotals(replacement ?? existing.items, pricing);
      if (replacement) {
        await tx.quotationItem.deleteMany({ where: { quotationId: id } });
        await tx.quotationItem.createMany({
          data: replacement.map(item => ({ ...item, quotationId: id })),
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
          ...pricing,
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
    const pdfHtml = this.getQuotationHtml(quotation, await uploadedLogo(quotation));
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
      adjustmentLines(quotation).map(([label, amount]) => `\n${label}: ${amount}`).join('') +
      `\n\n*Total: ${money.format(quotation.total)}*\n` +
      `Berlaku s/d: ${documentDate(quotation.validUntil)}\n` +
      (quotation.notes ? `\nCatatan: ${quotation.notes}\n` : '') +
      (publicUrl ? `\nTinjau penawaran dan berikan keputusan: ${publicUrl}` : '\nMohon konfirmasi persetujuan Anda. Terima kasih!');

    let result: { success: boolean; error?: string };

    // Try to generate PDF and send as document
    try {
      const pdfHtml = this.getQuotationHtml(quotation, await uploadedLogo(quotation));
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
        // Convert using the agreed terms, independently of the business's current defaults.
        discountType: quote.discountType ?? undefined, discountValue: quote.discountValue,
        taxEnabled: quote.taxEnabled, taxRateBps: quote.taxRateBps,
        dueDate: new Date(now.getTime() + 30 * 86400000).toISOString(),
        items: quote.items.map(item => ({
          productId: item.productId ?? undefined, description: item.description, qty: Number(item.qty), unitPrice: Number(item.unitPrice),
        })),
      }, (_item, index) => quotationLineTotal(quote.items[index]), 'stored');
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
  private serializeQuotation<T extends Quotation & { items: (QuotationItem & { product?: { price: bigint } | null })[] }>(quotation: T) {
    const { items, ...document } = quotation;
    return {
      ...document,
      ...quotationTotals(items, quotation),
      items: items.map(item => ({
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
  getQuotationHtml(quotation: QuotationExport, logoUrl?: string | null): string {
    return this.quotationHtml(quotation, logoUrl);
  }

  publicPdf(publicId: string) {
    return this.pdfService.publicDocument(async () => {
      const offer = await readPublicQuotation(this.prisma, publicId);
      if (offer.state === 'expired') throw new NotFoundException('Tautan penawaran tidak ditemukan.');
      return offer;
    }, offer => ({
      html: this.quotationHtml(customerLayout(offer)), name: 'quotation-' + offer.quotationNumber,
    }));
  }

  private quotationHtml(quotation: QuotationExport | ReturnType<typeof customerLayout>, logoUrl?: string | null) {
    const { business, customer } = quotation;
    const money = documentMoney(quotation.currency);
    return documentHtml({
      title: 'Penawaran',
      number: quotation.quotationNumber,
      logoUrl,
      businessName: business.name,
      businessAddress: business.address,
      businessPhone: business.phone,
      businessEmail: business.email,
      body: `
        <section class="parties">
          <div>
            <h2>Ditujukan kepada</h2>
            <h3>${escapeHtml(customer.name)}</h3>
            ${customer.address ? `<p>${escapeHtml(customer.address)}</p>` : ''}
            ${customer.phone ? `<p>${escapeHtml(customer.phone)}</p>` : ''}
            ${customer.email ? `<p>${escapeHtml(customer.email)}</p>` : ''}
          </div>
          <dl>
            <div><dt>Tanggal terbit</dt><dd>${documentDate(quotation.issueDate)}</dd></div>
            <div><dt>Berlaku sampai</dt><dd>${documentDate(quotation.validUntil)}</dd></div>
            <div><dt>Mata uang</dt><dd>${escapeHtml(quotation.currencyCode)}</dd></div>
          </dl>
        </section>
        <section class="highlight">
          <div><h2>Nilai penawaran</h2><strong>${escapeHtml(money.format(quotation.total))}</strong></div>
          ${'label' in quotation ? `<b>${escapeHtml(quotation.label)}</b>` : ''}
        </section>
        ${documentItems(quotation.items, money.format)}
        <table class="totals"><tbody>
          ${adjustmentLines(quotation).map(([label, amount]) =>
            `<tr><td>${escapeHtml(label)}</td><td>${escapeHtml(amount)}</td></tr>`).join('')}
          <tr class="total"><td>Total</td><td>${escapeHtml(money.format(quotation.total))}</td></tr>
        </tbody></table>
        ${quotation.notes ? `<section class="notes"><h2>Catatan</h2><p>${escapeHtml(quotation.notes)}</p></section>` : ''}
        <div class="keep">
          ${'label' in quotation ? '' : `<section class="notes">
            <h2>Syarat dan ketentuan</h2>
            <p>Penawaran ini berlaku sampai tanggal yang tertera di atas. Pembayaran sesuai kesepakatan bersama.</p>
          </section>`}
          <div class="signatures">
            <div>Hormat kami<p>${escapeHtml(business.name)}</p></div>
          </div>
          <footer><span>Penawaran harga</span><span>${escapeHtml(quotation.quotationNumber)} · billku.id</span></footer>
        </div>`,
    });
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
          ${adjustmentLines(quotation).map(([label, amount]) => `<tr>
            <td style="padding:10px;border:1px solid #ddd">${escapeHtml(label)}</td>
            <td style="padding:10px;border:1px solid #ddd">${escapeHtml(amount)}</td>
          </tr>`).join('')}
          <tr>
            <td style="padding:10px;border:1px solid #ddd"><strong>Total</strong></td>
            <td style="padding:10px;border:1px solid #ddd;color:#2563eb;font-weight:bold">${money.format(quotation.total)}</td>
          </tr>
          <tr style="background:#f1f5f9">
            <td style="padding:10px;border:1px solid #ddd"><strong>Berlaku s/d</strong></td>
            <td style="padding:10px;border:1px solid #ddd">${documentDate(quotation.validUntil)}</td>
          </tr>
        </table>
        <p>Detail penawaran dapat dilihat pada file PDF terlampir.</p>
        <p>${publicUrl ? `<a href="${escapeHtml(publicUrl)}">Tinjau penawaran dan berikan keputusan</a>` : 'Mohon konfirmasi persetujuan Anda.'}</p>
        <p style="margin-top:30px">Terima kasih,<br><strong>${escapeHtml(quotation.business.name)}</strong></p>
      </div>
    `;
  }
}
