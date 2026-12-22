import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { invoiceBalanceRelations, getInvoiceBalance } from '../invoices/invoice-balance';
import { reminderDateRange, reminderDay } from '../whatsapp/invoice-reminder';
import { ReminderType } from '@prisma/client';
import { hasLinkAccess } from '../customers/link-access';

@Injectable()
export class RemindersService {
  constructor(private prisma: PrismaService) {}

  /**
   * Get reminder templates for a business
   */
  async getTemplates(businessId: string) {
    return this.prisma.reminderTemplate.findMany({
      where: { businessId },
      orderBy: { type: 'asc' },
    });
  }

  /**
   * Update or create a reminder template
   */
  async upsertTemplate(
    businessId: string,
    type: ReminderType,
    data: { template: string },
  ) {
    return this.prisma.reminderTemplate.upsert({
      where: {
        businessId_type: { businessId, type },
      },
      create: {
        businessId,
        type,
        template: data.template,
      },
      update: {
        template: data.template,
      },
    });
  }

  /**
   * Get invoices due for reminder (for cron job)
   * H_MINUS_3: invoices due in 3 days
   * OVERDUE: invoices past due date
   */
  async getInvoicesDueForReminder(businessId: string, now = new Date()) {
    const day = reminderDay(now);
    const today = reminderDateRange(day).gte;
    const templates = await this.prisma.reminderTemplate.findMany({
      where: { businessId },
    });

    const invoices = await this.prisma.invoice.findMany({
      where: { businessId, customer: { businessId, deletedAt: null }, status: { in: ['sent', 'partial'] },
        paymentLinks: { none: { pendingPayment: { processedAt: null } } },
        OR: [{ dueDate: { lt: today } }, { dueDate: reminderDateRange(day + 3) }] },
      include: { customer: true, ...invoiceBalanceRelations },
      orderBy: { dueDate: 'asc' },
    });
    return invoices.flatMap(invoice => {
      const reminderType = invoice.dueDate < today ? 'OVERDUE' : 'H_MINUS_3';
      const template = templates.find(entry => entry.type === reminderType);
      const { remaining, totalPaid, totalCredited } = getInvoiceBalance(invoice);
      if (!template || !remaining) return [];
      const { payments, creditNotes, balanceUses, ...details } = invoice;
      return [{
        ...details, publicId: hasLinkAccess(invoice, now) ? invoice.publicId : null,
        subtotal: Number(invoice.subtotal), taxAmount: Number(invoice.taxAmount), discountAmount: Number(invoice.discountAmount),
        total: Number(invoice.total), remaining: Number(remaining),
        totalPaid: Number(totalPaid), totalCredited: Number(totalCredited), reminderType, template: template.template,
      }];
    });
  }
}
