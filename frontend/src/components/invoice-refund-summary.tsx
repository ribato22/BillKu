import { useTranslations } from "next-intl";
import { formatMoney, type MinorAmount } from "@/lib/money";

// Returns affect cash kept. The server already includes the credit in the outstanding balance.
export function InvoiceRefundSummary({ invoice }: { invoice: {
  refundAmount?: MinorAmount;
  netPaid?: MinorAmount;
  currencyCode: string;
  currencyMinorUnit?: number;
} }) {
  const t = useTranslations("publicReturn");
  if (!invoice.refundAmount || BigInt(invoice.refundAmount) <= BigInt(0) || invoice.netPaid == null) return null;
  const money = (amount: MinorAmount) => formatMoney(amount, invoice.currencyCode, invoice.currencyMinorUnit);
  return (
    <dl className="mt-3 space-y-1 border-t border-dashed pt-3 text-sm print:break-inside-avoid">
      <div className="flex flex-wrap justify-between gap-x-3">
        <dt>{t("refund")}</dt><dd className="ms-auto break-all tabular-nums">{money(invoice.refundAmount)}</dd>
      </div>
      <div className="flex flex-wrap justify-between gap-x-3 font-medium">
        <dt>{t("netPaid")}</dt><dd className="ms-auto break-all tabular-nums">{money(invoice.netPaid)}</dd>
      </div>
    </dl>
  );
}
