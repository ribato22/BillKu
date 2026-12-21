"use client";

import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useLocale } from "next-intl";
import { z } from "zod";
import { useAuth } from "@/components/auth-provider";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { authService } from "@/lib/auth";
import { generateId } from "@/lib/id";
import type { MinorAmount } from "@/lib/money";
import { clearSubmission, readSubmission, retainSubmission } from "@/lib/submission-recovery";
import { methodLabel, money, shiftTime, type Sale, type Shift, type Translate } from "./types";
import { AdjustmentForm, type Draft } from "./adjustment-form";
import { isCurrentPosScope } from "./pos-scope";

type Mode = Draft["mode"];
type Item = { id: string; productName: string; qty: number };
type ReturnItem = Item & { amount: MinorAmount; restock: boolean };
type Review = {
  reviewVersion: string; beforeTotal: MinorAmount; afterTotal: MinorAmount;
  paymentMethod: string; taxAmount: MinorAmount; discount: MinorAmount;
  beforePaymentMethod: string; refund: MinorAmount;
  beforeCashAccountId: string | null; cashAccountId: string | null;
  beforeAccountName: string | null; accountName: string | null;
  beforeCashReceived: MinorAmount | null; cashReceived: MinorAmount | null;
  beforeChangeAmount: MinorAmount | null; changeAmount: MinorAmount | null;
  items: (ReturnItem | Item & { beforeUnitPrice: MinorAmount; unitPrice: MinorAmount })[];
  beforeItems?: ReturnItem[]; beforeRefund?: MinorAmount;
};
type Change = Review & { requestId: string; mode: Mode; reason: string; createdAt: string };
export type ReceiptDetail = {
  sale: Sale; history: Change[]; matched: boolean; closed: boolean; saleVersion: string;
  saleDrawerAccountId: string | null; refundDrawerAccountId: string | null;
  returned: { id: string; qty: number }[]; missingCosts: string[];
  latestReturn: {
    id: string; createdAt: string; closed: boolean; matched?: boolean; total: MinorAmount; paymentMethod: string; items: ReturnItem[];
  } | null;
};
const id = z.string().regex(/^[a-z0-9_-]+$/i);
const retained = z.object({
  saleId: id, receiptNumber: z.string().min(1).max(100),
  body: z.looseObject({
    mode: z.enum(["correct", "void", "return", "reviseReturn", "cancelReturn"]),
    requestId: z.uuidv4(), reviewVersion: z.string(), reason: z.string(),
  }),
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
    return { key, scope, pending: raw === null ? null : retained.parse(JSON.parse(raw)), corrupt: false };
  } catch { return { key, scope, pending: null, corrupt: true }; }
}

function label(mode: Mode, t: Translate) {
  if (mode === "return") return t("Retur barang", "Return items");
  if (mode === "reviseReturn") return t("Koreksi retur", "Correct return");
  if (mode === "cancelReturn") return t("Pembatalan retur", "Return cancellation");
  return mode === "void" ? t("Pembatalan", "Cancellation") : t("Koreksi", "Correction");
}

function ItemLines({ sale, items, t }: { sale: Sale; items: Review["items"]; t: Translate }) {
  if (!items.length) return null;
  return <div className="space-y-2 text-sm">
    {items.map(line => <div key={line.id} className="flex flex-wrap justify-between gap-1">
      <span>{line.qty} × {line.productName}
        {"restock" in line && " · " + (line.restock ? t("Layak jual", "Saleable") : t("Rusak", "Damaged"))}
      </span>
      <span className="bk-amount">{"unitPrice" in line
        ? money(sale, line.beforeUnitPrice) + " → " + money(sale, line.unitPrice)
        : money(sale, line.amount)}</span>
    </div>)}
  </div>;
}

function ChangedItems({ sale, review, t }: { sale: Sale; review: Review; t: Translate }) {
  if (!review.beforeItems?.length) return <ItemLines sale={sale} items={review.items} t={t} />;
  return <div className="space-y-2">
    <p className="font-medium">{review.items.length ? t("Retur sebelumnya", "Previous return") : t("Retur yang dibatalkan", "Cancelled return")}</p>
    <ItemLines sale={sale} items={review.beforeItems} t={t} />
    {!!review.items.length && <>
      <p className="font-medium">{t("Retur setelah koreksi", "Corrected return")}</p>
      <ItemLines sale={sale} items={review.items} t={t} />
    </>}
    {review.beforeRefund != null && <p className="bk-amount">Refund · {money(sale, review.beforeRefund)} → {money(sale, review.refund)}</p>}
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

const amount = z.union([z.int(), z.string().regex(/^-?\d+$/)]);
const cashShortage = z.object({
  code: z.literal("INSUFFICIENT_CASH"), available: amount, required: amount, shortage: amount,
  currencyCode: z.string().regex(/^[A-Z]{3}$/), currencyMinorUnit: z.int().min(0).max(9),
  canTopUp: z.boolean(), sessionId: id, shiftVersion: z.string(),
});
type Shortage = z.infer<typeof cashShortage>;

function InsufficientCash({ info, shift, drawerControl, chooseMethod, t }: {
  info: Shortage; shift?: Shift | null; drawerControl: ReactNode; chooseMethod?: () => void; t: Translate;
}) {
  const own = shift?.id === info.sessionId;
  const changed = own && shift.shiftVersion !== info.shiftVersion;
  const topUp = own && info.canTopUp && !!drawerControl;
  return <section className="bk-paper space-y-3 p-3">
    {changed ? <p role="status">{t("Saldo laci berubah. Tinjau kembali sebelum melanjutkan.",
      "The drawer balance changed. Review the change again.")}</p> : <div role="alert" className="space-y-1">
      <p className="flex flex-wrap justify-between gap-1 font-semibold text-destructive">
        {t("Tunai kurang", "Cash shortfall")}<span className="bk-amount">{money(info, info.shortage)}</span>
      </p>
      <p className="flex flex-wrap justify-between gap-1">
        {t("Tersedia di laci", "Available in drawer")}<span className="bk-amount">{money(info, info.available)}</span>
      </p>
      <p className="flex flex-wrap justify-between gap-1">
        {t("Dibutuhkan", "Cash required")}<span className="bk-amount">{money(info, info.required)}</span>
      </p>
    </div>}
    {!changed && topUp && <p>{t("Setelah memindahkan uang ke laci, catat sebagai Uang masuk lalu tinjau kembali.",
      "After moving funds into the drawer, record Cash in and review again.")}</p>}
    {!changed && chooseMethod && <p>{t("Pilih metode lain hanya jika refund dilakukan dengan cara itu.",
      "Choose another method only if that is how you refunded the customer.")}</p>}
    {!changed && !chooseMethod && !topUp && <p>{t("Periksa saldo dan transaksi sif yang bersangkutan.",
      "Check the affected shift’s balance and transactions.")}</p>}
    {topUp && drawerControl}
    {!changed && chooseMethod && <Button variant="outline" onClick={chooseMethod}>
      {t("Ganti metode refund", "Change refund method")}
    </Button>}
  </section>;
}

export function AdjustmentDialog({ saleId, recovery, close, refresh, drawerControl, shift }: {
  saleId: string; recovery: ReturnType<typeof useAdjustmentRecovery>;
  close: (item?: Sale) => void; refresh: () => void;
  drawerControl?: ReactNode; shift?: Shift | null;
}) {
  const locale = useLocale();
  const { role } = useAuth();
  const owner = role === "owner";
  const permitted = (action: Mode) => owner || role === "supervisor" && (action === "return" || action === "void");
  const t: Translate = (id, en) => locale === "id" ? id : en;
  const path = "/pos/transactions/" + saleId + "/adjustments";
  const [detail, setDetail] = useState<ReceiptDetail | null>();
  const [mode, setMode] = useState<Mode>();
  const [preview, setPreview] = useState<{ draft: Draft; review: Review }>();
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [shortage, setShortage] = useState<Shortage>();
  const method = useRef<HTMLSelectElement>(null);
  const [message, setMessage] = useState("");
  const [missing, setMissing] = useState("");
  const lock = useRef(false);
  const { key, scope, pending } = recovery;
  const sale = detail?.sale;
  const content = useRef<HTMLDivElement>(null);
  const stage = preview ? "review" : mode ?? "details";
  useEffect(() => { content.current?.scrollTo(0, 0); }, [stage, error, pending?.body.requestId]);
  useEffect(() => { if (shortage) content.current?.scrollTo(0, 0); }, [shortage]);
  useEffect(() => {
    const controller = new AbortController();
    void loadDetail(path, controller.signal).then(result => {
      if (!controller.signal.aborted) setDetail(result);
    }).catch(() => { if (!controller.signal.aborted) setDetail(null); });
    return () => controller.abort();
  }, [path]);

  function edit(next?: Mode) {
    setShortage(undefined);
    setMode(next);
    setPreview(undefined);
    setReason("");
    setError("");
    setMessage("");
  }

  async function review(input: Draft) {
    if (lock.current || pending || !detail || !permitted(input.mode) || !isCurrentPosScope(scope)) return;
    const draft = { ...input, saleVersion: detail.saleVersion };
    setShortage(undefined);
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      const response = await authService.fetchWithAuth(path + "/preview", {
        method: "POST", body: JSON.stringify(draft), signal: AbortSignal.timeout(30000),
      });
      const result = await response.json();
      const issue = response.status === 409 && cashShortage.safeParse(result).data;
      if (issue) { setShortage(issue); refresh(); }
      else if (!response.ok || !result.data?.reviewVersion) setError(rejection(result.message, t));
      else setPreview({ draft, review: result.data });
    } catch { setError(t("Pratinjau gagal. Silakan coba lagi.", "Preview unavailable. Try again.")); }
    finally { lock.current = false; setBusy(false); }
  }

  async function submit(item: Attempt, action: "new" | "check" | "resume") {
    if (lock.current || item.saleId !== saleId || !isCurrentPosScope(scope) || !permitted(item.body.mode)) return;
    lock.current = true;
    setBusy(true);
    setMissing("");
    setError("");
    setMessage("");
    try {
      let declined = "";
      let issue: Shortage | undefined;
      if (action !== "check") {
        if (!retainSubmission(key, item, action)) {
          setError(t("Periksa tab lain atau izin penyimpanan peramban.", "Check other tabs and browser storage permissions."));
          return;
        }
        const response = await authService.fetchWithAuth(path, {
          method: "POST", body: JSON.stringify(item.body), signal: AbortSignal.timeout(30000),
        });
        if ([400, 403, 404, 409, 422].includes(response.status)) {
          const body = await response.json().catch(() => null);
          if (response.status === 409) issue = cashShortage.safeParse(body).data;
          declined = rejection(body?.message, t);
        } else if (!response.ok) throw Error("Unconfirmed");
      }
      const result = await loadDetail(path, AbortSignal.timeout(20000));
      setDetail(result);
      const saved = result.history.some(entry => entry.requestId === item.body.requestId);
      if (saved || declined) {
        clearSubmission(key, item);
        edit();
        if (saved) setMessage(t("Perubahan tersimpan.", "Change saved."));
        else if (issue) setShortage(issue);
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
      {shortage && !pending && <InsufficientCash info={shortage} shift={shift} drawerControl={drawerControl} t={t}
        chooseMethod={mode === "return" ? () => {
          method.current?.focus();
          method.current?.scrollIntoView({ block: "center" });
        } : undefined} />}
      {message && <p role="status" className="font-medium text-primary">{message}</p>}
      {pending && busy ? <p role="status">{t("Memeriksa perubahan…", "Checking change…")}</p> :
        pending ? !permitted(pending.body.mode) ? <p>{t("Hubungi pemilik untuk memeriksa perubahan.", "Ask the owner to review this change.")}</p> :
        pending.saleId !== saleId ? <p>{t("Periksa perubahan struk lain terlebih dahulu.", "Check the other receipt change first.")}</p> :
        <>
          <p>{label(pending.body.mode, t)} · {pending.body.reason}</p>
          {missing === pending.body.requestId && <>
            <p>{t("Perubahan belum ditemukan. Kirim ulang permintaan yang sama.", "Change not found. Retry the same request.")}</p>
            <Button disabled={busy} onClick={() => submit(pending, "resume")}>{t("Simpan ulang", "Retry change")}</Button>
          </>}
          <Button disabled={busy} variant="outline" onClick={() => submit(pending, "check")}>{t("Periksa status", "Check status")}</Button>
        </> :
        !detail ? <p>{detail === null ? t("Tutup dan buka ulang untuk mencoba lagi.", "Close and reopen to retry.") : t("Memuat…", "Loading…")}</p> :
        !mode ? <Overview detail={detail} edit={edit} locale={locale} t={t} owner={owner} /> :
        <>
          <div hidden={!!preview} onChange={() => setShortage(undefined)}>
            <AdjustmentForm detail={detail} mode={mode} busy={busy} t={t} review={review} cancel={() => edit()} owner={owner}
              methodRef={method} onSelectAll={() => setShortage(undefined)} />
          </div>
          {preview && <ReviewChange sale={detail.sale} review={preview.review} mode={mode} t={t}
            reason={reason} setReason={setReason} confirm={confirm} back={() => setPreview(undefined)} busy={busy} />}
        </>}
      {!mode && sale && !pending && <Button variant="outline" onClick={() => close(sale)}>{t("Lihat struk", "View receipt")}</Button>}
    </DialogContent>
  </Dialog>;
}

function Overview({ detail, edit, locale, t, owner }: {
  detail: ReceiptDetail; edit: (next: Mode) => void; locale: string; t: Translate; owner: boolean;
}) {
  const { sale, matched, closed, history, returned, missingCosts, latestReturn } = detail;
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
        {owner && <Button className="grow" onClick={() => edit("correct")}>{t("Koreksi", "Correct")}</Button>}
        <Button variant="outline" className="grow text-destructive" onClick={() => edit("void")}>
          {t("Batalkan transaksi", "Void sale")}
        </Button>
      </div>}
    {owner && !sale.voidedAt && latestReturn && <section className="space-y-3 rounded-md border p-3">
      <div>
        <h3 className="font-semibold">{t("Retur terakhir", "Latest return")}</h3>
        <p className="text-xs text-muted-foreground">{shiftTime(latestReturn.createdAt, locale)}</p>
      </div>
      <ItemLines sale={sale} items={latestReturn.items} t={t} />
      <p className="flex flex-wrap justify-between gap-1">
        <span>Refund · {methodLabel(latestReturn.paymentMethod, t)}</span>
        <strong className="bk-amount">{money(sale, latestReturn.total)}</strong>
      </p>
      {latestReturn.matched
        ? <p>{t("Refund sudah dicocokkan. Lepaskan tautannya di Rekonsiliasi Bank sebelum mengubah retur.",
          "Refund matched. Unlink it in Bank Reconciliation before changing this return.")}</p>
        : latestReturn.closed
        ? <p>{t("Periode retur ini sudah ditutup.", "This return belongs to a closed period.")}</p>
        : <div className="flex flex-wrap gap-2">
          <Button variant="outline" className="grow" onClick={() => edit("reviseReturn")}>{label("reviseReturn", t)}</Button>
          <Button variant="outline" className="grow text-destructive" onClick={() => edit("cancelReturn")}>
            {t("Batalkan retur", "Cancel return")}
          </Button>
        </div>}
    </section>}
    {!sale.voidedAt && canReturn && (missingCosts.length
      ? <p>{owner ? t("Lengkapi HPP struk di Laba Rugi untuk memproses retur.", "Complete receipt costs in Profit and loss before returning items.") :
        t("Minta pemilik melengkapi biaya barang sebelum retur.", "Ask the owner to complete item costs before processing a return.")}</p>
      : <Button variant="outline" onClick={() => edit("return")}>{t("Retur barang", "Return items")}</Button>)}
    {!!history.length && <section>
      <h3 className="font-semibold">{t("Riwayat perubahan", "Change history")}</h3>
      <ol className="divide-y divide-dashed">{history.map(entry => <li className="space-y-1 py-3" key={entry.requestId}>
        <p className="font-medium">{label(entry.mode, t)} · {entry.mode === "correct" && entry.beforePaymentMethod !== entry.paymentMethod &&
          methodLabel(entry.beforePaymentMethod, t) + " → "}{methodLabel(entry.paymentMethod, t)}</p>
        <ChangedItems sale={sale} review={entry} t={t} />
        {owner && entry.mode === "correct" && <PaymentChanges sale={sale} review={entry} t={t} />}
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
  const cancelling = mode === "cancelReturn";
  const revising = mode === "reviseReturn" || cancelling;
  const rows = [
    ...(revising ? [
      [t("Penjualan bersih sebelumnya", "Previous net sale"), money(sale, review.beforeTotal)],
      [t("Penjualan bersih sesudahnya", "New net sale"), money(sale, review.afterTotal)],
      [t("Metode refund", "Refund method"), methodLabel(review.paymentMethod, t)],
    ] : String(review.beforeTotal) === String(review.afterTotal) ? [["Total", money(sale, review.afterTotal)]] : [
      [t("Sebelum", "Before"), money(sale, review.beforeTotal)],
      [t("Sesudah", "After"), money(sale, review.afterTotal)],
    ]),
    ...(!voiding && !revising ? [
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
    {revising && String(review.beforeRefund) !== String(review.refund) && <p className="font-medium">{t(
      "Selesaikan selisih dana dengan pelanggan. BillKu hanya memperbarui catatan dan tidak memindahkan uang.",
      "Settle the difference with the customer. BillKu updates records and does not move funds.")}</p>}
    <label className="grid gap-1">{t("Alasan internal", "Private reason")}
      <textarea className="min-h-20 rounded-md border bg-card p-3 text-base" maxLength={500} required
        value={reason} onChange={e => setReason(e.target.value)} disabled={busy} />
    </label>
    <div className="flex flex-wrap gap-2">
      <Button disabled={busy} variant="outline" className="grow" onClick={back}>{t("Kembali", "Back")}</Button>
      <Button disabled={!reason.trim() || busy} className="grow" variant={voiding || cancelling ? "destructive" : "default"} onClick={confirm}>
        {cancelling ? t("Ya, batalkan retur", "Yes, cancel return") : revising ? t("Simpan koreksi retur", "Save return correction") :
          voiding ? t("Ya, batalkan transaksi", "Yes, void sale") : returning
          ? BigInt(review.refund) > 0 ? t("Catat retur dan refund", "Record return and refund") : t("Catat retur", "Record return")
          : t("Simpan koreksi", "Save correction")}
      </Button>
    </div>
  </>;
}
