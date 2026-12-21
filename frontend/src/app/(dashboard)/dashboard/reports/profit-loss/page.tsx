"use client";

import { useEffect, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { AlertTriangle, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { CurrencyPicker, type ReportCurrency } from "@/components/report-currency";
import { HistoricalCosts } from "@/components/historical-costs";
import { MonthlyClose } from "../monthly-close";
import { LegacyReceipts, PosSummary, type PosFigures } from "../pos-summary";
import { PosCosts } from "../pos-costs";
import { formatMoney, type MinorAmount } from "@/lib/money";
import { authService } from "@/lib/auth";
import { defaultReportPeriod } from "@/lib/jakarta-date";

interface ProfitLossData extends ReportCurrency, PosFigures {
  revenue: MinorAmount;
  costOfGoodsSold: MinorAmount;
  freeGoodsCost?: MinorAmount;
  grossProfit: MinorAmount;
  grossMarginPercent: number | null;
  totalExpenses: MinorAmount;
  netProfit: MinorAmount;
  netMarginPercent: number | null;
  expenseBreakdown: { category: string; amount: MinorAmount }[];
  invoiceCount: number;
  missingCostCount: number;
  missingInvoiceCount: number;
  taxCollected: MinorAmount;
  customerRefunds: MinorAmount;
  returns: MinorAmount;
  period: { from: string | null; to: string | null };
}

export default function ProfitLossPage() {
  const t = useTranslations("reports.profitLoss"), common = useTranslations("common");
  const [range, setRange] = useState(() => defaultReportPeriod(new Date()));
  const [query, setQuery] = useState({ ...range, currencyCode: "" });
  const [data, setData] = useState<ProfitLossData | null>(null);
  const [state, setState] = useState<"loading" | "failed" | "ready">("loading");
  const invalidRange = !!range.from && !!range.to && range.from > range.to;

  function load(next: typeof query) {
    setState("loading");
    setQuery(next);
  }

  useEffect(() => {
    const controller = new AbortController();
    async function read() {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) if (value) params.set(key, value);
      const response = await authService.fetchWithAuth(`/reports/profit-loss?${params}`, {
        cache: "no-store", signal: controller.signal,
      });
      if (!response.ok) throw new Error();
      const result = (await response.json()).data as ProfitLossData;
      if (result?.costOfGoodsSold == null || result.grossProfit == null ||
        (query.currencyCode && result.currencyCode !== query.currencyCode)) throw new Error();
      if (!controller.signal.aborted) {
        setData(result);
        setState("ready");
      }
    }
    read().catch(() => { if (!controller.signal.aborted) setState("failed"); });
    return () => controller.abort();
  }, [query]);

  return <div className="space-y-5">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h1 className="text-2xl font-bold tracking-tight sm:text-3xl">{t("title")}</h1>
      <div className="flex flex-wrap items-center gap-2">
        {data && <CurrencyPicker value={query.currencyCode || data.currencyCode} options={data.availableCurrencies}
          onChange={currencyCode => load({ ...query, currencyCode })} />}
        <MonthlyClose />
      </div>
    </div>
    <form className="grid grid-cols-2 items-end gap-3 sm:grid-cols-[1fr_1fr_auto]" onSubmit={event => {
      event.preventDefault();
      if (!invalidRange) load({ ...query, ...range });
    }}>
      <div className="min-w-0 space-y-2">
        <Label htmlFor="report-from">{t("startDate")}</Label>
        <Input className="h-11" id="report-from" type="date" value={range.from}
          onChange={e => setRange({ ...range, from: e.target.value })} />
      </div>
      <div className="min-w-0 space-y-2">
        <Label htmlFor="report-to">{t("endDate")}</Label>
        <Input className="h-11" id="report-to" type="date" value={range.to}
          onChange={e => setRange({ ...range, to: e.target.value })} />
      </div>
      <Button className="col-span-2 h-11 sm:col-span-1" disabled={invalidRange || state === "loading"}>
        {t("generateReport")}
      </Button>
      {invalidRange && <p className="col-span-full text-sm text-destructive" role="alert">{t("invalidRange")}</p>}
    </form>
    {state === "loading" && <p className="flex items-center justify-center gap-2 py-12 text-muted-foreground" role="status">
      <Loader2 className="size-5 motion-safe:animate-spin" aria-hidden />{t("generating")}
    </p>}
    {state === "failed" && <div role="alert" className="space-y-3">
      <p>{t("loadError")}</p>
      <Button variant="outline" onClick={() => load({ ...query })}>{common("tryAgain")}</Button>
    </div>}
    {state === "ready" && data && <Report data={data} applied={query}
      refresh={() => load({ ...query, currencyCode: data.currencyCode })} />}
  </div>;
}

function Report({ data, applied, refresh }: {
  data: ProfitLossData; applied: { from: string; to: string }; refresh: () => void;
}) {
  const t = useTranslations("reports.profitLoss"), expenses = useTranslations("expenses");
  const ledger = useTranslations("billingLedger");
  const locale = useLocale();
  const provisional = data.missingCostCount > 0 || data.missingInvoiceCount > 0 || !!data.missingPosCount || !!data.legacyPosCount;
  const hasPos = !!data.posCount || !!data.posReturnCount;
  const hasReturns = BigInt(data.returns ?? 0) !== BigInt(0) || BigInt(data.customerRefunds ?? 0) !== BigInt(0);
  const hasReversals = BigInt(data.returns ?? 0) < 0 || BigInt(data.customerRefunds ?? 0) < 0;
  const money = (value: MinorAmount) => formatMoney(value, data.currencyCode, data.currencyMinorUnit);
  const date = (value: string | null) => value ? new Date(value).toLocaleDateString(locale, { timeZone: "Asia/Jakarta" }) : "—";
  const percent = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
  const margin = (value: number | null) => value == null ? "—" : percent.format(value) + "%";
  const categoryNames: Record<string, string> = {
    operational: expenses("categoryOperational"), material: expenses("categoryMaterial"), salary: expenses("categorySalary"),
    utilities: expenses("categoryUtilities"), marketing: expenses("categoryMarketing"), other: expenses("categoryOther"),
  };
  const gross = t(provisional ? "provisionalGross" : "grossProfit");
  const net = t(provisional ? "provisionalNet" : "netProfit");
  const receiptCosts = !!data.posCount && <PosCosts filter={{ ...applied, currencyCode: data.currencyCode }}
    missing={!!data.missingPosCount} refresh={refresh} />;
  const review = <HistoricalCosts entry={{ filter: {
    currencyCode: data.currencyCode, from: applied.from, to: applied.to,
  } }} refresh={refresh} />;
  const totals = [
    { label: gross, amount: data.grossProfit, marginLabel: t("grossMargin"), margin: data.grossMarginPercent },
    { label: net, amount: data.netProfit, marginLabel: t("netMargin"), margin: data.netMarginPercent },
  ];

  return <>
    <LegacyReceipts count={data.legacyPosCount} />
    {(data.missingCostCount > 0 || data.missingInvoiceCount > 0 || !!data.missingPosCount) && <div role="status" className="flex gap-3 rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-950 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100">
      <AlertTriangle aria-hidden className="size-5 shrink-0" />
      <div className="space-y-1">
        <p className="font-semibold">{t("provisional")}</p>
        {!!data.missingPosCount && <p>{locale === "id"
          ? `HPP belum lengkap untuk ${data.missingPosCount} struk kasir. Laba bisa terlihat lebih tinggi.`
          : `Some costs are missing on ${data.missingPosCount} POS receipt(s). Profit may be overstated.`}</p>}
        {!!data.missingPosCount && receiptCosts}
        {data.missingInvoiceCount > 0 && <>
          <p>{data.missingPosCount ? (locale === "id"
            ? `HPP juga belum lengkap pada ${data.missingInvoiceCount} faktur.`
            : `Costs are also incomplete on ${data.missingInvoiceCount} invoice(s).`) :
            t("missingCosts", { lines: data.missingCostCount, invoices: data.missingInvoiceCount })}</p>
          {review}
        </>}
      </div>
    </div>}
    <div className="bk-paper grid divide-y overflow-hidden sm:grid-cols-2 sm:divide-x sm:divide-y-0">
      {totals.map(total => <section key={total.label} aria-label={total.label}
        className="min-w-0 space-y-1 p-4 last:bg-accent/60 sm:p-5">
        <h2 className="text-sm font-medium text-muted-foreground">{total.label}</h2>
        <p className={`bk-amount wrap-anywhere text-2xl font-semibold tracking-tight sm:text-3xl ${BigInt(total.amount) < 0 ? "text-destructive" : ""}`}>
          {money(total.amount)}
        </p>
        <p className="text-sm text-muted-foreground">{total.marginLabel} <span className="font-medium tabular-nums text-foreground">
          {margin(total.margin)}
        </span></p>
      </section>)}
    </div>
    {data.grossMarginPercent == null && <p className="text-sm text-muted-foreground">{t("noMargin")}</p>}
    <Card className="gap-4 py-4 sm:py-6">
      <CardHeader className="px-4 sm:px-6">
        <CardTitle>{t("breakdown")} · {data.currencyCode}</CardTitle>
        <CardDescription className="tabular-nums">
          {t("period")}: {date(data.period.from)} – {date(data.period.to)} (WIB)
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4 px-4 sm:px-6">
        <dl className="text-sm">
          <ReportLine name={t("revenue")} value={money(data.revenue)} />
          <ReportLine name={t(provisional ? "knownCosts" : "costOfGoodsSold")} value={money(data.costOfGoodsSold)} />
          {data.freeGoodsCost != null && BigInt(data.freeGoodsCost) !== BigInt(0) &&
            <div className="ps-4 text-muted-foreground">
              <ReportLine name={t("freeGoods")} value={money(data.freeGoodsCost)} />
            </div>}
          <ReportLine name={gross} value={money(data.grossProfit)} total />
          {data.expenseBreakdown.map(item => <ReportLine key={item.category}
            name={categoryNames[item.category] ?? item.category} value={money(item.amount)} />)}
          <ReportLine name={t("totalExpenses")} value={money(data.totalExpenses)} />
          <ReportLine name={net} value={money(data.netProfit)} total />
        </dl>
        <PosSummary data={data} code={data.currencyCode} digits={data.currencyMinorUnit} />
        {!data.missingPosCount && receiptCosts}
        <div className="bk-perforation space-y-2 pt-4 text-sm text-muted-foreground">
          <p>{t("invoiceCount", { count: data.invoiceCount })} · {t("taxCollected", { amount: money(data.taxCollected) })}</p>
          {hasReturns && <p className="break-words">{t(hasReversals ? "returnChanges" : "returns", {
            total: money(data.returns), refunds: money(data.customerRefunds),
          })}</p>}
          {(!hasPos || data.invoiceCount > 0) &&
            <p>{hasReturns ? t("returnBasis") : ledger("cashBasis")} {t("costBasis")}</p>}
          {data.freeGoodsCost != null && BigInt(data.freeGoodsCost) !== BigInt(0) && <p>{t("freeGoodsBasis")}</p>}
          {!provisional && (!hasPos || data.invoiceCount > 0) && review}
        </div>
      </CardContent>
    </Card>
  </>;
}

function ReportLine({ name, value, total }: { name: string; value: string; total?: boolean }) {
  return <div className={`flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 py-3 ${total ? "bk-total text-base" : "border-t"}`}>
    <dt className="min-w-0 break-words">{name}</dt>
    <dd className="bk-amount ml-auto min-w-0 wrap-anywhere text-right">{value}</dd>
  </div>;
}
