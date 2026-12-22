"use client";

import { Suspense, useEffect, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Loader2, Wallet, TrendingUp, Package, DollarSign } from "lucide-react";
import { CurrencyPicker, type ReportCurrency } from "@/components/report-currency";
import { formatMoney, type MinorAmount } from "@/lib/money";
import { jakartaDay } from "@/lib/jakarta-date";
import { authService } from "@/lib/auth";
import { useSync } from "@/components/sync-provider";
import { MonthlyClose } from "../monthly-close";
import { cashAdjustments, type CashActivities } from "../monthly-figures";
import { OpeningCash } from "../opening-cash";
import { LegacyReceipts } from "../pos-summary";
import { IncompleteStock, PriorMonth, readPosition, type BalanceSheetData } from "../balance-position";

export default function BalanceSheetPage() {
  return <Suspense><BalanceSheet /></Suspense>;
}

function BalanceSheet() {
  const t = useTranslations("reports.balanceSheet");
  const id = useLocale() === "id";
  const today = jakartaDay.format(new Date());
  const params = useSearchParams();
  const requested = params.get("currencyCode") ?? "";
  const currency = /^[A-Z]{3}$/.test(requested) ? requested : "";
  const requestedReview = params.get("review");
  const review = currency && (requestedReview === "transfer" || requestedReview === "cash-count") ? requestedReview : undefined;
  function selectCurrency(code: string) {
    const url = new URL(window.location.href);
    url.searchParams.set("currencyCode", code);
    url.searchParams.delete("review");
    window.history.replaceState(null, "", url);
  }
  const [asOf, setAsOf] = useState<string | null>(null);
  const [compare, setCompare] = useState(false);
  const valid = asOf === null || (asOf >= "1000-01-01" && asOf <= today && asOf.length === 10);
  return <div className="min-w-0 space-y-5">
    <header className="space-y-1">
      <h1 className="text-2xl font-bold tracking-tight">{t("title")}</h1>
      <p className="max-w-prose text-sm text-muted-foreground">{t("cashScope")}</p>
    </header>
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border bg-card p-4 text-sm">
      <label className="flex min-w-0 flex-wrap items-center gap-2 font-medium">
        {t("asOf")} (WIB)
        <input className="h-11 min-w-0 max-w-full rounded-md border bg-background px-2"
          type="date" min="1000-01-01" max={today} value={asOf ?? today} aria-invalid={!valid}
          onChange={event => setAsOf(event.target.value === today ? null : event.target.value)} />
      </label>
      {asOf !== null && <Button variant="outline" className="min-h-11" onClick={() => setAsOf(null)}>
        {id ? "Hari ini" : "Today"}
      </Button>}
      <label className="flex min-h-11 cursor-pointer items-center gap-2">
        <input type="checkbox" className="size-5 shrink-0 accent-primary" checked={compare}
          onChange={event => setCompare(event.target.checked)} />
        {id ? "Bandingkan dengan akhir bulan sebelumnya" : "Compare with previous month-end"}
      </label>
    </div>
    {!valid ? <p role="alert" className="text-sm text-destructive">
      {id ? "Pilih tanggal hari ini atau sebelumnya dalam WIB." : "Select today or an earlier date in WIB."}
    </p> : <Report key={currency + ":" + asOf} currency={currency} setCurrency={selectCurrency}
      review={review} asOf={asOf ?? ""} compare={compare} />}
  </div>;
}

function Report({ currency, setCurrency, review, asOf, compare }: {
  currency: string; setCurrency: (code: string) => void; review?: "transfer" | "cash-count"; asOf: string; compare: boolean;
}) {
  const t = useTranslations("reports.balanceSheet");
  const id = useLocale() === "id";
  const [data, setData] = useState<BalanceSheetData | null>(null);
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const { lastSyncResult } = useSync();

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        setLoading(true);
        const result = await readPosition(currency, asOf, controller.signal);
        if (!controller.signal.aborted) setData(result);
      } catch {
        if (!controller.signal.aborted) setData(null);
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void load();
    return () => controller.abort();
  }, [currency, asOf, revision, lastSyncResult]);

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
  const missingCost = Boolean(valuation?.applicable && valuation.missingCostCount > 0);
  const partial = missingCost || !!valuation?.historyIncomplete || !!data?.legacyPosCount;
  const inventoryLabel = t(partial ? "knownInventory" : "inventory");
  const equityLabel = t(partial ? "knownEquity" : "equity");
  const lineClass = "flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 border-t py-3";
  const amountClass = "ml-auto text-right font-medium";
  const inventoryAmount = valuation?.applicable && data ? formatCurrency(data.assets.inventory) : "—";
  const equityAmount = valuation && data ? formatCurrency(data.equity) : "—";

  return (
    <div className="min-w-0 space-y-6 [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-start justify-between gap-3">
        {data ? <CurrencyPicker value={data.currencyCode} options={data.availableCurrencies} onChange={setCurrency} /> :
          <p role="alert" className="text-sm text-destructive">{t("loadError")}</p>}
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" className="min-h-11" onClick={() => setRevision(value => value + 1)}>{t("generateReport")}</Button>
          {data && <OpeningCash currencyCode={data.currencyCode} onChange={() => setRevision(value => value + 1)}
            review={review} onReviewClose={review && data.availableCurrencies.includes(currency) ? () => setCurrency(currency) : undefined} />}
          <MonthlyClose initialMonth={asOf.slice(0, 7)} />
        </div>
      </div>

      {data && (
        <>
          {valuation?.historyIncomplete && <IncompleteStock />}
          <LegacyReceipts count={data.legacyPosCount} />
          {missingCost && valuation && <div role="status" className="rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-950 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100">
            <p>{t("missingCosts", { count: valuation.missingCostCount, currency: data.defaultCurrencyCode })}</p>
            {!asOf && <Link href="/dashboard/products?filter=missing-cost" className="mt-2 inline-block font-medium underline underline-offset-4">{t("reviewProductCosts")}</Link>}
          </div>}
          {compare && <PriorMonth data={data} />}
          <div className="bk-paper bk-summary bk-amount grid grid-cols-1 gap-px overflow-hidden sm:grid-cols-2 xl:grid-cols-4">
            <Card>
              <CardHeader className="flex flex-row items-center justify-between pb-2">
                <CardTitle className="text-sm font-medium text-muted-foreground">{t("cash")}</CardTitle>
                <Wallet className="size-4 text-muted-foreground" />
              </CardHeader>
              <CardContent><div className="text-xl font-semibold">{formatCurrency(data.assets.cash)}</div></CardContent>
            </Card>
            <Card>
              <CardHeader className="flex flex-row items-center justify-between pb-2">
                <CardTitle className="text-sm font-medium text-muted-foreground">{t("receivables")}</CardTitle>
                <TrendingUp className="size-4 text-muted-foreground" />
              </CardHeader>
              <CardContent>
                <div className="text-xl font-semibold">{formatCurrency(data.assets.receivables)}</div>
                <p className="text-xs text-muted-foreground mt-1">{data.invoiceCounts.outstanding} invoice</p>
              </CardContent>
            </Card>
            <Card>
              <CardHeader className="flex flex-row items-center justify-between pb-2">
                <CardTitle className="text-sm font-medium text-muted-foreground">{inventoryLabel}</CardTitle>
                <Package className="size-4 text-muted-foreground" />
              </CardHeader>
              <CardContent>
                <div className="text-xl font-semibold">{inventoryAmount}</div>
                <p className="mt-1 text-xs text-muted-foreground">{!valuation ? t("basisUnavailable") : valuation.applicable
                  ? t("costBasis") : t("inventoryCurrency", { currency: data.defaultCurrencyCode })}</p>
              </CardContent>
            </Card>
            <Card className={Number(data.equity) >= 0 ? "bg-accent" : "bg-destructive/5"}>
              <CardHeader className="flex flex-row items-center justify-between pb-2">
                <CardTitle className="text-sm font-medium text-muted-foreground">{equityLabel}</CardTitle>
                <DollarSign className="size-4 text-muted-foreground" />
              </CardHeader>
              <CardContent>
                <div className={`text-xl font-semibold ${Number(data.equity) >= 0 ? "text-primary" : "text-destructive"}`}>
                  {equityAmount}
                </div>
              </CardContent>
            </Card>
          </div>

          <Card>
            <CardHeader>
              <CardTitle>{t("description")}</CardTitle>
            </CardHeader>
            <CardContent className="bk-amount space-y-4 text-sm">
              <div>
                <h3 className="mb-1 text-base font-semibold">{t("assets")}</h3>
                <div>
                  <div className={lineClass}>
                    <div>{t("cash")}
                      {data.posReceipts != null && <p className="text-xs text-muted-foreground">
                        {Number(data.posRefunds) > 0 ? (id ? "Dari kasir setelah retur" : "From POS after returns") :
                          (id ? "Dari kasir" : "From POS")} {formatCurrency(data.posReceipts)}
                      </p>}
                      {data.openingCash != null && Number(data.openingCash) !== 0 && <p className="text-xs text-muted-foreground">
                        {id ? "Termasuk saldo awal" : "Includes opening balances"} {formatCurrency(data.openingCash)}
                      </p>}
                      <p className="text-xs text-muted-foreground">{t("deductedExpenses", { amount: formatCurrency(data.liabilities.expenses) })}</p>
                      {data.supplierPayments != null && <p className="text-xs text-muted-foreground">{t(Number(data.supplierRefunds) > 0 ? "paidSuppliersNet" : "paidSuppliers", { amount: formatCurrency(data.supplierPayments) })}</p>}
                      {data.supplierRefunds != null && Number(data.supplierRefunds) > 0 &&
                        <p className="text-xs text-muted-foreground">{t("receivedRefunds", { amount: formatCurrency(data.supplierRefunds) })}</p>}
                      {data.customerRefunds != null && Number(data.customerRefunds) > 0 &&
                        <p className="text-xs text-muted-foreground">{t("refundedCustomers", { amount: formatCurrency(data.customerRefunds) })}</p>}
                    </div>
                    <span className={amountClass}>{formatCurrency(data.assets.cash)}</span>
                  </div>
                  <div className={lineClass}>
                    <span>{t("receivables")} ({data.invoiceCounts.outstanding} invoice)</span>
                    <span className={amountClass}>{formatCurrency(data.assets.receivables)}</span>
                  </div>
                  {data.assets.supplierAdvances != null && Number(data.assets.supplierAdvances) !== 0 &&
                    <div className={lineClass}>
                      <span>{id ? "Uang muka pemasok" : "Supplier advances"}</span>
                      <span className={amountClass}>{formatCurrency(data.assets.supplierAdvances)}</span>
                    </div>}
                  {(["supplierRefundsDue", "supplierReplacementsDue"] as const).map(key => {
                    const amount = data.assets[key];
                    return amount != null && Number(amount) > 0 && <div key={key} className={lineClass}>
                      <Link href="/dashboard/purchase-orders" className="underline underline-offset-4">{t(key)}</Link>
                      <span className={amountClass}>{formatCurrency(amount)}</span>
                    </div>;
                  })}
                  <div className={lineClass}>
                    <span>{inventoryLabel}</span>
                    <span className={amountClass}>{inventoryAmount}</span>
                  </div>
                  <div className="bk-total flex flex-wrap justify-between gap-x-3 py-3 text-base">
                    <span>{t(partial ? "knownAssets" : "totalAssets")}</span>
                    <span className="ml-auto text-right">{valuation ? formatCurrency(data.assets.total) : "—"}</span>
                  </div>
                </div>
              </div>

              <Separator />

              <div>
                <h3 className="mb-1 text-base font-semibold">{t("liabilities")}</h3>
                <div>
                  <div className={lineClass}>
                    <div>
                      <span>VAT / PPN</span>
                      <p className="text-xs text-muted-foreground">{data.invoiceCounts.paid} invoice</p>
                    </div>
                    <span className={amountClass}>{formatCurrency(data.tax.collected)}</span>
                  </div>
                  {data.liabilities.supplierPayables != null && <div className={lineClass}>
                    <Link href="/dashboard/payables" className="underline underline-offset-4">{t("payables")}</Link>
                    <span className={amountClass}>{formatCurrency(data.liabilities.supplierPayables)}</span>
                  </div>}
                  {data.liabilities.customerBalances != null && Number(data.liabilities.customerBalances) > 0 &&
                    <div className={lineClass}>
                      <Link href="/dashboard/payments/customer-balances" className="underline underline-offset-4">{t("customerBalances")}</Link>
                      <span className={amountClass}>{formatCurrency(data.liabilities.customerBalances)}</span>
                      <p className="w-full text-xs text-muted-foreground">{t("customerBalanceHint")}</p>
                    </div>}
                  {Number(data.tax.outstanding) > 0 && (
                    <div className={lineClass}>
                      <div>
                        <span>{t("taxOutstanding")}</span>
                        <p className="text-xs text-muted-foreground">{data.invoiceCounts.outstanding} invoice</p>
                      </div>
                      <span className={amountClass}>{formatCurrency(data.tax.outstanding)}</span>
                    </div>
                  )}
                  <div className="bk-total flex flex-wrap justify-between gap-x-3 py-3 text-base">
                    <span>{t("totalLiabilities")}</span>
                    <span className="ml-auto text-right">{formatCurrency(data.liabilities.total)}</span>
                  </div>
                </div>
              </div>

              <Separator />

              <div className={`flex flex-wrap items-baseline justify-between gap-x-3 rounded-sm px-4 py-4 text-lg font-semibold ${
                Number(data.equity) >= 0 ? "bg-accent text-primary" : "bg-destructive/5 text-destructive"
              }`}>
                <span>{equityLabel} ({t("assets")} - {t("liabilities")})</span>
                <span className="ml-auto text-right">{equityAmount}</span>
              </div>
            </CardContent>
          </Card>
          <MonthlyCashFlow key={revision} currencyCode={data.currencyCode} asOf={asOf} />
        </>
      )}
    </div>
  );
}

interface CashFlow extends ReportCurrency {
  operatingActivities: CashActivities;
  netCashFlow: MinorAmount;
}

function MonthlyCashFlow({ currencyCode, asOf }: { currencyCode: string; asOf: string }) {
  const t = useTranslations("reports.balanceSheet");
  const [month, setMonth] = useState(() => (asOf || jakartaDay.format(new Date())).slice(0, 7));
  const through = asOf && month === asOf.slice(0, 7) ? asOf : "";
  const [result, setResult] = useState<CashFlow | "error" | null>(null);
  useEffect(() => {
    if (!month) return;
    const controller = new AbortController();
    const [year, number] = month.split("-").map(Number);
    const to = through || new Date(Date.UTC(year, number, 0)).toISOString().slice(0, 10);
    const params = new URLSearchParams({ from: month + "-01", to, currencyCode });
    async function load() {
      const response = await authService.fetchWithAuth("/reports/cash-flow?" + params, { signal: controller.signal });
      if (!response.ok) throw Error();
      const { data } = await response.json();
      if (!controller.signal.aborted) setResult(data?.currencyCode === currencyCode ? data : "error");
    }
    void load().catch(() => { if (!controller.signal.aborted) setResult("error"); });
    return () => controller.abort();
  }, [month, currencyCode, through]);
  const refunds = result && result !== "error" ? result.operatingActivities.outflows.customerRefunds : undefined;
  const received = result && result !== "error" ? result.operatingActivities.inflows.supplierRefunds : undefined;
  const { increase, decrease } = cashAdjustments(result && result !== "error" ? result.operatingActivities : undefined);
  return <Card>
    <CardHeader className="flex flex-wrap items-center justify-between gap-2">
      <CardTitle>{t("cashFlow")}{through && <span className="mt-2 block text-xs font-normal text-muted-foreground">
        {t("asOf")} {through} WIB
      </span>}</CardTitle>
      <input className="min-h-11 min-w-0 max-w-full rounded-md border px-3 text-sm" aria-label={t("flowMonth")} type="month"
        value={month} onChange={e => { setMonth(e.target.value); setResult(null); }} />
    </CardHeader>
    <CardContent aria-live="polite">
      {result === "error" ? <p role="alert">{t("loadError")}</p> : !month ? t("flowMonth") : !result ? <Loader2 className="size-5 animate-spin" /> :
        <dl className="divide-y text-sm">
          {([
            ["inflows", result.operatingActivities.inflows.total],
            ["cashCountIn", increase],
            [Number(received) < 0 ? "supplierRefundCorrection" : "supplierRefundShare", Number(received) ? received : undefined],
            ["outflows", result.operatingActivities.outflows.total],
            ["cashCountOut", decrease],
            ["supplierShare", result.operatingActivities.outflows.supplierPayments],
            [Number(refunds) < 0 ? "refundReversal" : "refundShare", Number(refunds) ? refunds : undefined],
            ["netFlow", result.netCashFlow],
          ] as const).map(([label, value]) => value != null && <div key={label} className={`flex flex-wrap items-baseline justify-between gap-x-3 py-3 ${label === "netFlow" ? "bk-total text-base" : label === "inflows" || label === "outflows" ? "" : "pl-3 text-muted-foreground"}`}>
            <dt>{t(label)}</dt><dd className="bk-amount ml-auto text-right">{formatMoney(value, currencyCode, result.currencyMinorUnit)}</dd>
          </div>)}
        </dl>}
    </CardContent>
  </Card>;
}
