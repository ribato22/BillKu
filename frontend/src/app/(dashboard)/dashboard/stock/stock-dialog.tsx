import { useEffect, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { ClipboardCheck } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import type { InvoiceCurrency } from "@/components/use-business-currency";
import { authService } from "@/lib/auth";
import { generateId } from "@/lib/id";
import { formatMinor, minorUnits, type MinorAmount } from "@/lib/money";

type Target = { id: string; name: string; currentStock: number; unit: string };
type Change = {
  target: Target;
  body: { requestId: string; expectedStock: number } & (
    { actualStock: number; reason: string } | { adjustment: number; reason?: string }
  );
};
type Mode = "count" | "in" | "out";
export type StockPanel = { target: Target; mode: Mode | "card" | "retry" };
type Valuation = { unitCost: MinorAmount | null; stockValue: MinorAmount | null };
type StockCard = {
  product: Target & Valuation & { unitCostCurrencyCode: string | null };
  entries: (Valuation & {
    id: number; createdAt: string; actorName: string | null; reference: string | null; reason: string | null;
    kind: "opening" | "purchase" | "purchase_correction" | "purchase_return" | "purchase_replacement" | "purchase_replacement_correction"
      | "delivery" | "delivery_correction" | "return" | "return_correction" | "adjustment" | "count" | "sale" | "edit" | "cost";
    previousStock: number; currentStock: number; delta: number; currencyCode: string | null;
  })[];
  page: number; totalPages: number;
};

export function readPendingChange(storageKey: string): Change | null {
  try {
    const saved = JSON.parse(sessionStorage.getItem(storageKey) || "null");
    if (!saved?.target?.id || !saved.body?.requestId || !Number.isInteger(saved.body.expectedStock)) return null;
    if (!Number.isInteger(saved.body.actualStock) && !Number.isInteger(saved.body.adjustment)) return null;
    return saved;
  } catch { return null; }
}

function signed(value: number) {
  return value > 0 ? "+" + value : String(value);
}

function History({ target, currency, startCount }: {
  target: Target; currency: InvoiceCurrency; startCount: (product: Target) => void;
}) {
  const t = useTranslations("stock"), common = useTranslations("common");
  const locale = useLocale();
  const [card, setCard] = useState<StockCard | null>(null);
  const [page, setPage] = useState(1);
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      const response = await authService.fetchWithAuth(
        `/products/${encodeURIComponent(target.id)}/stock-card?page=${page}&limit=30`,
        { signal: controller.signal, cache: "no-store" },
      );
      if (!response.ok) throw Error();
      const { data } = await response.json();
      if (data?.product?.id !== target.id || !Array.isArray(data.entries)) throw Error();
      if (!controller.signal.aborted) setCard(data);
    }
    load().catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [target.id, page, revision]);

  if (failed) return <div role="alert" className="space-y-2 p-5">
    <p>{t("loadError")}</p>
    <Button variant="outline" onClick={() => { setFailed(false); setRevision(n => n + 1); }}>{common("tryAgain")}</Button>
  </div>;
  if (!card || card.page !== page) return <p className="p-5" role="status">{common("loading")}</p>;

  const times = new Intl.DateTimeFormat(locale, { timeZone: "Asia/Jakarta", dateStyle: "medium", timeStyle: "short" });
  function money(amount: MinorAmount | null, code: string | null) {
    if (amount == null || !code) return "—";
    const digits = code === currency.code ? currency.minorUnit : minorUnits(code);
    return formatMinor(amount, digits, new Intl.NumberFormat(locale, {
      style: "currency", currency: code, minimumFractionDigits: digits, maximumFractionDigits: digits,
    }));
  }
  const { product } = card;
  return <>
    <div className="min-h-0 overflow-y-auto px-5 py-4 text-sm">
      <dl className="bk-amount grid grid-cols-2 gap-3 rounded-sm border p-3 wrap-anywhere">
        <div className="bk-weave col-span-2 -mx-3 -mt-3 bg-accent px-3 py-3 text-accent-foreground">
          <dt>{t("currentStock")}</dt>
          <dd className="text-2xl font-semibold">{product.currentStock} {product.unit}</dd>
        </div>
        <div><dt className="text-muted-foreground">{t("averageCost")}</dt>
          <dd className="break-words font-semibold">{money(product.unitCost, product.unitCostCurrencyCode)}</dd></div>
        <div className="text-right"><dt className="text-muted-foreground">{t("stockCost")}</dt>
          <dd className="break-words font-semibold">{money(product.stockValue, product.unitCostCurrencyCode)}</dd></div>
      </dl>
      <h3 className="mt-5 font-semibold">{t("history")}</h3>
      {!card.entries.length && <p className="py-3 text-muted-foreground">{t("emptyHistory")}</p>}
      <ol className="mt-2 divide-y border-t tabular-nums">
        {card.entries.map(entry => <li key={entry.id} className="space-y-1 break-words py-3">
          <div className="flex flex-wrap justify-between gap-1 font-medium">
            <span>{t("movement." + entry.kind)}</span>
            <span className={`ml-auto wrap-anywhere text-right font-semibold ${entry.delta > 0 ? "text-primary" : entry.delta < 0 ? "text-amber-800 dark:text-amber-300" : ""}`}>
              {signed(entry.delta)} {product.unit}
            </span>
          </div>
          <p className="text-right">{entry.previousStock} → {entry.currentStock} {product.unit}</p>
          {(entry.reference || entry.reason) && <p>{[entry.reference, entry.reason].filter(Boolean).join(" · ")}</p>}
          <p className="text-xs text-muted-foreground">{t("averageCost")} {money(entry.unitCost, entry.currencyCode)} · {t("stockCost")} {money(entry.stockValue, entry.currencyCode)}</p>
          <p className="text-xs text-muted-foreground">{times.format(new Date(entry.createdAt))} WIB{entry.actorName && " · " + entry.actorName}</p>
        </li>)}
      </ol>
      {card.totalPages > 1 && <div className="flex flex-wrap items-center justify-between gap-1 pt-3">
        <Button variant="outline" disabled={page === 1} onClick={() => setPage(page - 1)}>{common("previous")}</Button>
        <span>{page} / {card.totalPages}</span>
        <Button variant="outline" disabled={page >= card.totalPages} onClick={() => setPage(page + 1)}>{common("next")}</Button>
      </div>}
    </div>
    <DialogFooter className="border-t p-4">
      <Button className="min-h-11 w-full" onClick={() => startCount(product)}><ClipboardCheck />{t("count")}</Button>
    </DialogFooter>
  </>;
}

function ChangeForm({ mode, target, saving, submit, back }: {
  mode: Mode; target: Target; saving: boolean; submit: (change: Change) => void; back: () => void;
}) {
  const t = useTranslations("stock"), common = useTranslations("common");
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const { id, name, currentStock, unit } = target;
  const count = mode === "count";
  const quantity = Number(amount);
  const delta = count ? quantity - currentStock : mode === "out" ? -quantity : quantity;
  const next = currentStock + delta;
  const valid = /^\d+$/.test(amount) && quantity >= (count ? 0 : 1) && next >= 0 && next <= 2147483647;
  function save() {
    if (!valid || (count && !reason.trim())) return;
    const base = { expectedStock: currentStock, requestId: generateId() };
    // Persist only the stock preview, not the catalog's cost fields.
    submit({ target: { id, name, currentStock, unit }, body: count
      ? { ...base, actualStock: quantity, reason: reason.trim() }
      : { ...base, adjustment: delta, reason: reason.trim() || undefined } });
  }
  return <>
    <div className="min-h-0 space-y-4 overflow-y-auto px-5 py-4 text-sm">
      <p>{t("currentStock")} <strong>{currentStock} {unit}</strong></p>
      <label className="block space-y-1.5"><span>{count ? t("actualStock") : t("qtyLabel")} ({unit})</span>
        <Input className="h-11" type="number" inputMode="numeric" min={count ? 0 : 1} step={1} value={amount}
          disabled={saving} required autoFocus onChange={e => setAmount(e.target.value)} placeholder={t("enterQty", { unit })} />
      </label>
      <label className="block space-y-1.5"><span>{count ? t("countReason") : t("notesLabel")}</span>
        <Input className="h-11" value={reason} disabled={saving} required={count} maxLength={500}
          onChange={e => setReason(e.target.value)} placeholder={t(count ? "countHint" : mode === "in" ? "reasonPlaceholderIn" : "reasonPlaceholderOut")} />
      </label>
      {amount && !valid && <p className="text-destructive" role="alert">{next < 0
        ? t("insufficientStock", { available: `${currentStock} ${unit}` }) : t("invalidQuantity")}</p>}
      {valid && <div role="status" className="bk-amount space-y-2 rounded-sm bg-muted p-3 wrap-anywhere">
        <p className="flex flex-wrap justify-between gap-x-2">{t("change")} <strong className="ml-auto text-right">{signed(delta)} {unit}</strong></p>
        <p className="bk-total flex flex-wrap justify-between gap-x-2 pt-2">{t("newStock")} <strong className="ml-auto text-right">{next} {unit}</strong></p>
      </div>}
    </div>
    <DialogFooter className="border-t p-4">
      <Button className="min-h-11" variant="outline" disabled={saving} onClick={back}>{common(count ? "back" : "cancel")}</Button>
      <Button className="min-h-11" disabled={!valid || (count && !reason.trim()) || saving} onClick={save}>
        {t(saving ? "adjusting" : count ? "saveCount" : mode === "in" ? "addStock" : "reduceStock")}
      </Button>
    </DialogFooter>
  </>;
}

export function StockDialog({ panel, setPanel, pending, setPending, storageKey, refresh, currency }: {
  panel: StockPanel; setPanel: (panel: StockPanel | null) => void;
  pending: Change | null; setPending: (pending: Change | null) => void;
  storageKey: string; refresh: () => void; currency: InvoiceCurrency;
}) {
  const t = useTranslations("stock"), common = useTranslations("common");
  const [saving, setSaving] = useState(false);
  const sending = useRef(false);
  const [error, setError] = useState("");
  const { target, mode } = panel;

  function clearAttempt() {
    try { sessionStorage.removeItem(storageKey); } catch { /* Storage unavailable. */ }
    setPending(null);
  }

  async function submit(change: Change) {
    if (sending.current) return;
    sending.current = true;
    setSaving(true);
    setError("");
    const count = "actualStock" in change.body;
    try { sessionStorage.setItem(storageKey, JSON.stringify(change)); } catch { /* Preserve in memory. */ }
    try {
      const response = await authService.fetchWithAuth(
        `/products/${encodeURIComponent(change.target.id)}/${count ? "stock-count" : "adjust-stock"}`,
        { method: "POST", body: JSON.stringify(change.body) },
      );
      if ([400, 403, 404, 409, 422].includes(response.status)) {
        clearAttempt();
        setError(t(response.status === 409 ? "stale" : "adjustError"));
        setPanel({ target, mode: "card" });
        refresh();
        return;
      }
      if (!response.ok || (await response.json()).data?.id !== change.target.id) throw Error();
      clearAttempt();
      toast.success(t(count ? "countSaved" : "adjustSuccess"));
      setPanel(count ? { target, mode: "card" } : null);
      refresh();
    } catch {
      setPending(change);
      setPanel({ target, mode: "retry" });
    } finally {
      sending.current = false;
      setSaving(false);
    }
  }

  return <Dialog open onOpenChange={open => { if (!open && !sending.current) setPanel(null); }}>
    <DialogContent className="flex max-h-[92dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-lg" showCloseButton={!saving}>
      <DialogHeader className="border-b px-5 py-4 pr-10 text-left">
        <DialogTitle>{t(mode === "in" ? "stockIn" : mode === "out" ? "stockOut" : mode)}</DialogTitle>
        <DialogDescription className="break-words">{target.name}</DialogDescription>
      </DialogHeader>
      {error && <p role="alert" className="px-5 pt-3 text-sm text-destructive">{error}</p>}
      {mode === "card" ? <History target={target} currency={currency} startCount={product => {
        setError("");
        setPanel({ target: product, mode: "count" });
      }} /> : mode === "retry" ? pending && <>
        <div className="space-y-2 overflow-y-auto p-5 text-sm">
          <p role="alert">{t("uncertain")}</p>
          <p className="font-medium">{pending.body.expectedStock} → {"actualStock" in pending.body
            ? pending.body.actualStock : pending.body.expectedStock + pending.body.adjustment} {target.unit}</p>
          {pending.body.reason && <p className="break-words">{pending.body.reason}</p>}
        </div>
        <DialogFooter className="border-t p-4">
          <Button variant="outline" disabled={saving} onClick={() => setPanel(null)}>{common("close")}</Button>
          <Button className="min-h-11" disabled={saving} onClick={() => submit(pending)}>{saving ? common("loading") : t("retry")}</Button>
        </DialogFooter>
      </> : <ChangeForm mode={mode} target={target} saving={saving} submit={submit}
        back={() => setPanel(mode === "count" ? { target, mode: "card" } : null)} />}
    </DialogContent>
  </Dialog>;
}
