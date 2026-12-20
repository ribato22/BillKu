import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { authService } from "@/lib/auth";
import { generateId } from "@/lib/id";
import { readSubmission } from "@/lib/submission-recovery";
import { formatMoney, reportUnits } from "@/lib/money";
import type { Book } from "./opening-cash";
import { parseTransfer, transferDraft, TransferFields, useTransferCopy, type Transfer } from "./transfer-fields";
import { TransferChange, TransferHistory, type ChangeAttempt, type ChangeSelection, type RecordedTransfer } from "./transfer-change";

export const transferEndpoint = "/reports/internal-transfers";
type Pair = { outgoingId: string; incomingId: string; existingId?: string };
type References = { outgoingReference: string; incomingReference: string };
type Data = {
  suggestions: (Transfer & Pair & References)[];
  history: RecordedTransfer[];
};
type NewTransfer = {
  body: Transfer & Partial<Pair> & { requestId: string };
  references?: References;
};
export type TransferAttempt = NewTransfer | ChangeAttempt;
type Props = {
  book: Book; saving: boolean; online: boolean; pending: TransferAttempt | null;
  recovery: React.ReactNode; missing: boolean;
  back: () => void; save: (attempt: TransferAttempt) => void;
};

export function readTransfer(key: string): TransferAttempt | null {
  try {
    const item = JSON.parse(readSubmission(key) ?? "null");
    if (!item?.body?.requestId) return null;
    if (item.transferId && (!item.review?.accounts?.length || item.body.reviewVersion !== item.review.reviewVersion)) return null;
    return item;
  } catch { return null; }
}

export function InternalTransfers({ book, saving, online, pending, back, save, recovery, missing }: Props) {
  const { t, name, money } = useTransferCopy(book);
  const [data, setData] = useState<Data | null>(null);
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  const [tab, setTab] = useState<"manual" | "pairs" | "history" | null>(null);
  const [limit, setLimit] = useState(20);
  const [draft, setDraft] = useState(() => transferDraft(book.catalogMinorUnit));
  const [editing, setEditing] = useState<ChangeSelection | null>(null);
  const [preview, setPreview] = useState<NewTransfer | null>(null);
  const review = pending && !("transferId" in pending) ? pending : preview;
  const { currencyCode, catalogMinorUnit: digits } = book;
  const get = (key: string) => book.accounts.find(row => row.id === key);
  const { values, valid } = parseTransfer(book, draft);
  const mode = tab ?? (data?.suggestions.length ? "pairs" : "manual");
  const duplicate = preview && !preview.body.outgoingId && data?.history.some(row => !row.cancelled &&
    row.sourceId === values.sourceId && row.targetId === values.targetId && row.date === draft.date &&
    row.amount === values.amount && row.fee === values.fee);

  useEffect(() => {
    if (pending) return;
    const controller = new AbortController();
    async function load() {
      const response = await authService.fetchWithAuth(transferEndpoint + "?currencyCode=" + currencyCode,
        { signal: controller.signal });
      if (!response.ok) throw Error();
      const { data: result } = await response.json();
      if (!Array.isArray(result?.suggestions) || !Array.isArray(result.history)) throw Error();
      if (!controller.signal.aborted) setData(result);
    }
    void load().catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [currencyCode, pending, revision]);

  const pendingChange = pending && "transferId" in pending ? pending : null;
  if (editing || pendingChange) return <TransferChange selected={editing} pending={pendingChange} book={book}
    recovery={recovery} missing={missing}
    endpoint={transferEndpoint} back={() => setEditing(null)} save={save} saving={saving} online={online}
    reload={() => { setEditing(null); setData(null); setRevision(n => n + 1); }} />;

  return <div className="flex min-h-0 min-w-0 flex-col text-sm [overflow-wrap:anywhere]">
    <div key={review ? "review" : mode} className="min-h-0 space-y-4 overflow-y-auto px-5 py-4">
      {review ? <>
        {pending && <p role="alert" className="font-medium">
          {missing ? t("Transfer belum ditemukan. Periksa rincian sebelum mengirim ulang.", "Transfer not found. Review the details before resending.")
            : t("Hasil transfer belum diketahui. Periksa status tanpa mengirim ulang.", "Transfer status unknown. Check without resending.")}
        </p>}
        <h3 className="font-semibold">{t("Periksa transfer", "Review transfer")}</h3>
        {duplicate && !pending && <p role="alert" className="rounded-lg border border-amber-400/60 p-3">
          {t("Transfer serupa sudah tercatat. Lanjutkan hanya jika ini transfer yang berbeda.",
            "A similar transfer was recorded. Continue only if this is a separate transfer.")}
        </p>}
        <p>{name(review.body.sourceId)} → {name(review.body.targetId)} · {review.body.date} WIB</p>
        {review.references && <p>{review.references.outgoingReference} → {review.references.incomingReference}</p>}
        <dl className="space-y-2 rounded-lg bg-muted p-3 tabular-nums">
          <div className="flex flex-wrap justify-between gap-x-2">
            <dt>{t("Nominal transfer", "Transfer amount")}</dt><dd>{money(review.body.amount)}</dd>
          </div>
          <div className="flex flex-wrap justify-between gap-x-2">
            <dt>{t("Biaya administrasi", "Bank fee")}</dt><dd>{money(review.body.fee)}</dd>
          </div>
          <div className="flex flex-wrap justify-between gap-x-2 border-t pt-2 font-semibold">
            <dt>{t("Total dari rekening asal", "Total debited")}</dt><dd>{money(review.body.amount + review.body.fee)}</dd>
          </div>
        </dl>
        {review.body.existingId ? <p>{t("Hanya tautkan mutasi ke transfer yang sudah tercatat. Saldo dan biaya tetap sama.",
          "Only link the statement entries to the recorded transfer. Balances and fees stay unchanged.")}</p> :
          !pending && <div className="space-y-2">
            <h4 className="font-medium">{t("Perkiraan saldo hari ini", "Estimated balances today")}</h4>
            {[review.body.sourceId, review.body.targetId].map((key, index) => {
              const account = get(key);
              if (!account?.book) return null;
              const delta = index ? review.body.amount : -(review.body.amount + review.body.fee);
              const after = BigInt(account.book.balance) + reportUnits(delta, digits, book.currencyMinorUnit);
              return <p key={key} className="tabular-nums">{name(key)}
                <b className="block">{formatMoney(account.book.balance, currencyCode, book.currencyMinorUnit)} → {formatMoney(after.toString(), currencyCode, book.currencyMinorUnit)}</b>
              </p>;
            })}
          </div>}
        <p className="text-muted-foreground">{t("BillKu hanya mencatat transfer yang sudah dilakukan. Kas total berkurang sebesar biaya administrasi saja.",
          "BillKu records completed transfers only. Only the fee reduces total cash.")}</p>
      </> : failed ? <>
        <p role="alert">{t("Data transfer belum dapat dimuat.", "Could not load transfer data.")}</p>
        <Button variant="outline" className="min-h-11" disabled={!online} onClick={() => { setFailed(false); setRevision(n => n + 1); }}>
          {t("Muat ulang", "Reload")}
        </Button>
      </> : !data ? <p role="status">{t("Memuat transfer…", "Loading transfers…")}</p> : <>
        <div className="flex flex-wrap gap-1">
          {(["manual", "pairs", "history"] as const).map(item => <Button key={item} size="sm" className="min-h-11 flex-1"
            aria-pressed={mode === item} variant={mode === item ? "default" : "outline"} onClick={() => { setTab(item); setLimit(20); }}>
            {item === "manual" ? t("Manual", "Manual") : item === "pairs" ? t("Mutasi", "Matches") + " (" + data.suggestions.length + ")" :
              t("Riwayat", "History")}
          </Button>)}
        </div>
        {mode === "manual" ? <>
          <p className="text-muted-foreground">{t("Catat perpindahan uang yang sudah dilakukan, termasuk setoran atau penarikan tunai.",
            "Record a completed transfer, cash deposit or withdrawal.")}</p>
          <TransferFields book={book} draft={draft} update={setDraft} />
        </> : mode === "pairs" ? <>
          <p>{data.suggestions.length ? t("Pilih mutasi keluar dan masuk yang sesuai. Periksa kedua referensi sebelum menyetujui.",
            "Choose the matching debit and credit. Check both references before confirming.") :
            t("Belum ada pasangan mutasi yang sesuai.", "No matching statement entries yet.")}</p>
          {data.suggestions.slice(0, limit).map(({ outgoingReference, incomingReference, ...row }) => <section
            key={[row.outgoingId, row.incomingId, row.existingId].join(":")} className="space-y-2 rounded-lg border p-3"
            aria-label={outgoingReference + " → " + incomingReference}>
            <p className="font-semibold">{name(row.sourceId)} → {name(row.targetId)}</p>
            <p>{outgoingReference} → {incomingReference}</p>
            <p className="tabular-nums">{row.date} WIB · {money(row.amount)} · {t("Biaya", "Fee")} {money(row.fee)}</p>
            <p className="text-muted-foreground">{row.existingId ? t("Tautkan ke transfer ", "Link to transfer ") + row.existingId.slice(-8) :
              t("Catat transfer baru", "Record a new transfer")}</p>
            <Button variant="outline" className="min-h-11 w-full" onClick={() => setPreview({
              body: { ...row, requestId: generateId() }, references: { outgoingReference, incomingReference },
            })}>{t("Pilih pasangan", "Select match")}</Button>
          </section>)}
        </> : !data.history.length ? <p>{t("Belum ada transfer.", "No transfers yet.")}</p> :
          <TransferHistory book={book} rows={data.history.slice(0, limit)} change={setEditing} disabled={!online || saving} />}
        {mode !== "manual" && limit < (mode === "pairs" ? data.suggestions.length : data.history.length) &&
          <Button className="min-h-11 w-full" variant="outline" onClick={() => setLimit(n => n + 20)}>
            {t("Lihat lebih banyak", "Show more")}
          </Button>}
      </>}
    </div>
    <div className="flex flex-wrap gap-2 border-t px-4 py-3">
      {!pending && <Button className="min-h-11" variant="outline" disabled={saving} onClick={() => preview ? setPreview(null) : back()}>
        {t("Kembali", "Back")}
      </Button>}
      {pending ? recovery : review ? <Button className="h-auto min-h-11 min-w-0 flex-1 whitespace-normal" disabled={saving || !online} onClick={() => save(review)}>
        {t("Konfirmasi transfer", "Confirm transfer")}
      </Button> : data && mode === "manual" && <Button className="h-auto min-h-11 min-w-0 flex-1 whitespace-normal" disabled={!online || !valid}
        onClick={() => setPreview({ body: { ...values, date: draft.date, requestId: generateId() } })}>
        {t("Tinjau transfer", "Review transfer")}
      </Button>}
    </div>
  </div>;
}
