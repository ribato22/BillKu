import { Roles } from '../roles/decorators/roles.decorator';
import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Param,
  Body,
  Query,
  UseGuards,
  Res,
  Header,
} from '@nestjs/common';
import { Response } from 'express';
import { InvoicesService } from './invoices.service';
import { InvoicePdfService } from './invoice-pdf.service';
import { InvoiceTemplateService } from './invoice-template.service';
import { PrismaService } from '../prisma/prisma.service';
import { CreateInvoiceDto, UpdateInvoiceDto, UpdateInvoiceStatusDto } from './dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser, CurrentUserData, Public } from '../auth/decorators';
import { AuditService } from '../audit/audit.service';
import { readInvoiceMargin } from './invoice-margin';
import { jakartaDateKey } from '../common/jakarta-calendar';
import { exportIssuedTax } from '../tax/issued-tax';

@Controller('invoices')
@UseGuards(JwtAuthGuard)
export class InvoicesController {
  constructor(
    private readonly invoicesService: InvoicesService,
    private readonly invoiceTemplateService: InvoiceTemplateService,
    private readonly invoicePdf: InvoicePdfService,
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
  ) {}

  /**
   * GET /invoices/export/efaktur
   * Export the FK header and one row per issued taxable invoice.
   */
  @Get('export/efaktur')
  async exportEfaktur(
    @CurrentUser() user: CurrentUserData,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Res() res?: Response,
    @Query('currencyCode') currencyCode?: string,
    @Query('expectedVersion') expectedVersion?: string,
  ) {
    const result = await exportIssuedTax(this.prisma, user.businessId, { from, to, currencyCode, expectedVersion }, 'invoices');
    const suffix = result.currencyCode === 'IDR' ? '' : '-' + result.currencyCode;
    if (res) {
      res.set({
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="efaktur-export${suffix}-${jakartaDateKey(new Date())}.csv"`,
      });
      res.send(result.csv);
    }
  }

  /**
   * GET /invoices
   * List invoices with pagination
   */
  @Get()
  @Roles('admin', 'staff')
  async findAll(
    @CurrentUser() user: CurrentUserData,
    @Query('page') page?: number,
    @Query('pageSize') pageSize?: number,
    @Query('status') status?: string | string[],
    @Query('customerId') customerId?: string,
  ) {
    return this.invoicesService.findAll(user.businessId, {
      page,
      pageSize,
      status,
      customerId,
    });
  }

  /**
   * GET /invoices/:id
   * Get invoice details
   */
  @Get(':id')
  @Roles('admin', 'staff')
  async findOne(
    @CurrentUser() user: CurrentUserData,
    @Param('id') id: string,
  ) {
    const invoice = await this.invoicesService.findOne(user.businessId, id);
    return { data: invoice };
  }

  @Get(':id/margin')
  @Roles('owner')
  @Header('Cache-Control', 'private, no-store')
  async margin(@CurrentUser() user: CurrentUserData, @Param('id') id: string) {
    return { data: await readInvoiceMargin(this.prisma, id, user.businessId, user.userId) };
  }

  /**
   * GET /invoices/:id/pdf
   * Download invoice as PDF â€” uses the user's custom template if available
   */
  @Get(':id/pdf')
  @Roles('admin', 'staff')
  async downloadPdf(
    @CurrentUser() user: CurrentUserData,
    @Param('id') id: string,
    @Query('templateId') templateId: string | undefined,
    @Res() res: Response,
  ) {
    const invoice = await this.invoicesService.findOneForExport(user.businessId, id);

    const pdfBuffer = await this.invoicePdf.render(invoice, templateId);

    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="invoice-${invoice.invoiceNumber}.pdf"`,
      'Content-Length': pdfBuffer.length,
    });

    res.send(pdfBuffer);
  }

  /**
   * GET /invoices/:id/csv
   * Download invoice as CSV
   */
  @Get(':id/csv')
  async downloadCsv(
    @CurrentUser() user: CurrentUserData,
    @Param('id') id: string,
    @Res() res: Response,
  ) {
    const invoice = await this.invoicesService.findOneForExport(user.businessId, id);
    const csv = this.invoiceTemplateService.generateCsv(invoice);

    res.set({
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="invoice-${invoice.invoiceNumber}.csv"`,
    });

    res.send(csv);
  }

  /**
   * POST /invoices
   * Create a new invoice
   */
  @Post()
  async create(
    @CurrentUser() user: CurrentUserData,
    @Body() dto: CreateInvoiceDto,
  ) {
    const invoice = await this.invoicesService.create(user.businessId, dto, user.userId);
    return { data: invoice };
  }

  /**
   * PATCH /invoices/:id
   * Update invoice (draft only)
   */
  @Patch(':id')
  async update(
    @CurrentUser() user: CurrentUserData,
    @Param('id') id: string,
    @Body() dto: UpdateInvoiceDto,
  ) {
    const invoice = await this.invoicesService.update(user.businessId, id, dto);
    await this.auditService.log({
      businessId: user.businessId,
      userId: user.userId,
      action: 'update',
      resource: 'invoice',
      resourceId: id,
      changes: dto as unknown as Record<string, unknown>,
    });
    return { data: invoice };
  }

  /**
   * PATCH /invoices/:id/status
   * Update invoice status
   */
  @Patch(':id/status')
  async updateStatus(
    @CurrentUser() user: CurrentUserData,
    @Param('id') id: string,
    @Body() dto: UpdateInvoiceStatusDto,
  ) {
    const invoice = await this.invoicesService.updateStatus(
      user.businessId,
      id,
      dto.status,
      dto.expectedUpdatedAt,
    );
    await this.auditService.log({
      businessId: user.businessId,
      userId: user.userId,
      action: 'update',
      resource: 'invoice',
      resourceId: id,
      changes: { status: dto.status },
    });
    return { data: invoice };
  }

  /**
   * DELETE /invoices/:id
   * Delete invoice (draft only)
   */
  @Delete(':id')
  async remove(
    @CurrentUser() user: CurrentUserData,
    @Param('id') id: string,
  ) {
    await this.invoicesService.remove(user.businessId, id);
    await this.auditService.log({
      businessId: user.businessId,
      userId: user.userId,
      action: 'delete',
      resource: 'invoice',
      resourceId: id,
    });
    return { data: { success: true } };
  }

  /**
   * GET /invoices/public/:publicId
   * Get invoice by public ID (no auth required)
   */
  @Public()
  @Header('Cache-Control', 'private, no-store')
  @Header('X-Robots-Tag', 'noindex, nofollow')
  @Get('public/:publicId')
  async findByPublicId(@Param('publicId') publicId: string) {
    const invoice = await this.invoicesService.findByPublicId(publicId);
    return { data: invoice };
  }

  @Public()
  @Header('Cache-Control', 'private, no-store')
  @Header('X-Robots-Tag', 'noindex, nofollow')
  @Get('public/:publicId/pdf')
  publicPdf(@Param('publicId') publicId: string) {
    return this.invoicePdf.renderPublic(() => this.invoicesService.findByPublicId(publicId));
  }
}

