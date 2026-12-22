import { useState, type FormEvent } from "react";
import Link from "next/link";
import { useLocale } from "next-intl";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { authService } from "@/lib/auth";
import { generateId } from "@/lib/id";
import { formatMoney, type MinorAmount } from "@/lib/money";
import type { Book } from "./opening-cash";
import { AvailableCash, cashChecks, cashWarning, parseTransfer, transferDraft, TransferDates, TransferFields,
  useTransferCopy, type CashChecks, type StatementDates, type Transfer, type TransferValues } from "./transfer-fields";

type Action = "correct" | "cancel";
type Difference = { before: TransferValues; after: TransferValues | null };
type Change = Difference & { action: Action; actorName: string; reason: string; createdAt: string };
export type RecordedTransfer = Transfer & StatementDates & {
  drawerLinked?: boolean;
  id: string; revision: number; paired: boolean; feeLinked: boolean; cancelled: boolean; cancelledAt: string | null; changes: Change[];
};
export type ChangeSelection = { row: RecordedTransfer; action: Action };
type Review = Difference & {
  date: string; currencyCode: string; currencyMinorUnit: number; catalogMinorUnit: number; reviewVersion: string;
  accounts: { id: string; account: string; before: MinorAmount; after: MinorAmount }[];
  cashChecks?: CashChecks;
};
type Query = { revision: number } & ({ action: "cancel" } | ({ action: "correct" } & TransferValues));
export type ChangeAttempt = {
  transferId: string; review: Review;
  body: Query & { requestId: string; reviewVersion: string; reason: string };
};
type Props = {
  selected: ChangeSelection | null; pending: ChangeAttempt | null; book: Book; saving: boolean; online: boolean; endpoint: string;
  recovery: React.ReactNode; missing: boolean;
  back: () => void; reload: () => void; save: (attempt: ChangeAttempt) => void;
};

function Summary({ book, value }: { book: Book; value: TransferValues }) {
  const { t, name, money } = useTransferCopy(book);
  return <div>
    <p className="font-medium">{name(value.sourceId)} → {name(value.targetId)}</p>
    <p className="tabular-nums">{money(value.amount)} · {t("Biaya", "Fee")} {money(value.fee)}</p>
  </div>;
}

export function TransferHistory({ book, rows, disabled, change }: {
  book: Book; rows: RecordedTransfer[]; disabled: boolean; change: (selection: ChangeSelection) => void;
}) {
  const { t } = useTransferCopy(book);
  const dates = new Intl.DateTimeFormat(useLocale(), { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Jakarta" });
  return <ol className="divide-y">{rows.map(row => <li key={row.id} className="space-y-2 py-3">
    <div className="flex flex-wrap items-center justify-between gap-1 text-xs text-muted-foreground">
      <p>{row.id.slice(-8)}</p>
      <p className="font-medium">{row.cancelled ? t("Dibatalkan", "Cancelled") : row.paired ? t("Mutasi cocok", "Matched") :
        row.drawerLinked ? t("Laci kasir", "Cash drawer") : t("Manual", "Manual")}</p>
    </div>
    <Summary book={book} value={row} />
    <TransferDates date={row.date} outgoingDate={row.outgoingDate} incomingDate={row.incomingDate} />
    {row.drawerLinked ? <p className="text-muted-foreground">{t("Transfer ini tercatat di sif kasir dan tidak bisa diubah terpisah.",
      "This transfer belongs to a register shift and cannot be changed separately.")}</p> :
    row.cancelled ? <p className="text-muted-foreground">{t("Transfer dan biayanya sudah dikeluarkan dari saldo.",
      "The transfer and its fee no longer count toward balances.")}</p> : row.paired || row.feeLinked ? <div className="text-muted-foreground">
      {row.paired && <p>{t("Lepas pasangan mutasi transfer sebelum mengubah catatan.", "Unlink the matched transfer before making changes.")}</p>}
      {row.feeLinked && <p>{t("Lepas juga pencocokan mutasi biaya administrasi.", "Unlink the bank fee from its statement entry.")}</p>}
      <Link className="inline-flex min-h-11 items-center font-medium text-primary underline underline-offset-4"
        href="/dashboard/payments/reconciliation">{t("Buka rekonsiliasi bank", "Open bank reconciliation")}</Link>
    </div> : Number.isInteger(row.revision) && <div className="flex flex-wrap gap-2">
      <Button variant="outline" className="min-h-11 flex-1" disabled={disabled} onClick={() => change({ row, action: "correct" })}>
        {t("Koreksi transfer", "Correct transfer")}
      </Button>
      <Button variant="ghost" className="min-h-11 flex-1 text-destructive" disabled={disabled} onClick={() => change({ row, action: "cancel" })}>
        {t("Batalkan transfer", "Cancel transfer")}
      </Button>
    </div>}
    {!!row.changes?.length && <details>
      <summary className="cursor-pointer py-3 font-medium">{t("Riwayat perubahan", "Change history")} ({row.changes.length})</summary>
      <ol className="divide-y rounded-lg bg-muted/60 px-3">
        {row.changes.map(item => <li key={item.createdAt} className="space-y-2 py-3">
          <p className="font-semibold">{item.action === "cancel" ? t("Pembatalan", "Cancellation") : t("Koreksi", "Correction")}</p>
          <p className="text-xs text-muted-foreground">{item.actorName} · {dates.format(new Date(item.createdAt))} WIB</p>
          <p>{item.reason}</p>
          <p className="text-muted-foreground">{t("Semula", "Before")}</p>
          <Summary book={book} value={item.before} />
          {item.after && <>
            <p className="text-muted-foreground">{t("Setelah koreksi", "After correction")}</p>
            <Summary book={book} value={item.after} />
          </>}
        </li>)}
      </ol>
    </details>}
  </li>)}</ol>;
}

function sameTransfer(a: TransferValues, b: TransferValues) {
  return a.sourceId === b.sourceId && a.targetId === b.targetId && a.amount === b.amount && a.fee === b.fee;
}

function validReview(review: Review, book: Book, row: RecordedTransfer, query: Query) {
  if (!review?.reviewVersion || review.currencyCode !== book.currencyCode || review.catalogMinorUnit !== book.catalogMinorUnit ||
    !Number.isInteger(review.currencyMinorUnit) || review.date !== row.date || !review.before || !sameTransfer(row, review.before) ||
    !Array.isArray(review.accounts)) return false;
  if (query.action === "cancel" ? review.after !== null : !review.after || !sameTransfer(query, review.after)) return false;
  const ids = new Set([row.sourceId, row.targetId]);
  if (review.after) { ids.add(review.after.sourceId); ids.add(review.after.targetId); }
  if (review.cashChecks !== undefined && (!cashChecks.safeParse(review.cashChecks).success ||
      review.cashChecks.some(check => !ids.has(check.id)))) return false;
  return review.accounts.length === ids.size && review.accounts.every(a => ids.delete(a.id) &&
    [a.before, a.after].every(value => typeof value === "string" ? /^-?\d+$/.test(value) : Number.isSafeInteger(value)));
}

export function TransferChange({ selected, pending, book, saving, online, endpoint, back, reload, save, recovery, missing }: Props) {
  const { t } = useTransferCopy(book);
  const [draft, setDraft] = useState(() => transferDraft(book.catalogMinorUnit, selected?.row));
  const [reason, setReason] = useState("");
  const [preview, setPreview] = useState<ChangeAttempt | null>(null);
  const [error, setError] = useState("");
  const [checking, setChecking] = useState(false);
  const attempt = pending ?? preview;
  const review = attempt?.review;
  const cancelling = (attempt?.body.action ?? selected?.action) === "cancel";
  const busy = saving || checking;
  const { valid, values } = parseTransfer(book, draft);
  const unchanged = selected && sameTransfer(selected.row, values);
  const ready = !!attempt || (!!reason.trim() && (cancelling || (valid && !unchanged)));
  const balance = (value: MinorAmount) => formatMoney(value, book.currencyCode, review?.currencyMinorUnit ?? book.currencyMinorUnit);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pending || !ready || !online || !navigator.onLine || busy) return;
    if (attempt) return save(attempt);
    if (!selected) return;
    const { id, revision } = selected.row;
    const query: Query = cancelling ? { action: "cancel", revision } : { action: "correct", revision, ...values };
    setChecking(true);
    setError("");
    try {
      const response = await authService.fetchWithAuth(endpoint + "/" + encodeURIComponent(id) + "/correction/preview",
        { method: "POST", body: JSON.stringify(query) });
      const result = await response.json().catch(() => null);
      if (!response.ok) {
        const fallback = t("Periksa transfer, mutasi dan periode terkunci.", "Check the transfer, bank matches and closed months.");
        setError(cashWarning(result, book, t) ?? (typeof result?.message === "string" ? t(result.message, fallback) : fallback));
        return;
      }
      const data = result?.data;
      if (!validReview(data, book, selected.row, query)) throw Error();
      setPreview({ transferId: id, review: data, body: { ...query, requestId: generateId(), reason: reason.trim(), reviewVersion: data.reviewVersion } });
    } catch {
      setError(t("Pratinjau belum dapat dimuat. Coba lagi.", "Could not load the preview. Try again."));
    } finally { setChecking(false); }
  }

  return <form onSubmit={submit} className="flex min-h-0 min-w-0 flex-col text-sm [overflow-wrap:anywhere]">
    <div key={review ? "review" : "edit"} className="min-h-0 space-y-4 overflow-y-auto px-5 py-4">
      {pending && <p role="alert" className="font-medium">
        {missing ? t("Perubahan belum ditemukan. Periksa rincian sebelum mengirim ulang.", "Change not found. Review the details before resending.")
          : t("Hasil perubahan belum diketahui. Periksa status tanpa mengirim ulang.", "Change status unknown. Check without resending.")}
      </p>}
      <div>
        <h3 className="font-semibold">{cancelling ? t("Batalkan transfer", "Cancel transfer") : t("Koreksi transfer", "Correct transfer")}</h3>
        <p className="text-muted-foreground">{review?.date ?? selected?.row.date} WIB · {(attempt?.transferId ?? selected?.row.id)?.slice(-8)}</p>
      </div>
      {cancelling && <p>{t("BillKu akan membatalkan catatan transfer dan biaya administrasi. Uang di bank tetap di rekening saat ini.",
        "BillKu will remove the transfer and fee from the books. Funds at the bank stay where they are.")}</p>}
      {review && attempt ? <>
        <div className="space-y-2 rounded-lg bg-muted/60 p-3">
          <p className="text-muted-foreground">{t("Semula", "Before")}</p>
          <Summary book={book} value={review.before} />
          {review.after && <>
            <p className="border-t pt-2 text-muted-foreground">{t("Setelah koreksi", "After correction")}</p>
            <Summary book={book} value={review.after} />
          </>}
        </div>
        {!pending && <AvailableCash book={book} checks={review.cashChecks} />}
        {!!review.cashChecks?.length && <h4 className="font-medium">{t("Saldo buku hari ini", "Book balances today")}</h4>}
        <dl className="space-y-2">
          {review.accounts.map(account => <div key={account.id}>
            <dt>{account.account}</dt>
            <dd className="font-semibold tabular-nums">{balance(account.before)} → {balance(account.after)}</dd>
          </div>)}
        </dl>
        <p>{t("Alasan", "Reason")} · {attempt.body.reason}</p>
      </> : selected && <fieldset disabled={busy} className="min-w-0 space-y-3" onChange={() => setError("")}>
        {cancelling ? <Summary book={book} value={selected.row} /> : <>
          <TransferFields book={book} draft={draft} update={setDraft} fixedDate />
          {unchanged && <p className="text-xs text-muted-foreground">
            {t("Ubah rekening, nominal, atau biaya. Tanggal transfer tetap.", "Change the accounts, amount or fee. The date stays the same.")}
          </p>}
        </>}
        <label className="block space-y-1 font-medium">{cancelling ? t("Alasan pembatalan", "Reason for cancellation") : t("Alasan koreksi", "Reason for correction")}
          <Textarea required maxLength={500} rows={2} value={reason} onChange={e => setReason(e.target.value)} />
        </label>
      </fieldset>}
    </div>
    {error && <div className="max-h-[30dvh] space-y-2 overflow-y-auto px-5 pb-3">
      <p role="alert" className="text-destructive">{error}</p>
      <Button type="button" variant="outline" className="min-h-11" onClick={reload}>{t("Muat ulang", "Reload")}</Button>
    </div>}
    <div className="flex flex-wrap gap-2 border-t px-4 py-3">
      {!pending && <Button type="button" variant="outline" className="min-h-11" disabled={busy} onClick={() => preview ? setPreview(null) : back()}>
        {t("Kembali", "Back")}
      </Button>}
      {pending ? recovery : <Button type="submit" className="h-auto min-h-11 min-w-0 flex-1 whitespace-normal" disabled={!ready || busy || !online}
        variant={review && cancelling ? "destructive" : "default"}>
        {review ?
          cancelling ? t("Ya, batalkan transfer", "Yes, cancel transfer") : t("Simpan koreksi", "Save correction") :
          cancelling ? t("Tinjau pembatalan", "Review cancellation") : t("Tinjau koreksi", "Review correction")}
      </Button>}
    </div>
  </form>;
}
