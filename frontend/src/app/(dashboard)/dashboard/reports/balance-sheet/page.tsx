"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Loader2, Wallet, TrendingUp, Package, DollarSign } from "lucide-react";
import { toast } from "sonner";
import { CurrencyPicker, type ReportCurrency } from "@/components/report-currency";
import { formatMoney, type MinorAmount } from "@/lib/money";
import { jakartaDay } from "@/lib/jakarta-date";
import { authService } from "@/lib/auth";
import { useSync } from "@/components/sync-provider";
import { MonthlyClose } from "../monthly-close";

interface BalanceSheetData extends ReportCurrency {
  defaultCurrencyCode: string;
  inventoryValuation?: { basis: "unitCost"; applicable: boolean; missingCostCount: number };
  assets: { cash: MinorAmount; receivables: MinorAmount; inventory: MinorAmount; total: MinorAmount;
    supplierRefundsDue?: MinorAmount; supplierReplacementsDue?: MinorAmount };
  supplierPayments?: MinorAmount;
  supplierRefunds?: MinorAmount;
  customerRefunds?: MinorAmount;
  liabilities: { expenses: MinorAmount; supplierPayables?: MinorAmount; customerBalances?: MinorAmount; total: MinorAmount };
  equity: MinorAmount;
  tax: { collected: MinorAmount; outstanding: MinorAmount };
  invoiceCounts: { paid: number; outstanding: number };
}

export default function BalanceSheetPage() {
  const [currency, setCurrency] = useState("");
  return <Report key={currency} currency={currency} setCurrency={setCurrency} />;
}

function Report({ currency, setCurrency }: { currency: string; setCurrency: (code: string) => void }) {
  const t = useTranslations("reports.balanceSheet");
  const [data, setData] = useState<BalanceSheetData | null>(null);
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const { lastSyncResult } = useSync();

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        setLoading(true);
        const res = await authService.fetchWithAuth("/reports/balance-sheet" + (currency ? "?currencyCode=" + currency : ""),
          { signal: controller.signal });
        if (!res.ok) throw new Error(t("loadError"));
        const json = await res.json();
        if (!controller.signal.aborted) setData(json.data || null);
      } catch {
        if (!controller.signal.aborted) toast.error(t("loadError"));
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void load();
    return () => controller.abort();
  }, [currency, revision, lastSyncResult, t]);

  function formatCurrency(amount: MinorAmount) {
    return formatMoney(amount, data?.currencyCode, data?.currencyMinorUnit);
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  const valuation = data?.inventoryValuation;
  const partial = Boolean(valuation?.applicable && valuation.missingCostCount > 0);
  const inventoryLabel = t(partial ? "knownInventory" : "inventory");
  const equityLabel = t(partial ? "knownEquity" : "equity");
  const inventoryAmount = valuation?.applicable && data ? formatCurrency(data.assets.inventory) : "—";
  const equityAmount = valuation && data ? formatCurrency(data.equity) : "—";

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">{t("title")}</h1>
          {data && <CurrencyPicker value={data.currencyCode} options={data.availableCurrencies} onChange={setCurrency} />}
          <p className="text-muted-foreground">{t("subtitle")}</p>
          <p className="mt-1 max-w-prose text-sm text-muted-foreground">{t("cashScope")}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" onClick={() => setRevision(value => value + 1)}>{t("generateReport")}</Button>
          <MonthlyClose />
        </div>
      </div>

      {data && (
        <>
          {partial && valuation && <div role="status" className="rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-950 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100">
            <p>{t("missingCosts", { count: valuation.missingCostCount, currency: data.defaultCurrencyCode })}</p>
            <Link href="/dashboard/products?filter=missing-cost" className="mt-2 inline-block font-medium underline underline-offset-4">{t("reviewProductCosts")}</Link>
          </div>}
          <div className="grid gap-4 sm:grid-cols-4">
            <Card>
              <CardHeader className="flex flex-row items-center justify-between pb-2">
                <CardTitle className="text-sm font-medium text-muted-foreground">{t("cash")}</CardTitle>
                <Wallet className="h-4 w-4 text-green-500" />
              </CardHeader>
              <CardContent><div className="text-xl font-bold text-green-600">{formatCurrency(data.assets.cash)}</div></CardContent>
            </Card>
            <Card>
              <CardHeader className="flex flex-row items-center justify-between pb-2">
                <CardTitle className="text-sm font-medium text-muted-foreground">{t("receivables")}</CardTitle>
                <TrendingUp className="h-4 w-4 text-blue-500" />
              </CardHeader>
              <CardContent>
                <div className="text-xl font-bold text-blue-600">{formatCurrency(data.assets.receivables)}</div>
                <p className="text-xs text-muted-foreground mt-1">{data.invoiceCounts.outstanding} invoice</p>
              </CardContent>
            </Card>
            <Card>
              <CardHeader className="flex flex-row items-center justify-between pb-2">
                <CardTitle className="text-sm font-medium text-muted-foreground">{inventoryLabel}</CardTitle>
                <Package className="h-4 w-4 text-purple-500" />
              </CardHeader>
              <CardContent>
                <div className="text-xl font-bold text-purple-600">{inventoryAmount}</div>
                <p className="mt-1 text-xs text-muted-foreground">{!valuation ? t("basisUnavailable") : valuation.applicable
                  ? t("costBasis") : t("inventoryCurrency", { currency: data.defaultCurrencyCode })}</p>
              </CardContent>
            </Card>
            <Card className={Number(data.equity) >= 0 ? "border-green-200 bg-green-50/50" : "border-red-200 bg-red-50/50"}>
              <CardHeader className="flex flex-row items-center justify-between pb-2">
                <CardTitle className="text-sm font-medium text-muted-foreground">{equityLabel}</CardTitle>
                <DollarSign className={`h-4 w-4 ${Number(data.equity) >= 0 ? "text-green-500" : "text-red-500"}`} />
              </CardHeader>
              <CardContent>
                <div className={`text-xl font-bold ${Number(data.equity) >= 0 ? "text-green-600" : "text-red-600"}`}>
                  {equityAmount}
                </div>
              </CardContent>
            </Card>
          </div>

          <Card>
            <CardHeader>
              <CardTitle>{t("description")}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-6">
              <div>
                <h3 className="text-sm font-semibold text-green-700 uppercase tracking-wider mb-3">{t("assets")}</h3>
                <div className="space-y-2">
                  <div className="flex justify-between py-2 border-b">
                    <div>{t("cash")}
                      <p className="text-xs text-muted-foreground">{t("deductedExpenses", { amount: formatCurrency(data.liabilities.expenses) })}</p>
                      {data.supplierPayments != null && <p className="text-xs text-muted-foreground">{t(Number(data.supplierRefunds) > 0 ? "paidSuppliersNet" : "paidSuppliers", { amount: formatCurrency(data.supplierPayments) })}</p>}
                      {data.supplierRefunds != null && Number(data.supplierRefunds) > 0 &&
                        <p className="text-xs text-muted-foreground">{t("receivedRefunds", { amount: formatCurrency(data.supplierRefunds) })}</p>}
                      {data.customerRefunds != null && Number(data.customerRefunds) > 0 &&
                        <p className="text-xs text-muted-foreground">{t("refundedCustomers", { amount: formatCurrency(data.customerRefunds) })}</p>}
                    </div>
                    <span className="font-medium text-green-600">{formatCurrency(data.assets.cash)}</span>
                  </div>
                  <div className="flex justify-between py-2 border-b">
                    <span>{t("receivables")} ({data.invoiceCounts.outstanding} invoice)</span>
                    <span className="font-medium text-blue-600">{formatCurrency(data.assets.receivables)}</span>
                  </div>
                  {(["supplierRefundsDue", "supplierReplacementsDue"] as const).map(key => {
                    const amount = data.assets[key];
                    return amount != null && Number(amount) > 0 && <div key={key} className="flex flex-wrap justify-between gap-2 py-2 border-b">
                      <Link href="/dashboard/purchase-orders" className="underline underline-offset-4">{t(key)}</Link>
                      <span className="font-medium tabular-nums">{formatCurrency(amount)}</span>
                    </div>;
                  })}
                  <div className="flex justify-between py-2 border-b">
                    <span>{inventoryLabel}</span>
                    <span className="font-medium text-purple-600">{inventoryAmount}</span>
                  </div>
                  <div className="flex justify-between py-2 font-semibold">
                    <span>{t(partial ? "knownAssets" : "totalAssets")}</span>
                    <span className="text-green-700">{valuation ? formatCurrency(data.assets.total) : "—"}</span>
                  </div>
                </div>
              </div>

              <Separator />

              <div>
                <h3 className="text-sm font-semibold text-red-700 uppercase tracking-wider mb-3">{t("liabilities")}</h3>
                <div className="space-y-2">
                  <div className="flex justify-between py-2 border-b">
                    <div>
                      <span>VAT / PPN</span>
                      <p className="text-xs text-muted-foreground">{data.invoiceCounts.paid} invoice</p>
                    </div>
                    <span className="font-medium text-orange-600">{formatCurrency(data.tax.collected)}</span>
                  </div>
                  {data.liabilities.supplierPayables != null && <div className="flex flex-wrap justify-between gap-2 py-2 border-b">
                    <Link href="/dashboard/payables" className="underline underline-offset-4">{t("payables")}</Link>
                    <span className="font-medium tabular-nums">{formatCurrency(data.liabilities.supplierPayables)}</span>
                  </div>}
                  {data.liabilities.customerBalances != null && Number(data.liabilities.customerBalances) > 0 &&
                    <div className="flex flex-wrap justify-between gap-2 py-2 border-b">
                      <Link href="/dashboard/payments/customer-balances" className="underline underline-offset-4">{t("customerBalances")}</Link>
                      <span className="break-all font-medium tabular-nums">{formatCurrency(data.liabilities.customerBalances)}</span>
                      <p className="w-full text-xs text-muted-foreground">{t("customerBalanceHint")}</p>
                    </div>}
                  {Number(data.tax.outstanding) > 0 && (
                    <div className="flex justify-between py-2 border-b">
                      <div>
                        <span>{t("taxOutstanding")}</span>
                        <p className="text-xs text-muted-foreground">{data.invoiceCounts.outstanding} invoice</p>
                      </div>
                      <span className="font-medium text-orange-400">{formatCurrency(data.tax.outstanding)}</span>
                    </div>
                  )}
                  <div className="flex justify-between py-2 font-semibold">
                    <span>{t("totalLiabilities")}</span>
                    <span className="text-red-700">{formatCurrency(data.liabilities.total)}</span>
                  </div>
                </div>
              </div>

              <Separator />

              <div className={`flex justify-between py-3 text-lg font-bold rounded-lg px-3 ${
                Number(data.equity) >= 0 ? "bg-green-50 text-green-700" : "bg-red-50 text-red-700"
              }`}>
                <span>{equityLabel} ({t("assets")} - {t("liabilities")})</span>
                <span>{equityAmount}</span>
              </div>
            </CardContent>
          </Card>
          <MonthlyCashFlow key={revision} currencyCode={data.currencyCode} />
        </>
      )}
    </div>
  );
}

interface CashFlow extends ReportCurrency {
  operatingActivities: {
    inflows: { total: MinorAmount; supplierRefunds?: MinorAmount };
    outflows: { total: MinorAmount; supplierPayments?: MinorAmount; customerRefunds?: MinorAmount };
  };
  netCashFlow: MinorAmount;
}

function MonthlyCashFlow({ currencyCode }: { currencyCode: string }) {
  const t = useTranslations("reports.balanceSheet");
  const [month, setMonth] = useState(() => jakartaDay.format(new Date()).slice(0, 7));
  const [result, setResult] = useState<CashFlow | "error" | null>(null);
  useEffect(() => {
    if (!month) return;
    const controller = new AbortController();
    const [year, number] = month.split("-").map(Number);
    const to = new Date(Date.UTC(year, number, 0)).toISOString().slice(0, 10);
    const params = new URLSearchParams({ from: month + "-01", to, currencyCode });
    async function load() {
      const response = await authService.fetchWithAuth("/reports/cash-flow?" + params, { signal: controller.signal });
      if (!response.ok) throw Error();
      const { data } = await response.json();
      if (!controller.signal.aborted) setResult(data?.currencyCode === currencyCode ? data : "error");
    }
    void load().catch(() => { if (!controller.signal.aborted) setResult("error"); });
    return () => controller.abort();
  }, [month, currencyCode]);
  const refunds = result && result !== "error" ? result.operatingActivities.outflows.customerRefunds : undefined;
  const received = result && result !== "error" ? result.operatingActivities.inflows.supplierRefunds : undefined;
  return <Card>
    <CardHeader className="flex flex-wrap items-center justify-between gap-2">
      <CardTitle>{t("cashFlow")}</CardTitle>
      <input className="min-h-11 rounded-md border px-3 text-sm" aria-label={t("flowMonth")} type="month"
        value={month} onChange={e => { setMonth(e.target.value); setResult(null); }} />
    </CardHeader>
    <CardContent aria-live="polite">
      {result === "error" ? <p role="alert">{t("loadError")}</p> : !month ? t("flowMonth") : !result ? <Loader2 className="size-5 animate-spin" /> :
        <dl className="divide-y text-sm">
          {([
            ["inflows", result.operatingActivities.inflows.total],
            [Number(received) < 0 ? "supplierRefundCorrection" : "supplierRefundShare", Number(received) ? received : undefined],
            ["outflows", result.operatingActivities.outflows.total],
            ["supplierShare", result.operatingActivities.outflows.supplierPayments],
            [Number(refunds) < 0 ? "refundReversal" : "refundShare", Number(refunds) ? refunds : undefined],
            ["netFlow", result.netCashFlow],
          ] as const).map(([label, value]) => value != null && <div key={label} className={`flex flex-wrap justify-between gap-2 py-3 ${label === "netFlow" ? "font-semibold" : label === "inflows" || label === "outflows" ? "" : "pl-3 text-muted-foreground"}`}>
            <dt>{t(label)}</dt><dd className="tabular-nums">{formatMoney(value, currencyCode, result.currencyMinorUnit)}</dd>
          </div>)}
        </dl>}
    </CardContent>
  </Card>;
}
