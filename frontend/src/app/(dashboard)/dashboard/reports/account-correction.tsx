import { useState, type FormEvent } from "react";
import { useLocale } from "next-intl";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { authService } from "@/lib/auth";
import { generateId } from "@/lib/id";
import { formatMoney, type MinorAmount } from "@/lib/money";
import type { Book, CashRow } from "./opening-cash";

export const correctionEndpoint = "/reports/cash-accounts/correction";
export type Selection = { row: CashRow; sourceId: string };
export type CorrectionRecord = {
  id: string; kind: string; label: string; source: string; target: string; amount: MinorAmount;
  currencyMinorUnit: number; actorName: string; reason: string; createdAt: string;
};
type Balance = { id: string; account: string; before: MinorAmount; after: MinorAmount };
type Review = {
  label: string; date: string; amount: MinorAmount; currencyCode: string; currencyMinorUnit: number;
  source: Balance; target: Balance; reviewVersion: string;
};
export type CorrectionAttempt = {
  body: { kind: string; id: string; sourceId: string; cashAccountId: string; reviewVersion: string; reason: string; requestId: string };
  review: Review;
};
type Props = {
  book: Book; selected: Selection | null; pending: CorrectionAttempt | null; saving: boolean; online: boolean;
  back: () => void; reload: () => void; save: (attempt: CorrectionAttempt) => void;
};

const kinds: Record<string, [string, string]> = {
  pos: ["Penjualan kasir", "POS sale"],
  posRefund: ["Pengembalian dana kasir", "POS refund"],
  payment: ["Pembayaran pelanggan", "Customer payment"],
  expense: ["Pengeluaran", "Expense"],
  supplierPayment: ["Pembayaran pemasok", "Supplier payment"],
  supplierRefund: ["Dana dari pemasok", "Supplier refund"],
  saleRefund: ["Pengembalian dana retur", "Sales return refund"],
  balanceRefund: ["Pengembalian saldo pelanggan", "Customer credit refund"],
  legacyPurchase: ["Pembelian lama", "Legacy purchase"],
};

function useCopy() {
  const id = useLocale() === "id";
  const t = (indonesian: string, english: string) => id ? indonesian : english;
  const type = (kind: string) => kinds[kind]?.[id ? 0 : 1] ?? t("Transaksi", "Transaction");
  return { t, type };
}

function validReview(data: Review, currencyCode: string, sourceId: string, targetId: string) {
  return data?.currencyCode === currencyCode && data.source?.id === sourceId && data.target?.id === targetId &&
    !!data.reviewVersion && Number.isInteger(data.currencyMinorUnit) &&
    [data.amount, data.source.before, data.source.after, data.target.before, data.target.after]
      .every(value => typeof value === "string" ? /^-?\d+$/.test(value) : Number.isSafeInteger(value));
}

export function readCorrection(key: string, currencyCode: string): CorrectionAttempt | null {
  try {
    const item = JSON.parse(sessionStorage.getItem(key) ?? "null");
    const body = item?.body;
    return body?.requestId && body.reviewVersion === item.review?.reviewVersion &&
      validReview(item.review, currencyCode, body.sourceId, body.cashAccountId) ? item : null;
  } catch { return null; }
}

export function CorrectionHistory({ rows, currencyCode }: { rows: CorrectionRecord[]; currencyCode: string }) {
  const { t, type } = useCopy();
  const [limit, setLimit] = useState(20);
  const dates = new Intl.DateTimeFormat(useLocale(), { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Jakarta" });
  return <details className="rounded-lg border px-4">
    <summary className="cursor-pointer py-3 font-medium">{t("Riwayat koreksi rekening", "Account correction history")} ({rows.length})</summary>
    <ol className="divide-y">{rows.slice(0, limit).map(row => <li key={row.id + ":" + row.createdAt} className="space-y-1 py-3 [overflow-wrap:anywhere]">
      <p className="font-medium">{type(row.kind)} · {row.label}</p>
      <p className="tabular-nums">{row.source} → {row.target} · {formatMoney(row.amount, currencyCode, row.currencyMinorUnit)}</p>
      <p>{row.reason}</p>
      <p className="text-xs text-muted-foreground">{row.actorName} · {dates.format(new Date(row.createdAt))} WIB</p>
    </li>)}</ol>
    {limit < rows.length && <Button className="mb-3 min-h-11 w-full" variant="outline" onClick={() => setLimit(n => n + 20)}>
      {t("Lihat lebih banyak", "Show more")}
    </Button>}
  </details>;
}

export function AccountCorrection({ book, selected, pending, saving, online, back, reload, save }: Props) {
  const { t, type } = useCopy();
  const [target, setTarget] = useState("");
  const [reason, setReason] = useState("");
  const [preview, setPreview] = useState<CorrectionAttempt | null>(null);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");
  const attempt = pending ?? preview;
  const review = attempt?.review;
  const busy = saving || checking;
  const options = book.accounts.filter(a => selected && a.id !== selected.sourceId && a.date <= selected.row.date);
  const source = book.accounts.find(a => a.id === selected?.sourceId);
  const ready = !!attempt || (!!reason.trim() && options.some(a => a.id === target));
  const money = (value: MinorAmount) => formatMoney(value, book.currencyCode, review?.currencyMinorUnit ?? book.currencyMinorUnit);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !online || !navigator.onLine || !ready) return;
    if (attempt) return save(attempt);
    if (!selected) return;
    const query = { kind: selected.row.kind, id: selected.row.id, sourceId: selected.sourceId, cashAccountId: target };
    setChecking(true);
    setError("");
    try {
      const response = await authService.fetchWithAuth(correctionEndpoint + "/preview", { method: "POST", body: JSON.stringify(query) });
      const result = await response.json().catch(() => null);
      if (!response.ok) {
        const message = t("Periksa rekening, mutasi dan periode terkunci.", "Check accounts, statements and closed months.");
        setError(typeof result?.message === "string" ? t(result.message, message) : message);
        return;
      }
      const data = result?.data;
      if (!validReview(data, book.currencyCode, query.sourceId, query.cashAccountId)) throw Error();
      setPreview({ review: data, body: { ...query, reviewVersion: data.reviewVersion, reason: reason.trim(), requestId: generateId() } });
    } catch {
      setError(t("Pratinjau belum dapat dimuat. Coba lagi.", "Could not load the preview. Try again."));
    } finally { setChecking(false); }
  }

  return <form onSubmit={submit} className="flex min-h-0 flex-col">
    <div key={review ? "review" : "edit"} className="min-h-0 space-y-4 overflow-y-auto p-5 text-sm [overflow-wrap:anywhere]">
      {pending && <p role="alert" className="font-medium">{t("Hasil penyimpanan belum diketahui. Periksa kembali koreksi yang sama.",
        "Save status unknown. Retry this correction.")}</p>}
      {review && attempt ? <>
        <p className="font-medium">{type(attempt.body.kind)} · {review.label}</p>
        <p className="tabular-nums">{review.date} WIB · {money(review.amount)}</p>
        <dl className="space-y-3 rounded-lg bg-muted/60 p-3">
          {[review.source, review.target].map((account, index) => <div key={account.id}>
            <dt>{index ? t("Rekening baru", "New account") : t("Rekening semula", "Original account")} · {account.account}</dt>
            <dd className="font-semibold tabular-nums">{money(account.before)} → {money(account.after)}</dd>
          </div>)}
        </dl>
        <p>{t("Total kas dan bank tetap sama.", "The cash and bank total stays the same.")}</p>
        <p>{t("Alasan koreksi", "Reason for correction")} · {attempt.body.reason}</p>
      </> : selected && <>
        <p className="font-medium">{type(selected.row.kind)} · {selected.row.label}</p>
        <p>{selected.row.date} WIB · {source?.account}</p>
        <p className="tabular-nums">{t("Nilai bersih transaksi", "Net amount")} · <b>{money(selected.row.net ?? selected.row.amount)}</b></p>
        {options.length ? <>
          <label className="grid min-w-0 grid-cols-1 gap-1 font-medium">{t("Rekening baru", "New account")}
            <select className="h-11 min-w-0 rounded-md border bg-background px-3 text-base font-normal" disabled={busy}
              value={target} onChange={e => { setTarget(e.target.value); setError(""); }} required>
              <option value="">{t("Pilih rekening", "Choose account")}</option>
              {options.map(a => <option key={a.id} value={a.id}>{a.kind === "bank" ? "Bank" : t("Kas", "Cash")} · {a.account}</option>)}
            </select>
          </label>
          <label className="block space-y-1 font-medium">{t("Alasan koreksi", "Reason for correction")}
            <Textarea disabled={busy} value={reason} onChange={e => setReason(e.target.value)} required maxLength={500} rows={2} />
          </label>
        </> : <p role="status">{t("Tambahkan rekening lain yang berlaku pada tanggal transaksi.", "Add another account active on the transaction date.")}</p>}
      </>}
      {error && <div className="space-y-2">
        <p role="alert" className="text-destructive">{error}</p>
        <Button type="button" variant="outline" className="min-h-11" onClick={reload}>{t("Muat ulang", "Reload")}</Button>
      </div>}
    </div>
    <div className="flex flex-wrap gap-2 border-t px-4 py-3">
      {!pending && <Button type="button" variant="outline" disabled={busy} className="min-h-11"
        onClick={() => preview ? setPreview(null) : back()}>{t("Kembali", "Back")}</Button>}
      <Button type="submit" className="h-auto min-h-11 flex-1 whitespace-normal" disabled={busy || !online || !ready}>
        {pending ? t("Periksa koreksi rekening", "Check account correction") : review ? t("Simpan koreksi", "Save correction")
          : t("Tinjau koreksi", "Review correction")}
      </Button>
    </div>
  </form>;
}
