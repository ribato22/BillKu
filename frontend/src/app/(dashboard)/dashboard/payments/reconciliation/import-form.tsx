"use client";

import { useEffect, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { FileDown } from "lucide-react";
import { useAuth } from "@/components/auth-provider";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { authService } from "@/lib/auth";
import { generateId } from "@/lib/id";
import { base, money } from "./reconciliation";
import { importKey, ImportRejected, runImport, StorageUnavailable, useImportAttempt, type Imported, type UploadBody } from "./import-attempt";
import { ImportRecovery } from "./import-recovery";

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
type Bank = { id: string; account: string; currencyCode: string; date: string };
type Preview = { ready: number; duplicates: number; excluded: number; reviewVersion: string;
  warnings: { reference: string; account: string }[]; rows: {
  line: number; date: string; reference: string; description: string; referenceEditable: boolean; amount: number; currencyCode: string; currencyMinorUnit: number;
  status: "new" | "duplicate" | "outgoing" | "noReference" | "zero";
  direction: "incoming" | "outgoing";
}[] };
type Stage = "idle" | "busy";
const example = "date,reference,description,amount,currency\r\n2026-12-01,TRX-1042,INV-1042,250000,IDR\r\n2026-12-02,TRX-1043,PO-1043,-100000,IDR\r\n";
const selectStyle = "h-10 w-full min-w-0 rounded-md border bg-background px-2 text-sm";

async function post<T>(action: string, body: object, signal?: AbortSignal): Promise<T> {
  const response = await authService.fetchWithAuth(base + "/" + action, { method: "POST", body: JSON.stringify(body), signal });
  if (!response.ok) {
    const issue = await response.json().catch(() => null);
    const message = issue?.message;
    if ([400, 403, 404, 409, 422].includes(response.status)) {
      throw new ImportRejected(Array.isArray(message) ? message.join(" ") : typeof message === "string" ? message : "");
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

function MappingForm({ sheet, account, selected, business, storageKey, stage, setStage, retry, upload }: {
  sheet: Sheet; account: string; selected?: Bank; business: string; storageKey: string;
  stage: Stage; setStage: (stage: Stage) => void; retry: boolean;
  upload: (body: UploadBody, count: number) => Promise<void>;
}) {
  const t = useTranslations("bankCsv");
  const bank = useTranslations("bankReconciliation");
  const locale = useLocale();
  const id = locale === "id";
  const busy = stage === "busy";
  const [saved] = useState(() => storedMapping(storageKey, sheet));
  const [mapping, setMapping] = useState<Mapping>(() => {
    const initial = saved ?? { ...sheet.mapping, includeOutgoing: true };
    return selected ? { ...initial, defaultCurrency: selected.currencyCode } : initial;
  });
  const [preview, setPreview] = useState<Preview | null>(null);
  const [references, setReferences] = useState<Record<string, string>>({});
  const [needsReview, setNeedsReview] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const [error, setError] = useState("");
  const lock = useRef(false);
  const submitImport = preview && !needsReview;
  const warnings = submitImport ? preview.warnings : [];
  const selectedFields: Field[] = ["date", "reference", "description", ...(mapping.mode === "split" ? ["credit", "debit"] as const : ["amount", "direction"] as const), "currency"];
  const canPreview = Boolean(mapping.columns.date && (mapping.mode === "split"
    ? mapping.columns.credit || (mapping.includeOutgoing && mapping.columns.debit) : mapping.columns.amount)
    && (mapping.columns.currency || /^[A-Z]{3}$/.test(mapping.defaultCurrency)));
  const canSubmit = canPreview && (!submitImport || (preview.ready + preview.duplicates > 0 && (!warnings.length || accepted)));

  function edit(next: Mapping) {
    setPreview(null);
    setAccepted(false);
    setNeedsReview(false);
    setReferences({});
    setError("");
    setMapping(next);
  }
  async function submit() {
    if (!canSubmit || retry || lock.current || business !== authService.getBusinessId()) return;
    lock.current = true;
    setStage("busy");
    setError("");
    const body = { account, accountId: selected?.id, csv: sheet.csv, mapping,
      references: Object.fromEntries(Object.entries(references).filter(([,ref]) => ref.trim())) };
    try {
      if (!submitImport) {
        const result = await post<Preview>("preview", body);
        if (!result?.reviewVersion || !Array.isArray(result.warnings)) throw new Error();
        setPreview(result);
        setAccepted(false);
        setNeedsReview(false);
      } else {
        await upload({ ...body, requestId: generateId(), reviewVersion: preview.reviewVersion,
          ...(warnings.length > 0 && { acceptWarnings: true }) }, preview.ready + preview.duplicates);
      }
    } catch (e) {
      if (e instanceof StorageUnavailable) {
        setError(id ? "Impor belum dapat dilanjutkan. Periksa tab lain dan penyimpanan peramban."
          : "Check other tabs and browser storage before continuing.");
      } else if (!submitImport || e instanceof ImportRejected) {
        setError(e instanceof ImportRejected && e.message ? e.message : t("previewError"));
        setAccepted(false);
        if (submitImport) setPreview(null);
      }
    } finally {
      lock.current = false;
      setStage("idle");
    }
  }

  return <form className="space-y-4" onSubmit={e => { e.preventDefault(); void submit(); }}>
    <fieldset disabled={busy || retry} className="space-y-3">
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
        {!mapping.columns.currency && <label className="space-y-1 text-sm">{t("defaultCurrency")}<Input maxLength={3} required readOnly={!!selected}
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
      <p className="break-all text-sm font-medium">{account}{selected && " · " + selected.currencyCode}</p>
      <p className="text-sm">{t("counts", { ready: preview.ready, duplicates: preview.duplicates, excluded: preview.excluded })}</p>
      <ul className="max-h-80 divide-y overflow-auto rounded-lg border text-sm">{preview.rows.map(row => <li key={row.line}
        className="grid gap-1 px-3 py-2 sm:grid-cols-[1fr_1fr_auto]">
        <span className="min-w-0 break-words"><time dateTime={row.date}>{row.date}</time>{row.reference && " · " + row.reference}
          {row.description && <span className="block text-muted-foreground">{row.description}</span>}</span>
        <strong className="break-words tabular-nums">{row.status !== "zero" &&
          bank(row.direction === "outgoing" || row.status === "outgoing" ? "outgoing" : "incoming") + " · "}
          {money(row.amount, row, locale)}</strong><span>{t("statuses." + row.status)}</span>
        {row.referenceEditable && <label className="space-y-1 sm:col-span-3">{t("manualReference", { line: row.line })}
          <Input maxLength={128} autoComplete="off" disabled={busy || retry} value={references[row.line] ?? ""} onChange={e => {
            setReferences({ ...references, [row.line]: e.target.value }); setNeedsReview(true); setAccepted(false); setError("");
          }} /></label>}
      </li>)}</ul>
      {warnings.length > 0 && <div className="space-y-2 rounded-lg border border-amber-400 bg-amber-50 p-3 text-sm text-amber-950 dark:bg-amber-950 dark:text-amber-50">
        <p className="font-medium">{id ? "Potensi duplikat di rekening lain" : "Possible duplicates in other accounts"}</p>
        <ul className="max-h-36 space-y-1 overflow-auto break-all">{warnings.map((warning, index) =>
          <li key={index}>{warning.reference} · {warning.account}</li>)}</ul>
        <label className="flex min-h-11 cursor-pointer items-center gap-2">
          <input type="checkbox" className="size-5 shrink-0 accent-primary" disabled={busy || retry} checked={accepted}
            onChange={e => setAccepted(e.target.checked)} />
          {id ? "Saya sudah memeriksa kedua rekening. Mutasi ini memang berbeda."
            : "I checked both accounts. These are separate transactions."}
        </label>
      </div>}
    </section>}
    {preview && needsReview && <p role="status" className="text-sm">{t("reviewChanges")}</p>}
    {!retry && <Button type="submit" className="min-h-11" disabled={busy || !canSubmit}>
      {submitImport ? bank(busy ? "importing" : "import") : t("preview")}
    </Button>}
  </form>;
}

type ImportProps = { accounts: string[]; banks: Bank[] | null; onImport: () => void };

export default function ImportForm(props: ImportProps) {
  const { user, business, role } = useAuth();
  if (role !== "owner" || !business || !user) return null;
  const key = importKey(business.id + ":" + user.id);
  return <StatementUpload key={key} attemptKey={key} business={business.id} {...props} />;
}

function StatementUpload({ accounts, banks, business, onImport, attemptKey }: ImportProps & { business: string; attemptKey: string }) {
  const bank = useTranslations("bankReconciliation");
  const t = useTranslations("bankCsv");
  const id = useLocale() === "id";
  const [entered, setEntered] = useState("");
  const [accountId, setAccountId] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const [error, setError] = useState("");
  const [result, setResult] = useState<Imported | null>(null);
  const [stage, setStage] = useState<Stage>("idle");
  const pending = useImportAttempt(attemptKey);
  const [original, setOriginal] = useState<UploadBody>();
  const locked = stage !== "idle" || !banks || !!pending;
  const picker = useRef<HTMLInputElement>(null);
  const selected = banks?.find(item => item.id === accountId);
  const account = banks?.length === 0 ? entered : selected?.account ?? "";
  const normalized = account.trim().normalize("NFKC").replace(/\s+/g, " ").toLowerCase();
  const storageKey = "billku:bank-csv:" + JSON.stringify(selected ? [business, "bank", selected.id] : [business, normalized]);

  function finish(value?: Imported, body?: UploadBody) {
    if (value && body) {
      try { localStorage.setItem(storageKey, JSON.stringify(body.mapping)); } catch { /* Optional column preference. */ }
    }
    setOriginal(undefined);
    setResult(value ?? null);
    setFile(null);
    setSheet(null);
    setError("");
    if (picker.current) picker.current.value = "";
    onImport();
  }

  async function upload(body: UploadBody, count: number) {
    setOriginal(body);
    const { requestId, reviewVersion } = body;
    const saved = await runImport(attemptKey, { kind: "import", count, body: { requestId, reviewVersion } }, "new", body);
    if (saved.status === "saved") finish(saved.result, body);
  }

  useEffect(() => {
    if (!file || business !== authService.getBusinessId()) return;
    const controller = new AbortController();
    async function readFile(source: File) {
      try {
        if (source.size > 240000) throw new Error(bank("fileSize"));
        let csv: string;
        try { csv = new TextDecoder("utf-8", { fatal: true }).decode(await source.arrayBuffer()); }
        catch { throw new Error(bank("fileEncoding")); }
        if (csv.length > 60000) throw new Error(bank("fileSize"));
        if (controller.signal.aborted || business !== authService.getBusinessId()) return;
        const data = await post<Omit<Sheet, "csv">>("columns", { csv }, controller.signal);
        if (!controller.signal.aborted) setSheet({ ...data, csv });
      } catch (e) {
        if (!controller.signal.aborted) setError(e instanceof Error && e.message ? e.message : t("readError"));
      }
    }
    void readFile(file);
    return () => controller.abort();
  }, [file, bank, t, business]);

  return <Card><CardHeader><CardTitle>{bank("importTitle")}</CardTitle></CardHeader><CardContent className="space-y-5">
    {pending && stage === "idle" && <ImportRecovery key={pending.raw} pending={pending} file={original}
      onDone={(_, result) => finish(result, pending.item?.body.requestId === original?.requestId ? original : undefined)} />}
    <div className="grid gap-3 sm:grid-cols-2">
      <div className="min-w-0 space-y-1.5">
        <Label htmlFor="bank-account">{bank("account")}</Label>
        {banks?.length === 0 ? <>
          <Input id="bank-account" required disabled={locked} maxLength={80} list="bank-account-options" autoComplete="off" value={entered}
            onChange={e => { setEntered(e.target.value); setResult(null); }} placeholder={bank("accountExample")} />
          <datalist id="bank-account-options">{accounts.map(name => <option key={name} value={name} />)}</datalist>
          <p className="text-xs text-muted-foreground">{bank("accountHint")}</p>
        </> : <>
          <select id="bank-account" className={selectStyle} required disabled={locked} value={selected?.id ?? ""}
            onChange={e => { setAccountId(e.target.value); setResult(null); }}>
            <option value="">{!banks ? bank("loading") : id ? "Pilih rekening Buku kas" : "Choose a cash book account"}</option>
            {banks?.map(item => <option key={item.id} value={item.id}>{item.account} · {item.currencyCode}</option>)}
          </select>
          {selected && <p className="text-xs text-muted-foreground">{id ? "Berlaku sejak " : "Active from "}{selected.date} WIB</p>}
        </>}
      </div>
      <div className="min-w-0 space-y-1.5">
        <Label htmlFor="statement-csv">{bank("file")}</Label>
        <Input id="statement-csv" ref={picker} disabled={locked} type="file" accept=".csv,text/csv" onChange={e => {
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
    {file && sheet && account.trim() && <MappingForm key={JSON.stringify([account, selected])} sheet={sheet} selected={selected}
      business={business} account={account.trim()} storageKey={storageKey} stage={stage} setStage={setStage}
      retry={!!pending} upload={upload} />}
    {result && <p role="status" className="text-sm">{bank("importResult", result)} {result.excluded > 0 && t("excluded", { count: result.excluded })}</p>}
  </CardContent></Card>;
}
