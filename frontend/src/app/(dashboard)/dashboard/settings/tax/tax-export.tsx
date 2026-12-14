"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Download, FileSpreadsheet, RefreshCw } from "lucide-react";
import { useSync } from "@/components/sync-provider";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { authService } from "@/lib/auth";
import { jakartaDay } from "@/lib/jakarta-date";
import { formatMoney, type MinorAmount } from "@/lib/money";

type Filter = { currencyCode: string; from: string; to: string };
type Preview = {
  currencyCode: string;
  currencyMinorUnit: number;
  availableCurrencies: string[];
  version: string;
  summary: {
    totalInvoices: number;
    totalDPP: MinorAmount;
    ppnOutputTotal: MinorAmount;
    period: { from: string | null; to: string | null };
  };
};

function currentMonth() {
  const to = jakartaDay.format(new Date());
  return { from: to.slice(0, 7) + "-01", to };
}

function queryFor({ currencyCode, from, to }: Filter) {
  const params = new URLSearchParams({ currencyCode });
  if (from) params.set("from", from);
  if (to) params.set("to", to);
  return params;
}

function matches(data: Preview | null, filter: Filter): data is Preview {
  const amount = (value: MinorAmount) => typeof value === "string" ? /^\d+$/.test(value) : Number.isSafeInteger(value) && value >= 0;
  const totals = data?.summary;
  return !!data && !!totals && data.currencyCode === filter.currencyCode &&
    totals.period?.from === (filter.from || null) && totals.period.to === (filter.to || null) &&
    Number.isInteger(data.currencyMinorUnit) && data.currencyMinorUnit >= 0 && data.currencyMinorUnit <= 20 &&
    Array.isArray(data.availableCurrencies) && data.availableCurrencies.includes(filter.currencyCode) &&
    Number.isSafeInteger(totals.totalInvoices) && totals.totalInvoices >= 0 && amount(totals.totalDPP) &&
    amount(totals.ppnOutputTotal) && /^[a-f0-9]{64}$/.test(data.version);
}

export function TaxExport({ defaultCurrency }: { defaultCurrency: string }) {
  const t = useTranslations("settings.tax");
  const { isOnline } = useSync();
  const [filter, setFilter] = useState<Filter>(() => ({ currencyCode: defaultCurrency, ...currentMonth() }));
  const [currencies, setCurrencies] = useState([defaultCurrency]);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [state, setState] = useState<"loadingPreview" | "previewError" | "stale" | "exporting" | "exportReady" | "exportError" | null>("loadingPreview");
  const active = useRef<AbortController | null>(null);
  const { currencyCode, from, to } = filter;
  const invalid = !!from && !!to && from > to;
  const exporting = state === "exporting";
  const canDownload = isOnline && !exporting && !invalid && matches(preview, filter) && preview.summary.totalInvoices > 0;

  function change(update: Partial<Filter>) {
    if (active.current) return;
    setFilter({ ...filter, ...update });
    setPreview(null);
    setState("loadingPreview");
  }

  useEffect(() => {
    if (invalid) return;
    const controller = new AbortController();
    async function load() {
      try {
        const response = await authService.fetchWithAuth("/tax/summary?" + queryFor(filter), {
          signal: controller.signal, cache: "no-store",
        });
        if (!response.ok) throw new Error();
        const { data } = await response.json();
        if (!matches(data, filter)) throw new Error();
        if (controller.signal.aborted) return;
        setCurrencies(data.availableCurrencies);
        setPreview(data);
        setState(null);
      } catch {
        if (!controller.signal.aborted) setState("previewError");
      }
    }
    const timer = setTimeout(load, 200);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [filter, invalid]);

  useEffect(() => () => active.current?.abort(), []);

  async function download(detailed: boolean) {
    if (!canDownload || !preview || !navigator.onLine || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setState("exporting");
    try {
      const params = queryFor(filter);
      params.set("expectedVersion", preview.version);
      const endpoint = detailed ? "/tax/efaktur-export" : "/invoices/export/efaktur";
      const response = await authService.fetchWithAuth(endpoint + "?" + params, {
        signal: controller.signal, cache: "no-store",
      });
      if (controller.signal.aborted) return;
      if (response.status === 409 || response.status === 400) {
        setPreview(null);
        setState(response.status === 409 ? "stale" : "previewError");
        return;
      }
      if (!response.ok || !/^text\/csv\b/i.test(response.headers.get("content-type") || "")) throw new Error();
      const file = await response.blob();
      if (controller.signal.aborted) return;
      if (!file.size) throw new Error();
      const link = document.createElement("a");
      link.href = URL.createObjectURL(file);
      link.download = [detailed ? "efaktur-FK-OF" : "efaktur", currencyCode, from || "start", to || "end", "WIB"].join("-") + ".csv";
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
      setState("exportReady");
    } catch {
      if (!controller.signal.aborted) setState("exportError");
    } finally { active.current = null; }
  }

  return <Card>
    <CardHeader>
      <CardTitle className="flex items-center gap-2"><FileSpreadsheet aria-hidden size={20} />{t("eFaktur")}</CardTitle>
      <CardDescription>{t("eFakturDesc")}</CardDescription>
    </CardHeader>
    <CardContent className="space-y-4">
      <fieldset className="min-w-0 space-y-3" disabled={exporting}>
        <legend className="sr-only">{t("filters")}</legend>
        <div className="grid gap-3 sm:grid-cols-[auto_1fr_1fr]">
          <div className="min-w-0 space-y-1.5">
            <Label htmlFor="tax-currency">{t("currency")}</Label>
            <select id="tax-currency" className="h-11 w-full rounded-md border bg-background px-3 text-sm"
              value={currencyCode} onChange={event => change({ currencyCode: event.target.value })}>
              {currencies.map(code => <option key={code} value={code}>{code}</option>)}
            </select>
          </div>
          <div className="min-w-0 space-y-1.5"><Label htmlFor="export-from">{t("from")}</Label>
            <Input id="export-from" type="date" className="h-11" value={from} max={to || undefined}
              aria-invalid={invalid} onChange={event => change({ from: event.target.value })} /></div>
          <div className="min-w-0 space-y-1.5"><Label htmlFor="export-to">{t("to")}</Label>
            <Input id="export-to" type="date" className="h-11" value={to} min={from || undefined}
              aria-invalid={invalid} onChange={event => change({ to: event.target.value })} /></div>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button type="button" className="min-h-11" variant="outline" onClick={() => change(currentMonth())}>{t("thisMonth")}</Button>
          <Button type="button" className="min-h-11" variant="outline" onClick={() => change({ from: "", to: "" })}>{t("allDates")}</Button>
        </div>
      </fieldset>
      {invalid ? <p role="alert" className="text-sm text-destructive">{t("invalidDates")}</p> : <>
        {preview && <Totals preview={preview} />}
        {state && state !== "exporting" && <p role={state === "loadingPreview" || state === "exportReady" ? "status" : "alert"}
          className="text-sm">{t(state)}</p>}
      </>}
      {!isOnline && <p role="status" className="text-sm">{t("reportOffline")}</p>}
      <div className="flex flex-wrap gap-2">
        <Button onClick={() => download(false)} disabled={!canDownload} className="min-h-11 w-full sm:w-auto">
          <Download aria-hidden />{t(exporting ? "exporting" : "download")}
        </Button>
        <Button variant="outline" onClick={() => download(true)} disabled={!canDownload} className="min-h-11 w-full sm:w-auto">
          <Download aria-hidden />{t("downloadItems")}
        </Button>
        <Button variant="outline" disabled={invalid || !isOnline || exporting || state === "loadingPreview"}
          onClick={() => change({})} className="min-h-11 w-full sm:w-auto"><RefreshCw aria-hidden />{t("refreshPreview")}</Button>
      </div>
      <p className="text-sm text-muted-foreground">{t("csvScope")}</p>
    </CardContent>
  </Card>;
}

function Totals({ preview }: { preview: Preview }) {
  const t = useTranslations("settings.tax");
  const { currencyCode, currencyMinorUnit, summary } = preview;
  const { from, to } = summary.period;
  const money = (value: MinorAmount) => formatMoney(value, currencyCode, currencyMinorUnit);
  const period = from && to ? from + " – " + to : from ? t("since", { from }) : to ? t("through", { to }) : t("allDates");
  return <section aria-label={t("preview")} className="space-y-3 rounded-lg border bg-muted/40 p-4 text-sm">
    <div>
      <h2 className="font-semibold">{t("preview")} · {currencyCode}</h2>
      <p className="text-muted-foreground">{period} WIB</p>
    </div>
    {!summary.totalInvoices ? <p>{t("empty")}</p> : <dl className="space-y-2 tabular-nums">
      <div className="flex flex-wrap justify-between gap-x-2"><dt>{t("count")}</dt><dd>{summary.totalInvoices}</dd></div>
      <div className="flex flex-wrap justify-between gap-x-2"><dt>{t("taxBase")}</dt><dd className="break-all">{money(summary.totalDPP)}</dd></div>
      <div className="flex flex-wrap justify-between gap-x-2 border-t pt-2 font-semibold">
        <dt>{t("output")}</dt><dd className="break-all">{money(summary.ppnOutputTotal)}</dd>
      </div>
    </dl>}
    {currencyCode !== "IDR" && <p className="text-muted-foreground">{t("foreignCurrency", { code: currencyCode })}</p>}
  </section>;
}
