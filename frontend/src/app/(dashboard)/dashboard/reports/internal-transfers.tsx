import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { authService } from "@/lib/auth";
import { generateId } from "@/lib/id";
import { transferEndpoint, type TransferAttempt, type NewTransfer, type Pair, type References } from "./transfer-attempt";
export { transferEndpoint, readTransfer, type TransferAttempt } from "./transfer-attempt";
import { formatMoney, reportUnits } from "@/lib/money";
import type { Book } from "./opening-cash";
import { AvailableCash, cashPreview, cashWarning, parseTransfer, transferDraft, TransferDates, TransferFields,
  useTransferCopy, type CashChecks, type Transfer } from "./transfer-fields";
import { TransferChange, TransferHistory, type ChangeSelection, type RecordedTransfer } from "./transfer-change";

type Data = {
  suggestions: (Transfer & Pair & References)[];
  history: RecordedTransfer[];
};
type Props = {
  book: Book; saving: boolean; online: boolean; pending: TransferAttempt | null;
  recovery: React.ReactNode; missing: boolean;
  back: () => void; save: (attempt: TransferAttempt) => void;
};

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
  const [cash, setCash] = useState<CashChecks>();
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");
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

  async function reviewManual() {
    if (!valid || !online || saving || checking || pending) return;
    const body = { ...values, date: draft.date, requestId: generateId() };
    if (get(body.sourceId)?.kind !== "cash") return setPreview({ body });
    setChecking(true);
    setError("");
    try {
      const response = await authService.fetchWithAuth(transferEndpoint + "/preview", {
        method: "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(20000),
      });
      const result = await response.json();
      if (!response.ok) {
        const fallback = t("Periksa rekening dan tanggal transfer.", "Check the accounts and transfer date.");
        return setError(cashWarning(result, book, t) ?? (typeof result?.message === "string" ? t(result.message, fallback) : fallback));
      }
      const checked = cashPreview.parse(result.data);
      if (!checked.cashChecks.some(item => item.id === body.sourceId)) throw Error("Missing source balance");
      setCash(checked.cashChecks);
      setPreview({ body: { ...body, sourceVersion: checked.sourceVersion } });
    } catch {
      setError(t("Kas tersedia belum dapat diperiksa. Coba lagi.", "Could not check available cash. Try again."));
    } finally { setChecking(false); }
  }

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
        <p>{name(review.body.sourceId)} → {name(review.body.targetId)}</p>
        {review.references && <p>{review.references.outgoingReference} → {review.references.incomingReference}</p>}
        <TransferDates date={review.body.date} outgoingDate={review.references?.outgoingDate} incomingDate={review.references?.incomingDate} />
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
        {!pending && <AvailableCash book={book} checks={cash} />}
        {review.body.existingId ? <p>{t("Hanya tautkan mutasi ke transfer yang sudah tercatat. Saldo dan biaya tetap sama.",
          "Only link the statement entries to the recorded transfer. Balances and fees stay unchanged.")}</p> :
          !pending && <div className="space-y-2">
            <h4 className="font-medium">{cash?.length ? t("Saldo buku hari ini", "Book balances today") :
              t("Perkiraan saldo hari ini", "Estimated balances today")}</h4>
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
            disabled={checking} aria-pressed={mode === item} variant={mode === item ? "default" : "outline"}
            onClick={() => { setTab(item); setLimit(20); setError(""); }}>
            {item === "manual" ? t("Manual", "Manual") : item === "pairs" ? t("Mutasi", "Matches") + " (" + data.suggestions.length + ")" :
              t("Riwayat", "History")}
          </Button>)}
        </div>
        {mode === "manual" ? <>
          <p className="text-muted-foreground">{t("Catat perpindahan uang yang sudah dilakukan, termasuk setoran atau penarikan tunai.",
            "Record a completed transfer, cash deposit or withdrawal.")}</p>
          <fieldset className="min-w-0 space-y-4" disabled={checking}>
            <TransferFields book={book} draft={draft} update={value => { setDraft(value); setError(""); }} />
          </fieldset>
        </> : mode === "pairs" ? <>
          <p>{data.suggestions.length ? t("Tanggal mutasi bisa berselisih hingga 3 hari WIB. Periksa kedua referensi, tanggal buku, dan biaya.",
            "Bank dates may differ by up to 3 days (WIB). Check both references, the book date and the fee.") :
            t("Belum ada pasangan mutasi yang sesuai.", "No matching statement entries yet.")}</p>
          {data.suggestions.slice(0, limit).map(({ outgoingReference, incomingReference, outgoingDate, incomingDate, ...row }) => <section
            key={[row.outgoingId, row.incomingId, row.existingId].join(":")} className="space-y-2 rounded-lg border p-3"
            aria-label={outgoingReference + " → " + incomingReference}>
            <p className="font-semibold">{name(row.sourceId)} → {name(row.targetId)}</p>
            <p>{outgoingReference} → {incomingReference}</p>
            <TransferDates date={row.date} outgoingDate={outgoingDate} incomingDate={incomingDate} />
            <p className="tabular-nums">{money(row.amount)} · {t("Biaya", "Fee")} {money(row.fee)}</p>
            <p className="text-muted-foreground">{row.existingId ? t("Tautkan ke transfer ", "Link to transfer ") + row.existingId.slice(-8) :
              t("Catat transfer baru", "Record a new transfer")}</p>
            <Button variant="outline" className="min-h-11 w-full" onClick={() => setPreview({
              body: { ...row, requestId: generateId() }, references: { outgoingReference, incomingReference, outgoingDate, incomingDate },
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
    {error && <p role="alert" className="max-h-[30dvh] overflow-y-auto px-5 pb-3 text-destructive">{error}</p>}
    <div className="flex flex-wrap gap-2 border-t px-4 py-3">
      {!pending && <Button className="min-h-11" variant="outline" disabled={saving || checking} onClick={() => {
        if (!preview) return back();
        setPreview(null);
        setCash(undefined);
      }}>
        {t("Kembali", "Back")}
      </Button>}
      {pending ? recovery : review ? <Button className="h-auto min-h-11 min-w-0 flex-1 whitespace-normal" disabled={saving || !online} onClick={() => save(review)}>
        {t("Konfirmasi transfer", "Confirm transfer")}
      </Button> : data && mode === "manual" && <Button className="h-auto min-h-11 min-w-0 flex-1 whitespace-normal"
        disabled={!online || !valid || saving || checking} onClick={reviewManual}>
        {checking ? t("Memeriksa kas…", "Checking cash…") : t("Tinjau transfer", "Review transfer")}
      </Button>}
    </div>
  </div>;
}
