import { documentMoney } from '../invoices/invoice-money';
import { documentDate } from '../pdf/document';
import { prepareTemplate, uploadedLogo } from '../pdf/business-logo';
import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  Header,
  Res,
} from '@nestjs/common';
import { Response } from 'express';
import { QuotationsService, type QuotationExport } from './quotations.service';
import { CreateQuotationDto, CreateQuotationRevisionDto, UpdateQuotationDto, PublishQuotationDto, ManageQuotationLinkDto, QuotationDecisionDto, SendQuotationDto } from './dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser, CurrentUserData, Public } from '../auth/decorators';
import { PrismaService } from '../prisma/prisma.service';
import { publicQuotationUrl } from '../invoices/public-invoice-url';
import { readPublicQuotation, decidePublicQuotation, recordQuotationOpen } from './quotation-approval';
import { AuditService } from '../audit/audit.service';
import { InvoiceTemplatesService } from '../invoice-templates/invoice-templates.service';
import { PdfService } from '../pdf/pdf.service';

@Controller('quotations')
@UseGuards(JwtAuthGuard)
export class QuotationsController {
  constructor(
    private readonly quotationsService: QuotationsService,
    private readonly auditService: AuditService,
    private readonly invoiceTemplatesService: InvoiceTemplatesService,
    private readonly pdfService: PdfService,
  ) {}

  @Get()
  async findAll(
    @CurrentUser() user: CurrentUserData,
    @Query('status') status?: string,
  ) {
    const data = await this.quotationsService.findAll(user.businessId, status);
    return { data };
  }

  @Get('creation-attempts/:key')
  @Header('Cache-Control', 'private, no-store')
  async creationAttempt(@CurrentUser() user: CurrentUserData, @Param('key') key: string) {
    return { data: await this.quotationsService.creationAttempt(user.businessId, key) };
  }

  @Get(':id')
  async findOne(
    @CurrentUser() user: CurrentUserData,
    @Param('id') id: string,
  ) {
    const data = await this.quotationsService.findOne(user.businessId, id);
    return { data };
  }

  @Post()
  async create(
    @CurrentUser() user: CurrentUserData,
    @Body() dto: CreateQuotationDto,
  ) {
    const data = await this.quotationsService.create(user.businessId, dto, undefined, user.userId);
    return { data };
  }

  @Post(':id/revisions')
  async revise(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: CreateQuotationRevisionDto) {
    const data = await this.quotationsService.create(user.businessId, dto, { sourceId: id, requestId: dto.requestId, userId: user.userId });
    return { data };
  }

  @Post(':id/approval-link')
  async publish(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: PublishQuotationDto) {
    const link = await this.quotationsService.publish(user.businessId, id, dto.expectedVersion);
    return { data: { ...link, url: publicQuotationUrl(link.publicId) } };
  }

  @Get(':id/approval-links')
  @Header('Cache-Control', 'private, no-store')
  async listLinks(@CurrentUser() user: CurrentUserData, @Param('id') id: string) {
    return { data: await this.quotationsService.listLinks(user.businessId, id) };
  }

  @Post(':id/approval-links/revoke')
  async revokeLink(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: ManageQuotationLinkDto) {
    return { data: await this.quotationsService.manageLink(user.businessId, id, user.userId, dto, 'revoke') };
  }

  @Post(':id/approval-links/regenerate')
  @Header('Cache-Control', 'private, no-store')
  async regenerateLink(@CurrentUser() user: CurrentUserData, @Param('id') id: string, @Body() dto: ManageQuotationLinkDto) {
    return { data: await this.quotationsService.manageLink(user.businessId, id, user.userId, dto, 'regenerate') };
  }

  @Patch(':id')
  async update(
    @CurrentUser() user: CurrentUserData,
    @Param('id') id: string,
    @Body() dto: UpdateQuotationDto,
  ) {
    const data = await this.quotationsService.update(user.businessId, id, dto, user.userId);
    if (dto.status !== 'accepted') await this.auditService.log({
      businessId: user.businessId,
      userId: user.userId,
      action: 'update',
      resource: 'quotation',
      resourceId: id,
      changes: dto as unknown as Record<string, unknown>,
    });
    return { data };
  }

  @Delete(':id')
  async remove(
    @CurrentUser() user: CurrentUserData,
    @Param('id') id: string,
  ) {
    await this.quotationsService.remove(user.businessId, id);
    await this.auditService.log({
      businessId: user.businessId,
      userId: user.userId,
      action: 'delete',
      resource: 'quotation',
      resourceId: id,
    });
    return { data: { success: true } };
  }

  @Post(':id/convert')
  async convertToInvoice(
    @CurrentUser() user: CurrentUserData,
    @Param('id') id: string,
  ) {
    const data = await this.quotationsService.convertToInvoice(user.businessId, id);
    await this.auditService.log({
      businessId: user.businessId,
      userId: user.userId,
      action: 'convert-to-invoice',
      resource: 'quotation',
      resourceId: id,
    });
    return { data };
  }

  @Post(':id/send-email')
  async sendViaEmail(
    @CurrentUser() user: CurrentUserData,
    @Param('id') id: string,
    @Body() dto: SendQuotationDto,
  ) {
    const result = await this.quotationsService.sendViaEmail(user.businessId, id, dto.expectedVersion);
    return { data: result };
  }

  @Post(':id/send-whatsapp')
  async sendViaWhatsApp(
    @CurrentUser() user: CurrentUserData,
    @Param('id') id: string,
    @Body() dto: SendQuotationDto,
  ) {
    const result = await this.quotationsService.sendViaWhatsApp(user.businessId, id, dto.expectedVersion);
    return { data: result };
  }

  @Post(':id/send-both')
  async sendViaBoth(
    @CurrentUser() user: CurrentUserData,
    @Param('id') id: string,
    @Body() dto: SendQuotationDto,
  ) {
    const result = await this.quotationsService.sendViaBoth(user.businessId, id, dto.expectedVersion);
    return { data: result };
  }

  /**
   * GET /quotations/:id/pdf
   * Download quotation as PDF — uses custom template if available
   */
  @Get(':id/pdf')
  async downloadPdf(
    @CurrentUser() user: CurrentUserData,
    @Param('id') id: string,
    @Query('templateId') templateId: string | undefined,
    @Res() res: Response,
  ) {
    const quotation = await this.quotationsService.findOneForExport(user.businessId, id);

    let pdfBuffer: Buffer;
    let template: any = null;

    try {
      template = templateId
        ? await this.invoiceTemplatesService.findOne(user.businessId, templateId)
        : await this.invoiceTemplatesService.getDefault(user.businessId);
    } catch {
      // Template not found, will fallback
    }

    if (template?.htmlBody) {
      // Change labels only. Preserve attributes, CSS selectors and {{invoiceNumber}}.
      const tplHtml = (await prepareTemplate(template.htmlBody, quotation)).replace(
        /<style\b[^>]*>[\s\S]*?<\/style>|<[^>]*>|\{\{[^}]+\}\}|\binvoice\b|\bjatuh tempo\b/gi,
        token => {
          if (token.startsWith('<') || token.startsWith('{')) return token;
          if (token.toLowerCase() === 'jatuh tempo') return 'Berlaku Sampai';
          return token === 'INVOICE' ? 'PENAWARAN' : 'Penawaran';
        },
      );

      const variables = this.buildQuotationVariables(quotation);
      pdfBuffer = await this.pdfService.generateInvoicePdf(tplHtml, variables);
    } else {
      const html = this.quotationsService.getQuotationHtml(quotation, await uploadedLogo(quotation));
      pdfBuffer = await this.pdfService.generatePdf(html);
    }

    const number = quotation.quotationNumber || 'quotation';
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="penawaran-${number}.pdf"`,
      'Content-Length': pdfBuffer.length,
    });

    res.send(pdfBuffer);
  }

  /**
   * Build template variables from quotation data for mustache substitution
   */
  private buildQuotationVariables(quotation: QuotationExport): Record<string, string> {
    const money = documentMoney(quotation.currency);

    const items = quotation.items.map((item, index) => ({
      itemNumber: String(index + 1),
      description: item.description || item.product?.name || '',
      qty: item.qty.toString(),
      unitPrice: money.format(item.unitPrice),
      total: money.format(item.total),
    }));

    return {
      businessName: quotation.business?.name || '',
      businessAddress: quotation.business?.address || '',
      businessPhone: quotation.business?.phone || '',
      businessEmail: quotation.business?.email || '',
      invoiceNumber: quotation.quotationNumber || '',
      issueDate: documentDate(quotation.issueDate),
      dueDate: quotation.validUntil ? documentDate(quotation.validUntil) : '',
      customerName: quotation.customer?.name || '',
      customerAddress: quotation.customer?.address || '',
      customerEmail: quotation.customer?.email || '',
      customerPhone: quotation.customer?.phone || '',
      notes: quotation.notes ?? '',
      // A quotation has no payments, credits or outstanding balance.
      totalPaid: '—',
      totalCredited: '—',
      remaining: '—',
      currencySymbol: money.symbol,
      subtotal: money.amount(quotation.subtotal),
      taxAmount: money.amount(quotation.taxAmount),
      discount: money.amount(quotation.discountAmount),
      grandTotal: money.amount(quotation.total),
      bankName: quotation.business?.bankName || '',
      bankAccountNumber: quotation.business?.bankAccountNumber || '',
      bankAccountName: quotation.business?.bankAccountName || '',
      __items_json: JSON.stringify(items),
    };
  }
}

@Controller('quotation-approvals')
export class QuotationApprovalsController {
  constructor(private readonly db: PrismaService, private readonly quotations: QuotationsService) {}

  @Public()
  @Get(':publicId')
  @Header('Cache-Control', 'private, no-store')
  async find(@Param('publicId') publicId: string) {
    return { data: await readPublicQuotation(this.db, publicId) };
  }

  @Public()
  @Get(':publicId/pdf')
  @Header('Cache-Control', 'private, no-store')
  @Header('X-Robots-Tag', 'noindex, nofollow')
  publicPdf(@Param('publicId') publicId: string) {
    return this.quotations.publicPdf(publicId);
  }

  @Public()
  @Post(':publicId/opened')
  @Header('Cache-Control', 'private, no-store')
  async opened(@Param('publicId') publicId: string) {
    await recordQuotationOpen(this.db, publicId);
    return { recorded: true };
  }

  @Public()
  @Post(':publicId/decision')
  @Header('Cache-Control', 'private, no-store')
  async decide(@Param('publicId') publicId: string, @Body() dto: QuotationDecisionDto) {
    return { data: await decidePublicQuotation(this.db, publicId, dto.decision) };
  }
}
