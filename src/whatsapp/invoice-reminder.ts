import { invoiceMoney } from '../invoices/invoice-money';
import { publicInvoiceUrl } from '../invoices/public-invoice-url';

const dayMs = 86400000;
const jakartaOffset = 7 * 3600000; // Asia/Jakarta observes UTC+7 year-round.
export function reminderDay(date: Date) {
  return Math.floor((date.getTime() + jakartaOffset) / dayMs);
}

export function reminderDateRange(day: number) {
  return { gte: new Date(day * dayMs - jakartaOffset), lt: new Date((day + 1) * dayMs - jakartaOffset) };
}

export function renderInvoiceReminder(
  template: string,
  invoice: {
    publicId: string;
    invoiceNumber: string;
    dueDate: Date;
    total: bigint;
    customer: { name: string };
    business: {
      name: string;
      bankName?: string | null;
      bankAccountName?: string | null;
      bankAccountNumber?: string | null;
    };
    currencyMinorUnit: number;
    currency: { symbol: string; symbolPosition: string };
  },
  remaining: bigint,
  dateStyle?: Intl.DateTimeFormatOptions,
  now = new Date(),
): string {
  const formattedBalance = invoiceMoney(invoice, remaining);
  const variables: Record<string, string> = {
    customer_name: invoice.customer.name,
    invoice_number: invoice.invoiceNumber,
    amount: formattedBalance,
    remaining_amount: formattedBalance,
    invoice_amount: invoiceMoney(invoice, invoice.total),
    days_overdue: String(Math.max(0, reminderDay(now) - reminderDay(invoice.dueDate))),
    due_date: invoice.dueDate.toLocaleDateString('id-ID', { ...dateStyle, timeZone: 'Asia/Jakarta' }),
    business_name: invoice.business.name,
    company_name: invoice.business.name,
    bank_account: [
      invoice.business.bankName,
      invoice.business.bankAccountNumber,
      invoice.business.bankAccountName,
    ]
      .filter(Boolean)
      .join(' '),
    invoice_url: publicInvoiceUrl(invoice.publicId) ?? '',
  };
  return template
    .replace(
      /(?:Rp\.?\s*)?(\{\{?(?:amount|remaining_amount|invoice_amount)\}?\})|\{\{?([a-z_]+)\}?\}/gi,
      (match, money: string | undefined, key: string | undefined) => {
        const name = (money?.replace(/[{}]/g, '') ?? key ?? '').toLowerCase();
        return Object.hasOwn(variables, name) ? variables[name] : match;
      },
    )
    .trim();
}
