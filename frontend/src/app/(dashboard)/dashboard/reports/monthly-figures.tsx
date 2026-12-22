import { useLocale, useTranslations } from "next-intl";
import { formatMoney, type MinorAmount } from "@/lib/money";
import { BalancePosition, type BalanceSheetData } from "./balance-position";
import { PosSummary, type PosFigures } from "./pos-summary";

export interface CashActivities {
  inflows: { total: MinorAmount; supplierRefunds?: MinorAmount; byMethod?: { cashAdjustment?: MinorAmount } };
  outflows: {
    total: MinorAmount; supplierPayments?: MinorAmount; customerRefunds?: MinorAmount;
    byCategory?: { cashAdjustment?: MinorAmount };
  };
}

export function cashAdjustments(activities?: CashActivities) {
  function positive(amount?: MinorAmount) {
    const valid = typeof amount === "string" ? /^[1-9]\d*$/.test(amount)
      : amount != null && Number.isSafeInteger(amount) && amount > 0;
    return valid ? amount : undefined;
  }
  return {
    increase: positive(activities?.inflows?.byMethod?.cashAdjustment),
    decrease: positive(activities?.outflows?.byCategory?.cashAdjustment),
  };
}

export interface CurrencyReport {
  currencyCode: string;
  currencyMinorUnit: number;
  profitLoss: PosFigures & {
    revenue: MinorAmount;
    costOfGoodsSold: MinorAmount;
    freeGoodsCost?: MinorAmount;
    totalExpenses: MinorAmount;
    netProfit: MinorAmount;
    missingCostCount: number;
  };
  cashFlow: { netCashFlow: MinorAmount; operatingActivities?: CashActivities };
  balanceSheet?: BalanceSheetData;
  ledger: { summary: { totalDebit: MinorAmount; totalCredit: MinorAmount; transactionCount: number } };
}

export function MonthFigures({ reports, archived }: { reports: CurrencyReport[]; archived?: boolean }) {
  const locale = useLocale();
  const t = useTranslations("monthlyClose");
  const profit = useTranslations("reports.profitLoss");
  const balance = useTranslations("reports.balanceSheet");
  return <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
    {reports.map(({ currencyCode, currencyMinorUnit, profitLoss, cashFlow, balanceSheet, ledger: { summary } }) => {
      const partial = profitLoss.missingCostCount > 0 || !!profitLoss.legacyPosCount;
      const { increase, decrease } = cashAdjustments(cashFlow.operatingActivities);
      const rows: [string, MinorAmount, boolean?][] = [
        [profit("revenue"), profitLoss.revenue],
        [profit(partial ? "knownCosts" : "costOfGoodsSold"), profitLoss.costOfGoodsSold],
        ...(profitLoss.freeGoodsCost != null && BigInt(profitLoss.freeGoodsCost) !== BigInt(0)
          ? [[profit("freeGoods"), profitLoss.freeGoodsCost] as [string, MinorAmount]] : []),
        [profit("totalExpenses"), profitLoss.totalExpenses],
        [profit(partial ? "provisionalNet" : "netProfit"), profitLoss.netProfit, true],
        [balance("netFlow"), cashFlow.netCashFlow, true],
        ...(increase != null ? [[balance("cashCountIn"), increase] as [string, MinorAmount]] : []),
        ...(decrease != null ? [[balance("cashCountOut"), decrease] as [string, MinorAmount]] : []),
        [t("debit"), summary.totalDebit],
        [t("credit"), summary.totalCredit],
      ];
      return <section key={currencyCode} aria-label={currencyCode} className="min-w-0 rounded-lg border p-3 [overflow-wrap:anywhere] only:col-span-full">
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
        <PosSummary data={profitLoss} code={currencyCode} digits={currencyMinorUnit} />
        {balanceSheet ? <div className="mt-3 border-t pt-3">
          <BalancePosition data={balanceSheet} />
        </div> : archived && <p className="mt-3 border-t pt-3 text-muted-foreground">
          {locale === "id" ? "Neraca belum disimpan pada arsip lama ini." : "This older archive did not include a balance sheet."}
        </p>}
      </section>;
    })}
  </div>;
}
