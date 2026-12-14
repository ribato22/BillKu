import { BadRequestException, Body, Controller, Param, Post, UseGuards, ServiceUnavailableException } from '@nestjs/common';
import { IsEmail, IsOptional, IsString } from 'class-validator';
import { EmailService } from './email.service';
import { InvoicesService } from '../invoices/invoices.service';
import { InvoicePdfService } from '../invoices/invoice-pdf.service';
import { invoiceMoney } from '../invoices/invoice-money';
import { publicInvoiceUrl } from '../invoices/public-invoice-url';
import { reminderDay } from '../whatsapp/invoice-reminder';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser, CurrentUserData } from '../auth/decorators';

class SendInvoiceEmailDto {
  @IsString()
  invoiceId!: string;

  @IsOptional()
  @IsEmail()
  emailOverride?: string;
}

@Controller('notifications')
@UseGuards(JwtAuthGuard)
export class NotificationsController {
  constructor(private readonly email: EmailService, private readonly invoices: InvoicesService, private readonly pdf: InvoicePdfService) {}

  @Post('send-invoice')
  sendInvoiceEmail(@CurrentUser() user: CurrentUserData, @Body() dto: SendInvoiceEmailDto) {
    return this.deliver(user.businessId, dto.invoiceId, false, dto.emailOverride);
  }

  @Post('send-reminder/:invoiceId')
  sendReminder(@CurrentUser() user: CurrentUserData, @Param('invoiceId') id: string) {
    return this.deliver(user.businessId, id, true);
  }

  private async deliver(businessId: string, id: string, reminder: boolean, override?: string) {
    const invoice = await this.invoices.findOneForExport(businessId, id);
    if (!['sent', 'partial', 'paid'].includes(invoice.status)) throw new BadRequestException('Terbitkan faktur sebelum mengirim email.');
    const to = invoice.customer.email?.trim();
    if (!to || (override && override.trim().toLowerCase() !== to.toLowerCase())) throw new BadRequestException('Gunakan alamat email pelanggan yang tercatat pada faktur.');
    const days = reminderDay(new Date()) - reminderDay(invoice.dueDate);
    if (reminder && (invoice.status === 'paid' || invoice.remaining <= 0n || days < 1)) throw new BadRequestException('Pengingat memerlukan sisa tagihan yang sudah lewat jatuh tempo.');
    if (!invoice.publicId) throw new BadRequestException('Tautan faktur tidak aktif. Perbarui tautan sebelum mengirim email.');
    const invoiceUrl = publicInvoiceUrl(invoice.publicId);
    if (!invoiceUrl) throw new ServiceUnavailableException('Alamat web publik BillKu belum dikonfigurasi.');
    const smtp = this.email.billingConfig(invoice.business);
    if (!smtp) throw new ServiceUnavailableException({ code: 'SMTP_UNCONFIGURED', message: 'SMTP belum dikonfigurasi.' });
    const result = await this.email.sendBillingEmail({
      to, businessName: invoice.business.name, customerName: invoice.customer.name, invoiceNumber: invoice.invoiceNumber,
      total: invoiceMoney(invoice, invoice.total), remaining: invoiceMoney(invoice, invoice.remaining),
      dueDate: invoice.dueDate.toLocaleDateString('id-ID', { timeZone: 'Asia/Jakarta' }), invoiceUrl,
      daysOverdue: reminder ? days : undefined, pdfBuffer: reminder ? undefined : await this.pdf.render(invoice),
    }, smtp);
    if (!result.success) throw new ServiceUnavailableException(result.error);
    return { data: result };
  }
}
