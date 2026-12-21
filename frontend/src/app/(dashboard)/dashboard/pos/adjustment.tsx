"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useLocale } from "next-intl";
import { z } from "zod";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { authService } from "@/lib/auth";
import { generateId } from "@/lib/id";
import type { MinorAmount } from "@/lib/money";
import { clearSubmission, readSubmission, retainSubmission } from "@/lib/submission-recovery";
import { methodLabel, money, shiftTime, type Sale, type Translate } from "./types";
import { AdjustmentForm, type Draft } from "./adjustment-form";

type Mode = Draft["mode"];
type Review = {
  reviewVersion: string; beforeTotal: MinorAmount; afterTotal: MinorAmount;
  paymentMethod: string; taxAmount: MinorAmount; discount: MinorAmount;
  beforePaymentMethod: string; refund: MinorAmount;
  beforeCashAccountId: string | null; cashAccountId: string | null;
  beforeAccountName: string | null; accountName: string | null;
  beforeCashReceived: MinorAmount | null; cashReceived: MinorAmount | null;
  beforeChangeAmount: MinorAmount | null; changeAmount: MinorAmount | null;
  items: ({ id: string; productName: string; qty: number } & (
    { amount: MinorAmount; restock: boolean } | { beforeUnitPrice: MinorAmount; unitPrice: MinorAmount }
  ))[];
};
type Change = Review & { requestId: string; mode: Mode; reason: string; createdAt: string };
export type ReceiptDetail = {
  sale: Sale; history: Change[]; matched: boolean; closed: boolean; saleVersion: string;
  returned: { id: string; qty: number }[]; missingCosts: string[];
};
const id = z.string().regex(/^[a-z0-9_-]+$/i);
const retained = z.object({
  saleId: id, receiptNumber: z.string().min(1).max(100),
  body: z.looseObject({ mode: z.enum(["correct", "void", "return"]), requestId: z.uuidv4(), reviewVersion: z.string(), reason: z.string() }),
});
type Attempt = z.infer<typeof retained>;
const changed = "billku:pos-change";
function subscribe(update: () => void) {
  window.addEventListener("storage", update);
  window.addEventListener(changed, update);
  return () => {
    window.removeEventListener("storage", update);
    window.removeEventListener(changed, update);
  };
}

export function useAdjustmentRecovery(scope: string) {
  const key = "pos-change:" + scope;
  const raw = useSyncExternalStore(subscribe, () => readSubmission(key), () => null);
  try {
    return { key, pending: raw === null ? null : retained.parse(JSON.parse(raw)), corrupt: false };
  } catch { return { key, pending: null, corrupt: true }; }
}

function label(mode: Mode, t: Translate) {
  if (mode === "return") return t("Retur barang", "Return items");
  return mode === "void" ? t("Pembatalan", "Cancellation") : t("Koreksi", "Correction");
}

function ChangedItems({ sale, review, t }: { sale: Sale; review: Review; t: Translate }) {
  if (!review.items.length) return null;
  return <div className="space-y-2 text-sm">
    {review.items.map(line => <div key={line.id} className="flex flex-wrap justify-between gap-1">
      <span>{line.qty} × {line.productName}
        {"restock" in line && " · " + (line.restock ? t("Layak jual", "Saleable") : t("Rusak", "Damaged"))}
      </span>
      <span className="bk-amount">{"unitPrice" in line
        ? money(sale, line.beforeUnitPrice) + " → " + money(sale, line.unitPrice)
        : money(sale, line.amount)}</span>
    </div>)}
  </div>;
}

// Only the owner sees account names. Keep these details out of receipt sharing and printing.
function PaymentChanges({ sale, review, t }: { sale: Sale; review: Review; t: Translate }) {
  const amount = (value: MinorAmount | null) => value == null ? "—" : money(sale, value);
  const unassigned = t("Belum ditentukan", "Unassigned");
  const rows: string[][] = [];
  if (review.beforeCashAccountId !== review.cashAccountId) {
    rows.push([t("Rekening penerima", "Deposit to"), review.beforeAccountName ?? unassigned, review.accountName ?? unassigned]);
  }
  if (String(review.beforeCashReceived) !== String(review.cashReceived)) {
    rows.push([t("Uang diterima", "Cash received"), amount(review.beforeCashReceived), amount(review.cashReceived)]);
  }
  if (String(review.beforeChangeAmount) !== String(review.changeAmount)) {
    rows.push([t("Kembalian", "Change"), amount(review.beforeChangeAmount), amount(review.changeAmount)]);
  }
  if (!rows.length) return null;
  return <dl className="space-y-2 rounded-md bg-secondary p-3">
    {rows.map(([name, before, after]) => <div key={name}>
      <dt className="text-xs text-muted-foreground">{name}</dt>
      <dd className="font-medium tabular-nums">{before} → {after}</dd>
    </div>)}
  </dl>;
}

async function loadDetail(path: string, signal: AbortSignal): Promise<ReceiptDetail> {
  const res = await authService.fetchWithAuth(path, { cache: "no-store", signal });
  if (!res.ok) throw Error("Unavailable");
  const detail = (await res.json()).data;
  if (!detail?.sale?.id || !Array.isArray(detail.history)) throw Error("Unavailable");
  return detail;
}

function rejection(message: unknown, t: Translate) {
  return t(typeof message === "string" ? message : "Perubahan ditolak. Periksa kembali struk dan sif.",
    "Change rejected. Review the latest receipt, shift, account, and amounts.");
}

export function AdjustmentDialog({ saleId, recovery, close, refresh }: {
  saleId: string; recovery: ReturnType<typeof useAdjustmentRecovery>;
  close: (item?: Sale) => void; refresh: () => void;
}) {
  const locale = useLocale();
  const t: Translate = (id, en) => locale === "id" ? id : en;
  const path = "/pos/transactions/" + saleId + "/adjustments";
  const [detail, setDetail] = useState<ReceiptDetail | null>();
  const [mode, setMode] = useState<Mode>();
  const [preview, setPreview] = useState<{ draft: Draft; review: Review }>();
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [missing, setMissing] = useState("");
  const lock = useRef(false);
  const { key, pending } = recovery;
  const business = key.split(":")[1];
  const sale = detail?.sale;
  const content = useRef<HTMLDivElement>(null);
  const stage = preview ? "review" : mode ?? "details";
  useEffect(() => { content.current?.scrollTo(0, 0); }, [stage, error, pending?.body.requestId]);
  useEffect(() => {
    const controller = new AbortController();
    void loadDetail(path, controller.signal).then(result => {
      if (!controller.signal.aborted) setDetail(result);
    }).catch(() => { if (!controller.signal.aborted) setDetail(null); });
    return () => controller.abort();
  }, [path]);

  function edit(next?: Mode) {
    setMode(next);
    setPreview(undefined);
    setReason("");
    setError("");
    setMessage("");
  }

  async function review(input: Draft) {
    if (lock.current || pending || !detail) return;
    const draft = { ...input, saleVersion: detail.saleVersion };
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      const response = await authService.fetchWithAuth(path + "/preview", {
        method: "POST", body: JSON.stringify(draft), signal: AbortSignal.timeout(30000),
      });
      const result = await response.json();
      if (!response.ok || !result.data?.reviewVersion) setError(rejection(result.message, t));
      else setPreview({ draft, review: result.data });
    } catch { setError(t("Pratinjau gagal. Silakan coba lagi.", "Preview unavailable. Try again.")); }
    finally { lock.current = false; setBusy(false); }
  }

  async function submit(item: Attempt, action: "new" | "check" | "resume") {
    if (lock.current || item.saleId !== saleId || authService.getCacheScope() !== business) return;
    lock.current = true;
    setBusy(true);
    setMissing("");
    setError("");
    setMessage("");
    try {
      let declined = "";
      if (action !== "check") {
        if (!retainSubmission(key, item, action)) {
          setError(t("Periksa tab lain atau izin penyimpanan peramban.", "Check other tabs and browser storage permissions."));
          return;
        }
        const response = await authService.fetchWithAuth(path, {
          method: "POST", body: JSON.stringify(item.body), signal: AbortSignal.timeout(30000),
        });
        if ([400, 403, 404, 409, 422].includes(response.status)) {
          declined = rejection((await response.json().catch(() => null))?.message, t);
        } else if (!response.ok) throw Error("Unconfirmed");
      }
      const result = await loadDetail(path, AbortSignal.timeout(20000));
      setDetail(result);
      const saved = result.history.some(entry => entry.requestId === item.body.requestId);
      if (saved || declined) {
        clearSubmission(key, item);
        edit();
        if (saved) setMessage(t("Perubahan tersimpan.", "Change saved."));
        else setError(declined);
        refresh();
      } else if (action === "check") setMissing(item.body.requestId);
    } catch {
      setError(t("Belum ada konfirmasi. Periksa status sebelum mencoba lagi.", "No confirmation. Check status before retrying."));
    } finally {
      window.dispatchEvent(new Event(changed));
      lock.current = false;
      setBusy(false);
    }
  }

  function confirm() {
    if (!preview || !sale || !reason.trim()) return;
    const { draft, review } = preview;
    const item = retained.parse({ saleId, receiptNumber: sale.receiptNumber, body: {
      ...draft, requestId: generateId(), reviewVersion: review.reviewVersion, reason: reason.trim(),
    } });
    void submit(item, "new");
  }

  return <Dialog open onOpenChange={open => { if (!open && !busy) close(); }}>
    <DialogContent ref={content} showCloseButton={!busy}
      className="max-h-[92dvh] grid-cols-1 overflow-y-auto p-4 text-sm wrap-anywhere sm:p-6 print:hidden">
      <div className="space-y-1 pr-8">
        <DialogTitle>{mode ? label(mode, t) : t("Kelola struk", "Manage receipt")}</DialogTitle>
        <DialogDescription className="bk-code">{sale ? sale.receiptNumber + " · " + shiftTime(sale.createdAt, locale) : "…"}</DialogDescription>
      </div>
      {error && <p role="alert" className="text-destructive">{error}</p>}
      {message && <p role="status" className="font-medium text-primary">{message}</p>}
      {pending && busy ? <p role="status">{t("Memeriksa perubahan…", "Checking change…")}</p> :
        pending ? pending.saleId !== saleId ? <p>{t("Periksa perubahan struk lain terlebih dahulu.", "Check the other receipt change first.")}</p> :
        <>
          <p>{label(pending.body.mode, t)} · {pending.body.reason}</p>
          {missing === pending.body.requestId && <>
            <p>{t("Perubahan belum ditemukan. Kirim ulang permintaan yang sama.", "Change not found. Retry the same request.")}</p>
            <Button disabled={busy} onClick={() => submit(pending, "resume")}>{t("Simpan ulang", "Retry change")}</Button>
          </>}
          <Button disabled={busy} variant="outline" onClick={() => submit(pending, "check")}>{t("Periksa status", "Check status")}</Button>
        </> :
        !detail ? <p>{detail === null ? t("Tutup dan buka ulang untuk mencoba lagi.", "Close and reopen to retry.") : t("Memuat…", "Loading…")}</p> :
        !mode ? <Overview detail={detail} edit={edit} locale={locale} t={t} /> :
        <>
          <div hidden={!!preview}>
            <AdjustmentForm detail={detail} mode={mode} busy={busy} t={t} review={review} cancel={() => edit()} />
          </div>
          {preview && <ReviewChange sale={detail.sale} review={preview.review} mode={mode} t={t}
            reason={reason} setReason={setReason} confirm={confirm} back={() => setPreview(undefined)} busy={busy} />}
        </>}
      {!mode && sale && !pending && <Button variant="outline" onClick={() => close(sale)}>{t("Lihat struk", "View receipt")}</Button>}
    </DialogContent>
  </Dialog>;
}

function Overview({ detail, edit, locale, t }: {
  detail: ReceiptDetail; edit: (next: Mode) => void; locale: string; t: Translate;
}) {
  const { sale, matched, closed, history, returned, missingCosts } = detail;
  const canReturn = sale.items.some(line => (returned.find(item => item.id === line.id)?.qty ?? 0) < line.qty);
  return <>
    <div className="bk-paper flex flex-wrap items-center justify-between gap-2 p-3">
      <span>{methodLabel(sale.paymentMethod, t)}</span>
      <strong className="bk-amount text-lg">{money(sale, sale.total)}</strong>
    </div>
    {sale.voidedAt ? <p>{t("Struk sudah dibatalkan.", "Receipt voided.")}</p> :
      returned.length ? <p>{canReturn ? t("Sebagian barang sudah diretur.", "Some items returned.") :
        t("Semua barang sudah diretur.", "All items returned.")}</p> :
      closed ? <p>{t("Periode penjualan sudah ditutup.", "Sale period closed.")}</p> :
      matched ? <p>{t("Lepas pencocokan bank sebelum mengoreksi atau membatalkan struk.", "Unlink the bank deposit before correcting or voiding the receipt.")}</p> :
      <div className="flex flex-wrap gap-2">
        <Button className="grow" onClick={() => edit("correct")}>{t("Koreksi", "Correct")}</Button>
        <Button variant="outline" className="grow text-destructive" onClick={() => edit("void")}>
          {t("Batalkan transaksi", "Void sale")}
        </Button>
      </div>}
    {!sale.voidedAt && canReturn && (missingCosts.length
      ? <p>{t("Lengkapi HPP struk di Laba Rugi untuk memproses retur.", "Complete receipt costs in Profit and loss before returning items.")}</p>
      : <Button variant="outline" onClick={() => edit("return")}>{t("Retur barang", "Return items")}</Button>)}
    {!!history.length && <section>
      <h3 className="font-semibold">{t("Riwayat perubahan", "Change history")}</h3>
      <ol className="divide-y divide-dashed">{history.map(entry => <li className="space-y-1 py-3" key={entry.requestId}>
        <p className="font-medium">{label(entry.mode, t)} · {entry.mode === "correct" && entry.beforePaymentMethod !== entry.paymentMethod &&
          methodLabel(entry.beforePaymentMethod, t) + " → "}{methodLabel(entry.paymentMethod, t)}</p>
        <ChangedItems sale={sale} review={entry} t={t} />
        {entry.mode === "correct" && <PaymentChanges sale={sale} review={entry} t={t} />}
        {entry.mode === "return" && <p className="bk-amount">Refund · {money(sale, entry.refund)}</p>}
        <p className="bk-amount">{String(entry.beforeTotal) === String(entry.afterTotal)
          ? "Total · " + money(sale, entry.afterTotal)
          : money(sale, entry.beforeTotal) + " → " + money(sale, entry.afterTotal)}</p>
        <p>{entry.reason}</p>
        <p className="text-xs text-muted-foreground">{shiftTime(entry.createdAt, locale)}</p>
      </li>)}</ol>
    </section>}
  </>;
}

function ReviewChange({ sale, review, mode, t, reason, setReason, confirm, back, busy }: {
  sale: Sale; review: Review; mode: Mode; t: Translate; reason: string; setReason: (text: string) => void;
  confirm: () => void; back: () => void; busy: boolean;
}) {
  const voiding = mode === "void";
  const returning = mode === "return";
  const rows = [
    ...(String(review.beforeTotal) === String(review.afterTotal) ? [["Total", money(sale, review.afterTotal)]] : [
      [t("Sebelum", "Before"), money(sale, review.beforeTotal)],
      [t("Sesudah", "After"), money(sale, review.afterTotal)],
    ]),
    ...(!voiding ? [
      [t("Diskon", "Discount"), money(sale, review.discount)],
      [t("Pajak", "Tax"), money(sale, review.taxAmount)],
      [returning ? t("Metode refund", "Refund method") : t("Metode", "Payment"), methodLabel(review.paymentMethod, t)],
    ] : []),
    ...(returning ? [["Refund", money(sale, review.refund)]] : []),
  ];
  return <>
    <ChangedItems sale={sale} review={review} t={t} />
    {mode === "correct" && <PaymentChanges sale={sale} review={review} t={t} />}
    <dl className="bk-paper space-y-2 p-3">
      {rows.map(([k, v]) => <div key={k} className="flex flex-wrap justify-between gap-2">
        <dt>{k}</dt><dd className="bk-amount font-medium">{v}</dd>
      </div>)}
    </dl>
    {returning && BigInt(review.refund) > 0 && <p className="font-medium">{t(
      "Pastikan dana sudah dikembalikan. BillKu hanya mencatat refund dan tidak mengirim uang.",
      "Confirm that you have returned the funds. BillKu records this refund and does not send money.")}</p>}
    <label className="grid gap-1">{t("Alasan internal", "Private reason")}
      <textarea className="min-h-20 rounded-md border bg-card p-3 text-base" maxLength={500} required
        value={reason} onChange={e => setReason(e.target.value)} disabled={busy} />
    </label>
    <div className="flex flex-wrap gap-2">
      <Button disabled={busy} variant="outline" className="grow" onClick={back}>{t("Kembali", "Back")}</Button>
      <Button disabled={!reason.trim() || busy} className="grow" variant={voiding ? "destructive" : "default"} onClick={confirm}>
        {voiding ? t("Ya, batalkan transaksi", "Yes, void sale") : returning
          ? BigInt(review.refund) > 0 ? t("Catat retur dan refund", "Record return and refund") : t("Catat retur", "Record return")
          : t("Simpan koreksi", "Save correction")}
      </Button>
    </div>
  </>;
}
