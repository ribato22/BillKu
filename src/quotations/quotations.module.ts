import { Module } from '@nestjs/common';
import { QuotationsService } from './quotations.service';
import { QuotationsController, QuotationApprovalsController } from './quotations.controller';
import { InvoicesModule } from '../invoices/invoices.module';
import { PdfModule } from '../pdf/pdf.module';
import { EmailModule } from '../email/email.module';
import { WhatsAppModule } from '../whatsapp/whatsapp.module';
import { AuditModule } from '../audit/audit.module';
import { InvoiceTemplatesModule } from '../invoice-templates/invoice-templates.module';

@Module({
  imports: [InvoicesModule, PdfModule, EmailModule, WhatsAppModule, AuditModule, InvoiceTemplatesModule],
  providers: [QuotationsService],
  controllers: [QuotationsController, QuotationApprovalsController],
  exports: [QuotationsService],
})
export class QuotationsModule {}

