"use client";

import { useEffect, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import type { ReportCurrency } from "@/components/report-currency";
import { Button } from "@/components/ui/button";
import { authService } from "@/lib/auth";
import { jakartaDay } from "@/lib/jakarta-date";
import { formatMoney, reportUnits, type MinorAmount } from "@/lib/money";

export interface BalanceSheetData extends ReportCurrency {
  posReceipts?: MinorAmount;
  posRefunds?: MinorAmount;
  legacyPosCount?: number;
  asOf: string;
  defaultCurrencyCode: string;
  openingCash?: MinorAmount;
  inventoryValuation?: { basis: "unitCost"; applicable: boolean; missingCostCount: number; historyIncomplete?: boolean };
  assets: { cash: MinorAmount; receivables: MinorAmount; inventory: MinorAmount; total: MinorAmount;
    supplierRefundsDue?: MinorAmount; supplierReplacementsDue?: MinorAmount; supplierAdvances?: MinorAmount };
  supplierPayments?: MinorAmount;
  supplierRefunds?: MinorAmount;
  customerRefunds?: MinorAmount;
  liabilities: { expenses: MinorAmount; supplierPayables?: MinorAmount; customerBalances?: MinorAmount; total: MinorAmount };
  equity: MinorAmount;
  tax: { collected: MinorAmount; outstanding: MinorAmount };
  invoiceCounts: { paid: number; outstanding: number };
}

export async function readPosition(currency: string, asOf: string, signal: AbortSignal): Promise<BalanceSheetData> {
  const query = new URLSearchParams();
  if (currency) query.set("currencyCode", currency);
  if (asOf) query.set("asOf", asOf);
  const response = await authService.fetchWithAuth("/reports/balance-sheet" + (query.size ? "?" + query : ""), { signal, cache: "no-store" });
  if (!response.ok) throw Error();
  const { data } = await response.json();
  // A cached current balance must never appear under a historical date or another currency.
  if (!data?.assets || (currency && data.currencyCode !== currency) ||
      (asOf && new Date(data.asOf).getTime() !== Date.parse(asOf + "T23:59:59.999+07:00"))) throw Error();
  return data;
}

export function IncompleteStock() {
  return <p role="status" className="rounded-md border border-amber-400/60 bg-amber-50 p-3 text-sm text-amber-950 dark:bg-amber-950 dark:text-amber-100">
    {useLocale() === "id" ? "Riwayat stok belum lengkap. Nilai persediaan, total aset, dan ekuitas masih sementara." :
      "Stock history is incomplete. Inventory, total assets and equity are provisional."}
  </p>;
}

function incomplete(data: BalanceSheetData) {
  const stock = data.inventoryValuation;
  return !stock || stock.historyIncomplete || stock.missingCostCount > 0;
}

export function BalancePosition({ data, prior }: { data: BalanceSheetData; prior?: BalanceSheetData }) {
  const t = useTranslations("reports.balanceSheet");
  const locale = useLocale(), id = locale === "id";
  const date = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "Asia/Jakarta" });
  const when = (sheet: BalanceSheetData) => date.format(new Date(sheet.asOf));
  const partial = incomplete(data) || (prior && incomplete(prior));
  const digits = Math.max(data.currencyMinorUnit, prior?.currencyMinorUnit ?? 0);
  const money = (n: bigint) => formatMoney(n.toString(), data.currencyCode, digits);
  const rows: [string, (sheet: BalanceSheetData) => MinorAmount | undefined, boolean?][] = [
    [id ? "Saldo awal kas dan bank" : "Opening cash and bank balances", s => s.openingCash],
    [t("cash"), s => s.assets.cash],
    [t("receivables"), s => s.assets.receivables],
    [t(partial ? "knownInventory" : "inventory"), s => s.inventoryValuation?.applicable ? s.assets.inventory : undefined, true],
    [id ? "Uang muka pemasok" : "Supplier advances", s => s.assets.supplierAdvances],
    [t("supplierRefundsDue"), s => s.assets.supplierRefundsDue],
    [t("supplierReplacementsDue"), s => s.assets.supplierReplacementsDue],
    [t(partial ? "knownAssets" : "totalAssets"), s => s.assets.total, true],
    [t("payables"), s => s.liabilities.supplierPayables],
    [t("customerBalances"), s => s.liabilities.customerBalances],
    ["VAT / PPN", s => s.tax.collected],
    [t("totalLiabilities"), s => s.liabilities.total],
    [t(partial ? "knownEquity" : "equity"), s => s.equity, true],
  ];
  return <div className="min-w-0 space-y-2 text-sm">
    <h5 className="font-semibold">{prior ? when(prior) + " → " : t("title") + " · "}{when(data)} WIB</h5>
    {(data.inventoryValuation?.historyIncomplete || prior?.inventoryValuation?.historyIncomplete) && <IncompleteStock />}
    {!!partial && !data.inventoryValuation?.historyIncomplete && !prior?.inventoryValuation?.historyIncomplete &&
      <p className="text-muted-foreground">{id ? "Nilai stok hanya mencakup barang dengan harga perolehan." :
        "Stock values only include items with known costs."}</p>}
    <dl className="divide-y">
      {rows.map(([label, read, stockDependent]) => {
        const scaled = (s: BalanceSheetData) => {
          const value = read(s);
          return value == null ? null : reportUnits(value, s.currencyMinorUnit, digits);
        };
        const before = prior ? scaled(prior) : null, after = scaled(data);
        if (before == null && after == null && !stockDependent) return null;
        const delta = before != null && after != null && !(stockDependent && partial) ? after - before : null;
        return <div key={label} className="flex flex-wrap items-baseline justify-between gap-x-3 py-2">
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="ml-auto min-w-0 break-words text-right tabular-nums">
            {prior && <span>{before == null ? "—" : money(before)} → </span>}
            <span className="font-medium">{after == null ? "—" : money(after)}</span>
            {delta != null && <span className="block text-xs text-muted-foreground">
              {id ? "Selisih" : "Change"} {delta > 0 ? "+" : ""}{money(delta)}
            </span>}
          </dd>
        </div>;
      })}
    </dl>
  </div>;
}

export function PriorMonth({ data }: { data: BalanceSheetData }) {
  const t = useTranslations("reports.balanceSheet"), common = useTranslations("common");
  const locale = useLocale();
  const [year, month] = jakartaDay.format(new Date(data.asOf)).split("-").map(Number);
  const previousEnd = new Date(Date.UTC(year, month - 1, 0)).toISOString().slice(0, 10);
  const [prior, setPrior] = useState<BalanceSheetData | "error" | null>(null);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    readPosition(data.currencyCode, previousEnd, controller.signal)
      .then(value => { if (!controller.signal.aborted) setPrior(value); })
      .catch(() => { if (!controller.signal.aborted) setPrior("error"); });
    return () => controller.abort();
  }, [data.currencyCode, previousEnd, retry]);
  const title = locale === "id" ? "Perbandingan Neraca" : "Balance sheet comparison";
  return <section aria-label={title} className="min-w-0 space-y-3 rounded-xl border bg-card p-4 sm:p-6">
    <h2 className="font-semibold">{title} · {data.currencyCode}</h2>
    {!prior ? <p role="status">{common("loading")}</p> : prior === "error" ? <>
      <p role="alert">{t("loadError")}</p>
      <Button variant="outline" onClick={() => { setPrior(null); setRetry(n => n + 1); }}>{common("tryAgain")}</Button>
    </> : <BalancePosition data={data} prior={prior} />}
  </section>;
}
