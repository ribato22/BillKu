import { useTranslations } from "next-intl";
import { formatMoney, type MinorAmount } from "@/lib/money";

export interface CurrencyReport {
  currencyCode: string;
  currencyMinorUnit: number;
  profitLoss: {
    revenue: MinorAmount;
    costOfGoodsSold: MinorAmount;
    totalExpenses: MinorAmount;
    netProfit: MinorAmount;
    missingCostCount: number;
  };
  cashFlow: { netCashFlow: MinorAmount };
  ledger: { summary: { totalDebit: MinorAmount; totalCredit: MinorAmount; transactionCount: number } };
}

export function MonthFigures({ reports }: { reports: CurrencyReport[] }) {
  const t = useTranslations("monthlyClose");
  const profit = useTranslations("reports.profitLoss");
  const balance = useTranslations("reports.balanceSheet");
  return <div className="grid gap-3 sm:grid-cols-2">
    {reports.map(({ currencyCode, currencyMinorUnit, profitLoss, cashFlow, ledger: { summary } }) => {
      const partial = profitLoss.missingCostCount > 0;
      const rows: [string, MinorAmount, boolean?][] = [
        [profit("revenue"), profitLoss.revenue],
        [profit(partial ? "knownCosts" : "costOfGoodsSold"), profitLoss.costOfGoodsSold],
        [profit("totalExpenses"), profitLoss.totalExpenses],
        [profit(partial ? "provisionalNet" : "netProfit"), profitLoss.netProfit, true],
        [balance("netFlow"), cashFlow.netCashFlow, true],
        [t("debit"), summary.totalDebit],
        [t("credit"), summary.totalCredit],
      ];
      return <section key={currencyCode} aria-label={currencyCode} className="min-w-0 rounded-lg border p-3">
        <h4 className="flex flex-wrap items-center justify-between gap-1 font-semibold">
          {currencyCode}<span className="text-xs font-normal text-muted-foreground">
            {t("transactionCount", { count: summary.transactionCount })}
          </span>
        </h4>
        <dl className="mt-2 divide-y">
          {rows.map(([label, amount, strong]) => <div key={label} className="flex flex-wrap justify-between gap-x-2 py-1.5">
            <dt className={strong ? "font-medium" : "text-muted-foreground"}>{label}</dt>
            <dd className="ml-auto break-all text-right tabular-nums">
              <span className={strong ? "font-semibold" : undefined}>{formatMoney(amount, currencyCode, currencyMinorUnit)}</span>
            </dd>
          </div>)}
        </dl>
      </section>;
    })}
  </div>;
}
