"use client";

import { useId, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Download, Upload } from "lucide-react";
import { authService } from "@/lib/auth";
import { formatMinor } from "@/lib/money";
import type { InvoiceCurrency } from "./use-business-currency";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "./ui/dialog";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

type Catalog = "customers" | "products";
type Action = "preview" | "confirm";
type RowStatus = "ready" | "duplicate" | "invalid" | "imported";
interface PreviewRow {
  row: number;
  name: string;
  status: RowStatus;
  reason: string;
  message: string;
  correction?: { sourceRow: number; cells: string[] };
  details?: { email?: string; phone?: string; address?: string; npwp?: string; price?: number; unit?: string; unitCost?: number };
}
interface ImportResult {
  rows: PreviewRow[];
  summary: Record<RowStatus, number>;
  currencyCode?: string;
  currencyMinorUnit?: number;
  correctionColumns?: string[];
}
type Props = { kind: Catalog; owner: boolean; currency?: InvoiceCurrency | null; onImported: () => Promise<void> };
const maxFileChars = 180_000; // Recovery files include annotations in addition to the 60,000 data characters.
const statusStyle = {
  ready: "bg-blue-50 text-blue-900 dark:bg-blue-950 dark:text-blue-200",
  imported: "bg-emerald-50 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200",
  duplicate: "bg-muted text-muted-foreground",
  invalid: "bg-destructive/10 text-destructive",
};

function exampleCsv({ kind, currency, owner }: Props) {
  if (kind === "customers") return 'name,email,phone,address,npwp\r\nToko Melati,melati@example.com,081234567890,"Jl. Melati 2, Bandung",\r\n';
  const headers = ["name", "price", "unit", "currencyCode"];
  const row = ["Kopi bubuk 250 g", currency?.code === "IDR" ? "25000" : "25", "pak", currency?.code ?? ""];
  if (owner) {
    headers.push("unitCost");
    row.push(currency?.code === "IDR" ? "17000" : "17");
  }
  return headers.join(",") + "\r\n" + row.join(",") + "\r\n";
}

function csvRecord(cells: string[]) {
  return cells.map(value => /[",;\r\n]|^\s|\s$/.test(value) ? '"' + value.replace(/"/g, '""') + '"' : value).join(",");
}

export function CatalogCsvImport(props: Props) {
  const t = useTranslations("catalogCsv");
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  return <Dialog open={open} onOpenChange={value => { if (!busy) setOpen(value); }}>
    <DialogTrigger asChild><Button variant="outline" type="button"><Upload aria-hidden />{t("open")}</Button></DialogTrigger>
    {open && <ImportDialog {...props} busy={busy} setBusy={setBusy} close={() => setOpen(false)} />}
  </Dialog>;
}

function ImportDialog(props: Props & { busy: boolean; setBusy: (busy: boolean) => void; close: () => void }) {
  const { kind, owner, currency, onImported, busy, setBusy, close } = props;
  const t = useTranslations("catalogCsv");
  const common = useTranslations("common");
  const locale = useLocale();
  const filenameId = useId();
  const [file, setFile] = useState<File | null>(null);
  const [review, setReview] = useState<{ action: Action; data: ImportResult; csv: string } | null>(null);
  const [error, setError] = useState("");
  const [refreshFailed, setRefreshFailed] = useState(false);
  const inFlight = useRef(false);
  const product = kind === "products";
  const example = exampleCsv(props);

  function downloadCorrections() {
    if (!review?.data.correctionColumns) return;
    const lines = [csvRecord([t("sourceColumn"), t("reasonColumn"), ...review.data.correctionColumns])];
    for (const row of review.data.rows) {
      if (row.status !== "invalid" || !row.correction) continue;
      const reason = t.has("reason." + row.reason) ? t("reason." + row.reason) : row.message;
      lines.push(csvRecord([String(row.correction.sourceRow), reason, ...row.correction.cells]));
    }
    const url = URL.createObjectURL(new Blob(["\ufeff", lines.join("\r\n")], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "billku-" + kind + "-corrections.csv";
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function refreshCatalog() {
    try { await onImported(); setRefreshFailed(false); }
    catch { setRefreshFailed(true); }
  }

  async function submit(action: Action) {
    if (!file || inFlight.current || (action === "confirm" && review?.action !== "preview")) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    const scope = authService.getCacheScope();
    try {
      if (file.size > maxFileChars * 4) { setError(t("tooLarge")); return; }
      let csv = review?.csv;
      if (action === "preview" || csv === undefined) {
        try { csv = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer()); }
        catch { setError(t("encoding")); return; }
        if (csv.length > maxFileChars) { setError(t("tooLarge")); return; }
      }
      const payload = action === "confirm" && product
        ? { csv, currencyCode: review?.data.currencyCode, currencyMinorUnit: review?.data.currencyMinorUnit } : { csv };
      const res = await authService.fetchWithAuth(`/${kind}/import/${action}`, {
        method: "POST", body: JSON.stringify(payload), cache: "no-store",
      });
      if (authService.getCacheScope() !== scope) return;
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        if (res.status === 403) setError(t(product && !owner ? "productForbidden" : "forbidden"));
        else if (res.status === 409) { setReview(null); setError(t("previewChanged")); await refreshCatalog(); }
        else if (res.status === 400 || res.status === 413) {
          const detail = Array.isArray(body?.message) ? body.message.join(" ") : body?.message;
          setError([t("fileProblem"), locale.startsWith("id") && typeof detail === "string" && detail].filter(Boolean).join(" "));
        } else throw new Error();
        return;
      }
      const data: ImportResult = body?.data;
      if (!Array.isArray(data?.rows) || !data.summary || (product && (!data.currencyCode || !Number.isInteger(data.currencyMinorUnit)))) {
        throw new Error();
      }
      setReview({ action, data, csv });
      if (action === "confirm" || (!data.summary.ready && data.summary.duplicate > 0)) await refreshCatalog();
    } catch {
      if (authService.getCacheScope() !== scope) return;
      if (action === "confirm") setReview(null);
      setError(t(action === "confirm" ? "unconfirmed" : "previewFailed"));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  const summary = review?.data.summary;
  return <DialogContent showCloseButton={false} className="flex max-h-[92dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl">
    <DialogHeader className="shrink-0 border-b px-4 py-4 text-left sm:px-6">
      <DialogTitle>{t(product ? "productsTitle" : "customersTitle")}</DialogTitle>
      <DialogDescription>{t("description")}</DialogDescription>
    </DialogHeader>
    <div className="min-h-0 space-y-4 overflow-y-auto p-4 sm:px-6">
      <div className="space-y-2">
        <Label htmlFor={filenameId}>{t("file")}</Label>
        <Input type="file" id={filenameId} accept=".csv,text/csv" disabled={busy} aria-describedby={filenameId + "-hint"}
          className="min-w-0" onChange={event => {
            setFile(event.target.files?.[0] ?? null); setReview(null); setError(""); setRefreshFailed(false);
          }} />
        <p id={filenameId + "-hint"} className="text-sm text-muted-foreground">{t("format")}</p>
      </div>
      <details className="rounded-lg border px-3 py-2 text-sm">
        <summary className="cursor-pointer py-1 font-medium">{t("columns")}</summary>
        <p className="mt-2">{t(product ? "productColumns" : "customerColumns")}</p>
        {product && currency && <p className="mt-2">{t("businessCurrency", { currency: currency.code })}</p>}
        {product && <p className="mt-2">{t(owner ? "ownerCost" : "adminCost")}</p>}
        <pre className="mt-2 overflow-auto rounded-md bg-muted p-2 text-xs">{example.trimEnd()}</pre>
      </details>
      <Button asChild variant="link" className="h-auto min-h-9 justify-start p-0"><a download={"billku-" + kind + ".csv"}
        href={"data:text/csv;charset=utf-8," + encodeURIComponent("\ufeff" + example)}><Download aria-hidden />{t("download")}</a></Button>
      {review && summary && <>
        <div className="space-y-1 border-t pt-4" aria-live="polite">
          <h3 className="font-semibold">{t(review.action === "preview" ? "previewTitle" : "resultTitle")}</h3>
          <p className="text-sm">{t(review.action === "preview" ? "previewCounts" : "savedCounts", summary)}</p>
          {summary.invalid > 0 && review.data.correctionColumns && <>
            <p className="text-sm text-muted-foreground">{t("fixRows")}</p>
            <Button type="button" variant="outline" disabled={busy} onClick={downloadCorrections}
              className="h-auto min-h-10 max-w-full whitespace-normal text-start"><Download aria-hidden />{t("downloadCorrections")}</Button>
          </>}
        </div>
        <ul aria-label={t("rows")} className="divide-y rounded-lg border">
          {review.data.rows.map(row => <ImportRow key={row.row} row={row} owner={owner}
            currencyCode={review.data.currencyCode} digits={review.data.currencyMinorUnit} />)}
        </ul>
      </>}
      {refreshFailed && <div role="alert" className="space-y-1 text-sm"><p>{t("refreshFailed")}</p>
        <Button variant="outline" disabled={busy} onClick={async () => { setBusy(true); try { await refreshCatalog(); } finally { setBusy(false); } }}>{t("refresh")}</Button>
      </div>}
    </div>
    {error && <p role="alert" className="max-h-[24dvh] shrink-0 overflow-y-auto wrap-anywhere border-t px-4 py-2 text-sm text-destructive">{error}</p>}
    <DialogFooter className="shrink-0 flex-row flex-wrap items-center justify-end gap-2 border-t p-3 sm:px-6">
      <Button type="button" variant="outline" disabled={busy} onClick={close}>{review?.action === "confirm" ? t("done") : common("cancel")}</Button>
      {review?.action === "preview" && summary && summary.ready > 0
        ? <Button type="button" disabled={busy} onClick={() => submit("confirm")}>{busy ? t("saving") : t("save", { count: summary.ready })}</Button>
        : <Button type="button" disabled={!file || busy} onClick={() => submit("preview")}>{busy ? t("checking") : t(review ? "previewAgain" : "preview")}</Button>}
    </DialogFooter>
  </DialogContent>;
}

function ImportRow({ row, owner, currencyCode, digits }: {
  row: PreviewRow; owner: boolean; currencyCode?: string; digits?: number;
}) {
  const t = useTranslations("catalogCsv");
  const locale = useLocale();
  const fields = row.details;
  const formatter = currencyCode && digits !== undefined ? new Intl.NumberFormat(locale, {
    style: "currency", currency: currencyCode, currencyDisplay: "code", minimumFractionDigits: digits, maximumFractionDigits: digits,
  }) : null;
  const amounts = [
    { label: "price", value: fields?.price },
    { label: "unitCost", value: owner ? fields?.unitCost : undefined },
  ];
  return <li className="space-y-1 px-3 py-2 text-sm">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="min-w-0"><span className="me-2 text-xs text-muted-foreground">{t("row", { number: row.row })}</span>
        {row.name && <span className="wrap-anywhere font-medium">{row.name}</span>}</div>
      <span className={`rounded px-2 py-0.5 text-xs font-medium ${statusStyle[row.status]}`}>{t("status." + row.status)}</span>
    </div>
    {fields && <dl className="space-y-0.5 text-muted-foreground">
      {(["email", "phone", "address", "npwp", "unit"] as const).map(key => fields[key] && <div key={key} className="flex flex-wrap gap-x-2"><dt>{t(key)}</dt><dd className="wrap-anywhere text-foreground">{fields[key]}</dd></div>)}
      {formatter && digits !== undefined && amounts.map(({ label, value }) => value != null && <div key={label} className="flex flex-wrap gap-x-2">
        <dt>{t(label)}</dt><dd className="wrap-anywhere tabular-nums text-foreground">{formatMinor(value, digits, formatter)}</dd></div>)}
    </dl>}
    {(row.status === "invalid" || row.status === "duplicate") &&
      <p className="wrap-anywhere">{t.has("reason." + row.reason) ? t("reason." + row.reason) : row.message}</p>}
  </li>;
}
