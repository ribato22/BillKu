"use client";

import { useEffect, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { FileDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { authService } from "@/lib/auth";
import { base, money } from "./reconciliation";

const fields = ["date", "reference", "description", "amount", "credit", "debit", "direction", "currency"] as const;
type Field = typeof fields[number];
interface Mapping {
  columns: Partial<Record<Field, string>>;
  mode: "signed" | "split";
  dateFormat: "iso" | "dmy" | "mdy";
  numberFormat: "plain" | "id" | "en";
  defaultCurrency: string;
  includeOutgoing?: boolean;
}
type Sheet = { csv: string; headers: string[]; mapping: Mapping };
type Preview = { ready: number; duplicates: number; excluded: number; rows: {
  line: number; date: string; reference: string; description: string; referenceEditable: boolean; amount: number; currencyCode: string; currencyMinorUnit: number;
  status: "new" | "duplicate" | "outgoing" | "noReference" | "zero";
  direction: "incoming" | "outgoing";
}[] };
type Imported = { imported: number; duplicates: number; excluded: number };
const example = "date,reference,description,amount,currency\r\n2026-12-01,TRX-1042,INV-1042,250000,IDR\r\n2026-12-02,TRX-1043,PO-1043,-100000,IDR\r\n";
const selectStyle = "h-10 w-full min-w-0 rounded-md border bg-background px-2 text-sm";

async function post<T>(action: string, body: object, signal?: AbortSignal): Promise<T> {
  const response = await authService.fetchWithAuth(base + "/" + action, { method: "POST", body: JSON.stringify(body), signal });
  if (!response.ok) {
    const issue = await response.json().catch(() => null);
    const message = issue?.message;
    if (response.status === 400 || response.status === 409 || response.status === 422) {
      throw new Error(Array.isArray(message) ? message.join(" ") : typeof message === "string" ? message : "");
    }
    throw new Error("");
  }
  return (await response.json()).data;
}

function storedMapping(key: string | null, sheet: Sheet): Mapping | null {
  if (!key) return null;
  try {
    const stored = JSON.parse(localStorage.getItem(key) ?? "null") as Mapping | null;
    if (!stored || !["signed", "split"].includes(stored.mode) || !["iso", "dmy", "mdy"].includes(stored.dateFormat)
      || !["plain", "id", "en"].includes(stored.numberFormat) || !/^[A-Z]{3}$/.test(stored.defaultCurrency) || !stored.columns) return null;
    const columns: Mapping["columns"] = {};
    for (const field of fields) {
      const name = stored.columns[field];
      if (name && !sheet.headers.includes(name)) return null;
      if (name) columns[field] = name;
    }
    return { columns, mode: stored.mode, dateFormat: stored.dateFormat, numberFormat: stored.numberFormat,
      defaultCurrency: stored.defaultCurrency, includeOutgoing: stored.includeOutgoing !== false };
  } catch { return null; }
}

function MappingForm({ sheet, account, storageKey, busy, setBusy, onImported }: {
  sheet: Sheet; account: string; storageKey: string | null; busy: boolean; setBusy: (busy: boolean) => void; onImported: (value: Imported) => void;
}) {
  const t = useTranslations("bankCsv");
  const bank = useTranslations("bankReconciliation");
  const locale = useLocale();
  const [saved] = useState(() => storedMapping(storageKey, sheet));
  const [mapping, setMapping] = useState<Mapping>(saved ?? { ...sheet.mapping, includeOutgoing: true });
  const [preview, setPreview] = useState<Preview | null>(null);
  const [references, setReferences] = useState<Record<string, string>>({});
  const [needsReview, setNeedsReview] = useState(false);
  const [error, setError] = useState("");
  const lock = useRef(false);
  const selectedFields: Field[] = ["date", "reference", "description", ...(mapping.mode === "split" ? ["credit", "debit"] as const : ["amount", "direction"] as const), "currency"];
  const canPreview = Boolean(mapping.columns.date && (mapping.mode === "split"
    ? mapping.columns.credit || (mapping.includeOutgoing && mapping.columns.debit) : mapping.columns.amount)
    && (mapping.columns.currency || /^[A-Z]{3}$/.test(mapping.defaultCurrency)));

  function edit(next: Mapping) {
    setPreview(null);
    setNeedsReview(false);
    setReferences({});
    setError("");
    setMapping(next);
  }
  async function submit() {
    if (!canPreview || lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    const body = { account, csv: sheet.csv, mapping, references: Object.fromEntries(Object.entries(references).filter(([,ref]) => ref.trim())) };
    try {
      if (!preview || needsReview) {
        setPreview(await post<Preview>("preview", body));
        setNeedsReview(false);
      } else {
        const done = await post<Imported>("import", body);
        if (storageKey) {
          try { localStorage.setItem(storageKey, JSON.stringify(mapping)); } catch { /* Optional device preference. */ }
        }
        onImported(done);
      }
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : preview && !needsReview ? bank("importError") : t("previewError"));
      setNeedsReview(true);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  return <form className="space-y-4" onSubmit={e => { e.preventDefault(); void submit(); }}>
    <fieldset disabled={busy} className="space-y-3">
      <legend className="font-medium">{t("mapping")}</legend>
      <p className="text-sm text-muted-foreground">{t(saved ? "reused" : "remember")}</p>
      <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm font-medium">
        <input type="checkbox" className="size-5 shrink-0 accent-primary" checked={mapping.includeOutgoing}
          onChange={e => edit({ ...mapping, includeOutgoing: e.target.checked })} />
        {t("includeOutgoing")}
      </label>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <label className="space-y-1 text-sm">{t("mode")}<select className={selectStyle} value={mapping.mode}
          onChange={e => edit({ ...mapping, mode: e.target.value as Mapping["mode"] })}>
          <option value="signed">{t("signed")}</option><option value="split">{t("split")}</option>
        </select></label>
        {selectedFields.map(field => <label key={field} className="min-w-0 space-y-1 text-sm">{t("fields." + field)}
          <select className={selectStyle} value={mapping.columns[field] ?? ""}
            onChange={e => edit({ ...mapping, columns: { ...mapping.columns, [field]: e.target.value } })}>
            <option value="">{t(["date", "amount"].includes(field) || (field === "credit" && !mapping.includeOutgoing) ? "choose" : "none")}</option>
            {sheet.headers.map(header => <option key={header} value={header}>{header}</option>)}
          </select>
        </label>)}
        {!mapping.columns.currency && <label className="space-y-1 text-sm">{t("defaultCurrency")}<Input maxLength={3} required
          value={mapping.defaultCurrency} onChange={e => edit({ ...mapping, defaultCurrency: e.target.value.toUpperCase() })} /></label>}
        <label className="space-y-1 text-sm">{t("dateFormat")}<select className={selectStyle} value={mapping.dateFormat}
          onChange={e => edit({ ...mapping, dateFormat: e.target.value as Mapping["dateFormat"] })}>
          <option value="iso">YYYY-MM-DD</option><option value="dmy">DD/MM/YYYY</option><option value="mdy">MM/DD/YYYY</option>
        </select></label>
        <label className="space-y-1 text-sm">{t("numberFormat")}<select className={selectStyle} value={mapping.numberFormat}
          onChange={e => edit({ ...mapping, numberFormat: e.target.value as Mapping["numberFormat"] })}>
          <option value="plain">1234.56</option><option value="id">1.234,56</option><option value="en">1,234.56</option>
        </select></label>
      </div>
      <p className="text-sm text-muted-foreground">{t("referenceHint")}</p>
    </fieldset>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {preview && <section aria-label={t("preview")} className="space-y-2">
      <h3 className="font-medium">{t("preview")}</h3>
      <p className="text-sm">{t("counts", { ready: preview.ready, duplicates: preview.duplicates, excluded: preview.excluded })}</p>
      <ul className="max-h-80 divide-y overflow-auto rounded-lg border text-sm">{preview.rows.map(row => <li key={row.line}
        className="grid gap-1 px-3 py-2 sm:grid-cols-[1fr_1fr_auto]">
        <span className="min-w-0 break-words"><time dateTime={row.date}>{row.date}</time>{row.reference && " · " + row.reference}
          {row.description && <span className="block text-muted-foreground">{row.description}</span>}</span>
        <strong className="break-words tabular-nums">{row.status !== "zero" &&
          bank(row.direction === "outgoing" || row.status === "outgoing" ? "outgoing" : "incoming") + " · "}
          {money(row.amount, row, locale)}</strong><span>{t("statuses." + row.status)}</span>
        {row.referenceEditable && <label className="space-y-1 sm:col-span-3">{t("manualReference", { line: row.line })}
          <Input maxLength={128} autoComplete="off" disabled={busy} value={references[row.line] ?? ""} onChange={e => {
            setReferences({ ...references, [row.line]: e.target.value }); setNeedsReview(true); setError("");
          }} /></label>}
      </li>)}</ul>
    </section>}
    {preview && needsReview && <p role="status" className="text-sm">{t("reviewChanges")}</p>}
    <Button type="submit" disabled={busy || !canPreview || Boolean(preview && !needsReview && !preview.ready && !preview.duplicates)}>
      {preview && !needsReview ? bank(busy ? "importing" : "import") : t("preview")}
    </Button>
  </form>;
}

export default function ImportForm({ accounts, onImport }: { accounts: string[]; onImport: () => void }) {
  const bank = useTranslations("bankReconciliation");
  const t = useTranslations("bankCsv");
  const [account, setAccount] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const [error, setError] = useState("");
  const [result, setResult] = useState<Imported | null>(null);
  const [busy, setBusy] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const business = authService.getBusinessId();
  const normalized = account.trim().normalize("NFKC").replace(/\s+/g, " ").toLowerCase();
  const storageKey = business && normalized ? "billku:bank-csv:" + JSON.stringify([business, normalized]) : null;

  useEffect(() => {
    if (!file) return;
    const controller = new AbortController();
    async function readFile(source: File) {
      try {
        if (source.size > 240000) throw new Error(bank("fileSize"));
        let csv: string;
        try { csv = new TextDecoder("utf-8", { fatal: true }).decode(await source.arrayBuffer()); }
        catch { throw new Error(bank("fileEncoding")); }
        if (csv.length > 60000) throw new Error(bank("fileSize"));
        const data = await post<Omit<Sheet, "csv">>("columns", { csv }, controller.signal);
        if (!controller.signal.aborted) setSheet({ ...data, csv });
      } catch (e) {
        if (!controller.signal.aborted) setError(e instanceof Error && e.message ? e.message : t("readError"));
      }
    }
    void readFile(file);
    return () => controller.abort();
  }, [file, bank, t]);

  return <Card><CardHeader><CardTitle>{bank("importTitle")}</CardTitle></CardHeader><CardContent className="space-y-5">
    <div className="grid gap-3 sm:grid-cols-2">
      <div className="min-w-0 space-y-1.5">
        <Label htmlFor="bank-account">{bank("account")}</Label>
        <Input id="bank-account" required disabled={busy} maxLength={80} list="bank-account-options" autoComplete="off" value={account}
          onChange={e => { setAccount(e.target.value); setResult(null); }} placeholder={bank("accountExample")} />
        <datalist id="bank-account-options">{accounts.map(name => <option key={name} value={name} />)}</datalist>
      </div>
      <div className="min-w-0 space-y-1.5">
        <Label htmlFor="statement-csv">{bank("file")}</Label>
        <Input id="statement-csv" ref={picker} disabled={busy} type="file" accept=".csv,text/csv" onChange={e => {
          setFile(e.target.files?.[0] ?? null); setSheet(null); setResult(null); setError("");
        }} />
      </div>
    </div>
    <details className="text-sm"><summary className="cursor-pointer font-medium text-primary">{bank("formatTitle")}</summary>
      <p className="my-2 text-muted-foreground">{t("fileHint")}</p>
      <Button asChild variant="outline" size="sm"><a href={"data:text/csv;charset=utf-8," + encodeURIComponent(example)} download="billku-mutasi.csv">
        <FileDown />{bank("download")}</a></Button>
    </details>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {file && !error && !sheet && <p role="status" className="text-sm">{t("reading")}</p>}
    {file && sheet && account.trim() && <MappingForm key={storageKey ?? normalized} sheet={sheet} account={account.trim()} storageKey={storageKey} busy={busy} setBusy={setBusy}
      onImported={value => { setResult(value); setFile(null); setSheet(null); if (picker.current) picker.current.value = ""; onImport(); }} />}
    {result && <p role="status" className="text-sm">{bank("importResult", result)} {result.excluded > 0 && t("excluded", { count: result.excluded })}</p>}
  </CardContent></Card>;
}
