import type { Prisma } from '@prisma/client';
import { jakartaDateRange, jakartaDay } from '../common/jakarta-calendar';
import { getInvoiceBalance, invoiceBalanceRelations } from '../invoices/invoice-balance';
import { pendingCount } from '../payment-gateway/pending-payment';

const lookback = 7;

// Runs on wake and reconnect as well as the hourly Jakarta schedule.
export function inReminderHours(now: Date) {
  const hour = (now.getUTCHours() + 7) % 24;
  return hour >= 9 && hour < 18;
}

export interface ReminderTask {
  scheduleId: string;
  invoiceId: string;
  scheduledDay: number;
  occurrenceKey: string;
}

export async function reminderPlan(db: Prisma.TransactionClient, businessId: string, now: Date, invoiceId?: string) {
  const today = jakartaDay(now);
  const schedules = await db.reminderSchedule.findMany({
    where: { businessId, isActive: true }, orderBy: { triggerDays: 'desc' },
    select: { id: true, triggerDays: true, updatedAt: true },
  });
  const tasks: ReminderTask[] = [];
  const summary = { activeSchedules: schedules.length, waiting: 0, missed: 0, uncertain: 0 };
  if (!schedules.length) return { tasks, summary };
  const since = jakartaDateRange(today - lookback).gte;
  const invoices = await db.invoice.findMany({
    where: { id: invoiceId, businessId, customer: { businessId, deletedAt: null }, status: { in: ['sent', 'partial'] },
      paymentLinks: { none: pendingCount.where },
      dueDate: {
        gte: jakartaDateRange(today - lookback - schedules[0].triggerDays).gte,
        lt: jakartaDateRange(today - schedules[schedules.length - 1].triggerDays).lt,
      },
    },
    select: {
      id: true, dueDate: true, issueDate: true, createdAt: true, total: true, currencyCode: true, customerId: true, businessId: true,
      customer: { select: { phone: true } }, ...invoiceBalanceRelations,
      reminderLogs: { where: { OR: [{ createdAt: { gte: since } }, { sentAt: { gte: since } }] },
        select: { scheduleId: true, occurrenceKey: true, status: true, createdAt: true, retryable: true, sentAt: true } },
    },
  });
  for (const invoice of invoices) {
    if (!invoice.customer.phone?.trim() || !getInvoiceBalance(invoice).remaining) continue;
    const due = jakartaDay(invoice.dueDate);
    // Newer schedules supersede older reminders. A pre-due or due-day
    // message cannot be recovered once its wording would be misleading.
    const schedule = schedules.find(s => {
      const day = due + s.triggerDays;
      if (day === today) return true;
      if (day > today || day < today - lookback || s.triggerDays === 0 || (s.triggerDays < 0 && due <= today)) return false;
      return jakartaDay(s.updatedAt) <= day && jakartaDay(invoice.createdAt) <= day && jakartaDay(invoice.issueDate) <= day;
    });
    if (!schedule) continue;
    const scheduledDay = due + schedule.triggerDays;
    const occurrenceKey = [schedule.id, invoice.id, scheduledDay].join(':');
    const previous = invoice.reminderLogs.find(log => {
      if (log.status === 'FAILED' && log.retryable) return false;
      if (log.occurrenceKey === occurrenceKey) return true;
      // Include legacy logs and manual contact after a missed occurrence.
      const day = jakartaDay(log.sentAt ?? log.createdAt);
      return day >= scheduledDay && day <= today &&
        (scheduledDay < today || log.scheduleId !== null || !!log.occurrenceKey);
    });
    if (previous) {
      if (previous.status === 'PENDING' || previous.status === 'FAILED') summary.uncertain++;
      continue;
    }
    if (scheduledDay < today) summary.missed++;
    tasks.push({ invoiceId: invoice.id, scheduleId: schedule.id, scheduledDay, occurrenceKey });
  }
  summary.waiting = tasks.length;
  return { tasks, summary };
}
