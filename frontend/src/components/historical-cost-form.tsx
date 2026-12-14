"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { DialogFooter } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { authService } from "@/lib/auth";
import { generateId } from "@/lib/id";
import { formatMoney, toMinorUnits, type MinorAmount } from "@/lib/money";

interface Margin {
  netSales: MinorAmount;
  totalCost: MinorAmount;
  grossProfit: MinorAmount;
  marginPercent: number | null;
  missingCostCount: number;
}

interface Preview {
  before: Margin;
  after: Margin;
}

export interface CostDetail {
  invoiceNumber: string;
  customerName: string;
  version: string;
  currencyCode: string;
  currencyMinorUnit: number;
  returnCount: number;
  items: {
    invoiceItemId: string; description: string; qty: number; unit: string | null; unitPrice: MinorAmount;
    missing: boolean; correctable?: boolean; unitCost: MinorAmount | null; lineCost: MinorAmount | null;
  }[];
  history: {
    createdAt: string; actorName: string; reason: string; correction?: boolean;
    items: {
      invoiceItemId: string; description: string; unitCost: MinorAmount; lineCost: MinorAmount;
      previous?: { currencyCode: string; unitCost: string | null; lineCost: string | null } | null;
    }[];
  }[];
}

export interface CostSubmission {
  expectedVersion: string;
  correction?: boolean;
  items: { invoiceItemId: string; unitCost: number }[];
  requestId: string;
  reason: string;
}

export function HistoricalCostForm({ detail, path, online, saving, fromList, save, changed, back }: {
  detail: CostDetail; path: string; online: boolean; saving: boolean; fromList: boolean;
  save: (body: CostSubmission) => void; changed: () => void; back: () => void;
}) {
  const t = useTranslations("historicalCosts"), common = useTranslations("common");
  const locale = useLocale();
  const quantities = new Intl.NumberFormat(locale, { maximumFractionDigits: 6 });
  const dates = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Jakarta" });
  const [values, setValues] = useState<Record<string, string>>({});
  const [mode, setMode] = useState<"fill" | "correct">("fill");
  const [reasons, setReasons] = useState({ fill: "", correct: "" });
  const correction = mode === "correct";
  const reason = reasons[mode];
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState<Preview>();
  const [zeroConfirmed, setZeroConfirmed] = useState(false);
  const digits = detail.currencyMinorUnit;
  const money = (value: MinorAmount) => formatMoney(value, detail.currencyCode, digits);
  const hasMissing = detail.items.some(line => line.missing);
  const canCorrect = detail.items.some(line => line.correctable);
  const lines = detail.items.filter(line => correction ? line.correctable : line.missing).map(line => {
    const raw = values[line.invoiceItemId]?.trim();
    const unitCost = raw ? toMinorUnits(raw.replace(",", "."), digits) : null;
    const unchanged = correction && unitCost !== null && String(unitCost) === String(line.unitCost);
    return { ...line, previous: line.unitCost, unitCost, unchanged,
      invalid: unchanged || (unitCost !== null && !Number.isSafeInteger(unitCost)) };
  });
  // Blank fields remain unknown. Only a number supplied explicitly can set zero cost.
  const items = lines.flatMap(({ invoiceItemId, unitCost }) => unitCost === null ? [] : [{ invoiceItemId, unitCost }]);
  const includesZero = items.some(item => item.unitCost === 0);
  const busy = checking || saving;
  const valid = !!reason.trim() && items.length > 0 && items.length <= 250 && !lines.some(line => line.invalid);
  const request = { expectedVersion: detail.version, items, ...(correction && { correction: true }) };
  const unitLabel = t(correction ? "newUnitCost" : "unitCost", { code: detail.currencyCode });
  const reasonLabel = t(correction ? "correctionReason" : "reason");

  async function check() {
    if (!valid || !navigator.onLine || busy) return;
    setChecking(true);
    setError("");
    try {
      const response = await authService.fetchWithAuth(path + "/preview", { method: "POST", body: JSON.stringify(request) });
      if (response.status === 409) return changed();
      const result = await response.json();
      if (!response.ok || !result?.data?.before || !result.data.after) throw new Error();
      setPreview(result.data);
      setZeroConfirmed(false);
    } catch { setError(t("previewFailed")); }
    finally { setChecking(false); }
  }

  return <>
    <div key={preview ? "preview" : "edit"} className="min-h-0 space-y-4 overflow-y-auto p-5 text-sm">
      <div className="break-words">
        <p className="font-semibold">{detail.invoiceNumber} · {detail.customerName}</p>
        {!!detail.returnCount && <p className="mt-1 text-muted-foreground">{t("returns")}</p>}
      </div>
      {preview ? <>
        <MarginReview preview={preview} money={money} />
        <p className="text-sm text-muted-foreground">{t("impact")}</p>
        <ul className="space-y-2">
          {lines.map(line => line.unitCost !== null && <li key={line.invoiceItemId} className="flex flex-wrap justify-between gap-x-3">
            <span className="min-w-0 break-words">{line.description}</span>
            <strong className="break-all tabular-nums">{correction && line.previous !== null
              ? t("unitChange", { before: money(line.previous), after: money(line.unitCost) })
              : quantities.format(line.qty) + " × " + money(line.unitCost)}</strong>
          </li>)}
        </ul>
        <p className="break-words">{reasonLabel} · {reason.trim()}</p>
        {includesZero && <label className="flex min-h-11 cursor-pointer items-start gap-2 rounded-lg border p-3 font-medium">
          <input type="checkbox" className="size-5 shrink-0 accent-primary" checked={zeroConfirmed} disabled={busy}
            onChange={event => setZeroConfirmed(event.target.checked)} />
          {t("confirmZero")}
        </label>}
      </> : <>
        {!detail.items.length && <p>{t("noLines")}</p>}
        {canCorrect && <div className="grid grid-cols-2 gap-1 rounded-lg bg-muted p-1">
          {(["fill", "correct"] as const).map(option => <Button key={option} type="button"
            aria-pressed={mode === option} disabled={busy} variant={mode === option ? "outline" : "ghost"}
            className="h-auto min-h-11 whitespace-normal px-2" onClick={() => { setMode(option); setError(""); }}>
            {t(option === "correct" ? "correct" : hasMissing ? "complete" : "history")}
          </Button>)}
        </div>}
        {lines.length > 0 && <>
          <p>{t(correction ? "correctionHint" : "instructions")}</p>
          {lines.map(line => <div key={line.invoiceItemId} className="space-y-1 rounded-lg border p-3">
            <p className="break-words font-medium">{line.description}</p>
            <p className="break-words text-muted-foreground">
              {quantities.format(line.qty)} {line.unit} · {t("salePrice", { amount: money(line.unitPrice) })}
            </p>
            {correction && line.previous !== null && <p className="break-words tabular-nums">
              {t("currentUnitCost", { price: money(line.previous) })}
            </p>}
            <label className="grid gap-1 pt-1">{unitLabel}
              <Input className="h-11" inputMode={digits ? "decimal" : "numeric"} aria-invalid={line.invalid}
                aria-label={unitLabel + " · " + line.description}
                disabled={busy} value={values[line.invoiceItemId] ?? ""}
                onChange={event => setValues({ ...values, [line.invoiceItemId]: event.target.value })} />
            </label>
            {line.invalid && <p role="alert" className="text-destructive">{line.unchanged ? t("unchanged") : t("invalid", { digits })}</p>}
          </div>)}
          {items.length > 250 && <p role="alert" className="text-destructive">{t("limit")}</p>}
          <label className="grid gap-1">{reasonLabel}
            <Textarea maxLength={300} required value={reason} placeholder={t(correction ? "correctionExample" : "reasonExample")} disabled={busy}
              onChange={event => setReasons({ ...reasons, [mode]: event.target.value })} />
          </label>
        </>}
        {detail.history.length > 0 && <section aria-label={t("history")} className="space-y-3">
          <h3 className="font-semibold">{t("history")}</h3>
          {detail.history.map((event, index) => <article key={index} className="space-y-2 border-l-2 pl-3 break-words">
            {event.correction && <strong>{t("correction")}</strong>}
            <p className="text-xs text-muted-foreground">{dates.format(new Date(event.createdAt))} WIB · {event.actorName}</p>
            <p>{event.reason}</p>
            {event.items.map(item => <div key={item.invoiceItemId}>
              <p className="font-medium">{item.description}</p>
              {event.correction && item.previous?.unitCost != null && item.previous.currencyCode === detail.currencyCode
                ? <p className="text-muted-foreground tabular-nums">
                  {t("unitChange", { before: money(item.previous.unitCost), after: money(item.unitCost) })}
                  {item.previous.lineCost != null && <span className="block">
                    {t("totalChange", { before: money(item.previous.lineCost), after: money(item.lineCost) })}
                  </span>}
                </p>
                : <p className="text-muted-foreground">{t("recordedCost", { price: money(item.unitCost), total: money(item.lineCost) })}</p>}
            </div>)}
          </article>)}
        </section>}
      </>}
      {error && <p role="alert" className="text-destructive">{error}</p>}
    </div>
    <DialogFooter className="grid grid-cols-[auto_1fr] border-t p-4 sm:flex">
      <Button variant="outline" className="h-11" disabled={busy} onClick={() => preview ? setPreview(undefined) : back()}>
        {common(preview || fromList ? "back" : "close")}
      </Button>
      {lines.length > 0 && (preview ? <Button className="h-11" disabled={!online || busy || (includesZero && !zeroConfirmed)}
        onClick={() => save({ ...request, requestId: generateId(), reason: reason.trim() })}>
        {saving ? common("loading") : t(correction ? "saveCorrection" : "save")}
      </Button> : <Button className="h-11" disabled={!online || busy || !valid} onClick={check}>
        {checking ? common("loading") : t("preview")}
      </Button>)}
    </DialogFooter>
  </>;
}

function MarginReview({ preview, money }: { preview: Preview; money: (value: MinorAmount) => string }) {
  const t = useTranslations("historicalCosts");
  const percent = new Intl.NumberFormat(useLocale(), { maximumFractionDigits: 2 });
  const provisional = preview.after.missingCostCount;
  return <section aria-label={t("preview")} className="space-y-2">
    <h3 className="font-semibold">{t("invoiceMargin")}</h3>
    <div className="grid grid-cols-2 gap-2">
      {(["before", "after"] as const).map(key => {
        const margin = preview[key];
        return <div key={key} className={"min-w-0 rounded-lg border p-3 " + (key === "after" ? "border-primary/50 bg-primary/5" : "")}>
          <h4 className="font-semibold">{t(key)}</h4>
          {margin.missingCostCount > 0 && <p className="text-xs">{t("provisional")}</p>}
          <dl className="mt-3 space-y-2 text-sm">
            {(["netSales", "totalCost", "grossProfit", "marginPercent"] as const).map(field => <div key={field}>
              <dt className="text-muted-foreground">{t(field)}</dt>
              <dd className="break-all font-semibold tabular-nums">{field === "marginPercent"
                ? margin[field] == null ? "—" : percent.format(margin[field]) + "%" : money(margin[field])}</dd>
            </div>)}
          </dl>
        </div>;
      })}
    </div>
    {provisional > 0 && <p role="status" className="text-amber-800 dark:text-amber-200">{t("stillMissing", { count: provisional })}</p>}
  </section>;
}
