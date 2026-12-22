import { useEffect, useRef, useState, type FormEvent } from "react";
import { useLocale } from "next-intl";
import Link from "next/link";
import { ArrowLeftRight, Landmark, Plus } from "lucide-react";
import { toast } from "sonner";
import { useAuth } from "@/components/auth-provider";
import { useSync } from "@/components/sync-provider";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { authService } from "@/lib/auth";
import { checkSubmission, clearSubmission, retainSubmission } from "@/lib/submission-recovery";
import { SubmissionActions } from "@/components/submission-actions";
import { generateId } from "@/lib/id";
import { jakartaDay } from "@/lib/jakarta-date";
import { exactMinorUnits, formatMoney, reportUnits, toMinorUnits, type MinorAmount } from "@/lib/money";
import { AccountCorrection, CorrectionHistory, correctionEndpoint, readCorrection,
  type CorrectionAttempt, type CorrectionRecord, type Selection } from "./account-correction";
import { InternalTransfers, readTransfer, type TransferAttempt, transferEndpoint } from "./internal-transfers";
import { cashWarning } from "./transfer-fields";
import { CashCount } from "./cash-count";
import { readCashCount } from "./cash-count-attempt";

const endpoint = "/reports/opening-balances";
type Props = { currencyCode: string; onChange: () => void; review?: "transfer" | "cash-count"; onReviewClose?: () => void };
type Entry = { kind: "cash" | "bank"; account: string; date: string; amount: number };
export type CashRow = {
  id: string; kind: string; date: string; label: string; amount: MinorAmount; balance: MinorAmount; assignable: boolean;
  correctable: boolean; linked: boolean; net: MinorAmount;
};
type Ledger = { balance: MinorAmount; entries: CashRow[] };
type Assign = (row: CashRow, cashAccountId: string) => void;
type Account = Entry & {
  id: string; version: number; currencyMinorUnit: number;
  history: (Entry & { reason: string | null; actorName: string; createdAt: string; version: number })[];
  statement?: { balance: MinorAmount; unmatched: number; count: number };
  book?: Ledger;
};
export type Book = {
  currencyCode: string; currencyMinorUnit: number; catalogMinorUnit: number; cash: MinorAmount; accounts: Account[];
  unassigned?: Ledger; difference?: MinorAmount; corrections?: CorrectionRecord[];
};
type Attempt = Entry & { requestId: string; currencyCode: string; id?: string; expectedVersion?: number; reason?: string };

function useCopy() {
  const id = useLocale() === "id";
  return (indonesian: string, english: string) => id ? indonesian : english;
}

function readAttempt(key: string, currency: string): Attempt | null {
  try {
    const item = JSON.parse(sessionStorage.getItem(key) ?? "null");
    return item?.requestId && item.currencyCode === currency ? item : null;
  } catch { return null; }
}

export function OpeningCash(props: Props) {
  const { role, user, business } = useAuth();
  if (role !== "owner" || !user || !business) return null;
  const key = ["opening-cash", business.id, user.id, props.currencyCode].join(":");
  return <Control key={key} storageKey={key} {...props} />;
}

function Control({ currencyCode, storageKey, onChange, review, onReviewClose }: Props & { storageKey: string }) {
  const t = useCopy();
  const { isOnline } = useSync();
  const [openingAttempt, setPending] = useState(() => readAttempt(storageKey, currencyCode));
  const correctionKey = "account-correction:" + storageKey;
  const [correctionAttempt, setPendingCorrection] = useState(() => readCorrection(correctionKey, currencyCode));
  const [correction, setCorrection] = useState<Selection | null>(null);
  const transferKey = "transfer:" + storageKey;
  const [unconfirmed, setUnconfirmed] = useState(() => readTransfer(transferKey));
  const countKey = "cash-count:" + storageKey;
  const [pendingCount, setPendingCount] = useState(() => readCashCount(countKey));
  const [selectedCash, setSelectedCash] = useState<string | null>(null);
  // A dashboard link opens only the requested attempt for this owner and currency.
  const reviewingCount = !!onReviewClose && review === "cash-count" && !!pendingCount;
  const reviewing = reviewingCount || (!!onReviewClose && review === "transfer" && !!unconfirmed);
  const [open, setOpen] = useState(reviewing);
  const pending = reviewing ? null : openingAttempt;
  const pendingCorrection = reviewing ? null : correctionAttempt;
  const countId = reviewingCount || (!pending && !pendingCorrection && !unconfirmed) ? pendingCount?.accountId ?? selectedCash : null;
  const countLabel = t("Rekonsiliasi kas fisik", "Cash count reconciliation");
  const [missingTransfer, setMissingTransfer] = useState(false);
  useEffect(() => {
    if (unconfirmed) retainSubmission(transferKey, unconfirmed, "resume");
  }, [transferKey, unconfirmed]);
  const [transfer, setTransfer] = useState(false);
  const changed = useRef(false);
  const [book, setBook] = useState<Book | null>(null);
  const [edit, setEdit] = useState<Account | "new" | null>(null);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [saving, setSaving] = useState(false);
  const sending = useRef(false);
  const title = useRef<HTMLHeadingElement>(null);
  const retry = t("Periksa penyimpanan saldo", "Check balance submission");
  const label = t("Buku kas · Saldo awal kas dan bank", "Cash book · Cash and bank opening balances");
  const loadError = t("Saldo belum dapat dimuat.", "Could not load the balances.");

  useEffect(() => {
    if (!open || pending) return;
    const abort = new AbortController();
    async function load() {
      const res = await authService.fetchWithAuth(endpoint + "?currencyCode=" + currencyCode, { signal: abort.signal });
      if (!res.ok) throw Error();
      const { data } = await res.json();
      if (data?.currencyCode !== currencyCode) throw Error();
      if (!abort.signal.aborted) setBook(data);
    }
    void load().catch(() => { if (!abort.signal.aborted) setError(loadError); });
    return () => abort.abort();
  }, [open, currencyCode, loadError, revision, pending]);

  function reload() {
    setPendingCount(readCashCount(countKey));
    setSelectedCash(null);
    setMissingTransfer(false);
    setError("");
    setBook(null);
    setEdit(null);
    setCorrection(null);
    setTransfer(false);
    setRevision(n => n + 1);
  }

  function transferPath(attempt: TransferAttempt) {
    return "transferId" in attempt ? transferEndpoint + "/" + encodeURIComponent(attempt.transferId) + "/correction" : transferEndpoint;
  }

  async function checkTransfer(discard: boolean) {
    if (!unconfirmed || sending.current || !navigator.onLine) return;
    sending.current = true;
    setSaving(true);
    setMissingTransfer(false);
    try {
      const { status } = await checkSubmission(transferPath(unconfirmed) + "/requests/" + encodeURIComponent(unconfirmed.body.requestId));
      if (status === "missing" && !discard) {
        setMissingTransfer(true);
        return;
      }
      if (status === "saved") toast.success(t("Transaksi sudah tercatat.", "Transaction already recorded."));
      if (status === "deleted") toast.info(t("Catatan tidak tersedia lagi.", "Record no longer available."));
      clearSubmission(transferKey, unconfirmed);
      setUnconfirmed(null);
      changed.current = true;
      reload();
    } catch {
      toast.error(t("Status belum dapat diperiksa. Coba lagi.", "Unable to check the status. Try again."));
    } finally { sending.current = false; setSaving(false); }
  }

  async function saveTransfer(attempt: TransferAttempt) {
    if (sending.current || !navigator.onLine) return;
    if (!retainSubmission(transferKey, attempt, unconfirmed ? "resume" : "new")) {
      const existing = readTransfer(transferKey);
      setUnconfirmed(existing);
      if (existing || unconfirmed) reload();
      if (unconfirmed && !existing) {
        changed.current = true;
        toast.info(t("Draf transfer sudah ditangani di tab lain.", "Another tab already handled this transfer draft."));
        return;
      }
      toast.error(t("Transfer belum dikirim. Periksa transaksi tertunda dan penyimpanan peramban.", "Transfer not sent. Check pending transfers and browser storage."));
      return;
    }
    sending.current = true;
    setSaving(true);
    setMissingTransfer(false);
    try {
      const path = transferPath(attempt);
      const response = await authService.fetchWithAuth(path, { method: "POST", body: JSON.stringify(attempt.body) });
      const result = await response.json().catch(() => null);
      if (response.ok && result?.data?.id) {
        const message = "transferId" in attempt
          ? attempt.body.action === "cancel" ? t("Transfer dibatalkan.", "Transfer cancelled.") : t("Transfer dikoreksi.", "Transfer corrected.")
          : attempt.body.outgoingId ? t("Mutasi transfer dicocokkan.", "Transfer matched.") : t("Transfer tercatat.", "Transfer recorded.");
        toast.success(message);
        changed.current = true;
        reload();
      } else if ([400, 403, 404, 409, 422].includes(response.status)) {
        const fallback = t("Muat ulang dan periksa rekening, mutasi serta periode terkunci.", "Reload and check accounts, bank matches and closed months.");
        setError((book && cashWarning(result, book, t)) ?? (typeof result?.message === "string" ? t(result.message, fallback) : fallback));
      } else throw Error();
      clearSubmission(transferKey, attempt);
      setUnconfirmed(null);
    } catch {
      setUnconfirmed(attempt);
    } finally { sending.current = false; setSaving(false); }
  }

  async function saveCorrection(attempt: CorrectionAttempt) {
    if (sending.current || !navigator.onLine) return;
    sending.current = true;
    setSaving(true);
    try { sessionStorage.setItem(correctionKey, JSON.stringify(attempt)); } catch { /* Retain the request in memory. */ }
    try {
      const response = await authService.fetchWithAuth(correctionEndpoint, { method: "POST", body: JSON.stringify(attempt.body) });
      const result = await response.json().catch(() => null);
      if (response.ok && result?.data?.id) {
        toast.success(t("Rekening transaksi dikoreksi.", "Transaction account corrected."));
        changed.current = true;
        reload();
      } else if ([400, 403, 404, 409, 422].includes(response.status)) {
        const fallback = t("Muat ulang dan periksa saldo, mutasi serta periode terkunci.", "Reload and check balances, statements and closed months.");
        setError(typeof result?.message === "string" ? t(result.message, fallback) : fallback);
        setCorrection(null);
      } else throw Error();
      try { sessionStorage.removeItem(correctionKey); } catch { /* Already handled in memory. */ }
      setPendingCorrection(null);
    } catch {
      setPendingCorrection(attempt);
    } finally { sending.current = false; setSaving(false); }
  }

  async function assign({ kind, id }: CashRow, cashAccountId: string) {
    if (sending.current || !navigator.onLine) return;
    sending.current = true;
    setSaving(true);
    try {
      const response = await authService.fetchWithAuth("/reports/cash-accounts/assign", {
        method: "POST", body: JSON.stringify({ kind, id, cashAccountId, requestId: generateId() }),
      });
      if (response.ok) {
        toast.success(t("Rekening transaksi tersimpan.", "Transaction account saved."));
        reload();
      } else if ([400, 403, 404, 409, 422].includes(response.status)) {
        const result = await response.json().catch(() => null);
        const message = t("Periksa rekening, transaksi dan periode terkunci.", "Check the account, transaction and closed months.");
        setError(typeof result?.message === "string" ? t(result.message, message) : message);
      } else throw Error();
    } catch {
      setError(t("Hasil penyimpanan belum diketahui. Muat ulang untuk memeriksa rekening transaksi.",
        "Save status unknown. Reload to check the transaction account."));
    } finally { sending.current = false; setSaving(false); }
  }

  async function save(body: Attempt) {
    if (sending.current || !navigator.onLine) return;
    sending.current = true;
    setSaving(true);
    try { sessionStorage.setItem(storageKey, JSON.stringify(body)); } catch { /* Retain in memory. */ }
    try {
      const res = await authService.fetchWithAuth(endpoint, { method: "POST", body: JSON.stringify(body) });
      const result = await res.json().catch(() => null);
      if (res.ok && result?.data?.id) {
        toast.success(t("Saldo awal tersimpan.", "Opening balance saved."));
        setOpen(false);
        onChange();
      } else if ([400, 403, 404, 409, 422].includes(res.status)) {
        const message = t("Periksa nama, tanggal dan periode terkunci.", "Reload and check the account name, date and closed months.");
        setError(typeof result?.message === "string" ? t(result.message, message) : message);
      } else throw Error();
      try { sessionStorage.removeItem(storageKey); } catch { /* Already handled in memory. */ }
      setPending(null);
    } catch { setPending(body); }
    finally { sending.current = false; setSaving(false); }
  }

  return <Dialog open={open} onOpenChange={value => {
    if (sending.current) return;
    if (value) {
      setUnconfirmed(readTransfer(transferKey));
      reload();
    }
    setOpen(value);
    if (!value) onReviewClose?.();
    if (!value && changed.current) {
      changed.current = false;
      onChange();
    }
  }}>
    <DialogTrigger asChild><Button variant="outline" className="h-auto min-h-11 max-w-full whitespace-normal print:hidden">
      <Landmark aria-hidden />{pending ? retry : pendingCorrection ? t("Periksa koreksi rekening", "Check account correction")
        : unconfirmed ? t("Periksa transfer", "Check transfer") : pendingCount ? t("Periksa hitungan", "Check count") : label}
    </Button></DialogTrigger>
    <DialogContent showCloseButton={!saving} className="flex max-h-[92dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-xl"
      onOpenAutoFocus={e => { e.preventDefault(); title.current?.focus(); }}>
      <DialogHeader className="border-b px-5 py-4 pr-10 text-left">
        <DialogTitle ref={title} tabIndex={-1} className="outline-none">
          {correction || pendingCorrection ? t("Koreksi rekening", "Correct account")
            : countId ? countLabel : transfer || unconfirmed ? t("Transfer antar rekening", "Internal transfer") : label}
        </DialogTitle>
        <DialogDescription>{currencyCode} · {t("Posisi hari ini (WIB)", "Current balances (WIB)")}</DialogDescription>
      </DialogHeader>
      {!isOnline && <p role="status" className="px-5 pt-3 text-sm">{t("Sambungkan internet untuk menyimpan.", "Reconnect to save.")}</p>}
      {pending ? <div className="space-y-3 overflow-y-auto p-5 text-sm">
        <p role="alert">{t("Hasil penyimpanan belum diketahui. Periksa kembali transaksi yang sama.", "Save status unknown. Retry the same request.")}</p>
        <p className="break-words">{pending.account} · {pending.date}</p>
        <Button className="min-h-11" disabled={saving || !isOnline} onClick={() => save(pending)}>{retry}</Button>
      </div> : error ? <div className="space-y-3 overflow-y-auto p-5 text-sm [overflow-wrap:anywhere]">
        <p role="alert">{error}</p><Button onClick={reload}>{t("Muat ulang", "Reload")}</Button>
      </div> : !book ? <p role="status" className="p-5 text-sm">{t("Memuat saldo…", "Loading balances…")}</p> :
        correction || pendingCorrection ? <AccountCorrection book={book} selected={correction} pending={pendingCorrection}
          saving={saving} online={isOnline} back={() => setCorrection(null)} reload={reload} save={saveCorrection} /> :
        countId ? <CashCount key={countId} accountId={countId} book={book} pending={pendingCount} storageKey={countKey}
          busy={saving} setBusy={value => { sending.current = value; setSaving(value); }} online={isOnline}
          retain={setPendingCount} back={() => setSelectedCash(null)}
          finish={(updated, message) => {
            if (updated) changed.current = true;
            if (message) { setPendingCount(null); setSelectedCash(null); setError(message); }
            else reload();
          }}
          trail={book.accounts.map(row => row.id === countId && row.book && <Transactions key={row.id} ledger={row.book} book={book} disabled />)} /> :
        transfer || unconfirmed ? <InternalTransfers book={book} pending={unconfirmed} saving={saving} online={isOnline}
          missing={missingTransfer} recovery={unconfirmed && <SubmissionActions
            label={t("Periksa transfer", "Check transfer")} missing={missingTransfer} disabled={saving || !isOnline}
            check={checkTransfer} resend={() => saveTransfer(unconfirmed)} />}
          back={() => setTransfer(false)} save={saveTransfer} /> :
        edit ? <Editor book={book} entry={edit === "new" ? null : edit} back={() => setEdit(null)}
          save={save} saving={saving} online={isOnline} /> :
          <Accounts book={book} edit={setEdit} assign={assign} correct={setCorrection} saving={saving} online={isOnline} reload={reload}
            count={setSelectedCash} transfer={() => setTransfer(true)} />}
    </DialogContent>
  </Dialog>;
}

function Accounts({ book, edit, assign, correct, saving, online, reload, transfer, count }: {
  book: Book; edit: (account: Account | "new") => void; assign: Assign; saving: boolean; online: boolean; reload: () => void;
  correct: (selection: Selection) => void;
  transfer: () => void;
  count: (accountId: string) => void;
}) {
  const t = useCopy();
  const dates = new Intl.DateTimeFormat(useLocale(), { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Jakarta" });
  const money = (value: MinorAmount, digits = book.currencyMinorUnit) => formatMoney(value, book.currencyCode, digits);
  const label = (kind: Entry["kind"]) => kind === "bank" ? t("Bank", "Bank") : t("Kas", "Cash");
  const difference = BigInt(book.difference ?? 0);
  const bookTotal = (BigInt(book.cash) - difference).toString();
  return <div className="min-h-0 space-y-4 overflow-y-auto p-5 text-sm">
    <div className="space-y-2 rounded-lg bg-muted/60 p-4">
      <p>{t("Saldo buku kas dan bank", "Cash and bank book total")}</p>
      <p className="break-all text-xl font-semibold tabular-nums">{money(bookTotal)}</p>
      {difference !== BigInt(0) && <p role="alert" className="break-words font-medium text-amber-800 dark:text-amber-300">
        {t("Selisih Neraca − buku", "Balance sheet minus book")} · {money(difference.toString())}
      </p>}
      <Compare label={t("Total kas dan bank aktual", "Actual cash and bank total")} expected={bookTotal} book={book} />
    </div>
    <p className="text-muted-foreground">{t("Perbandingan ini tidak mengubah pembukuan.", "These comparisons leave the books unchanged.")}</p>
    <div className="flex flex-wrap gap-2">
      <Button className="min-h-11 flex-1" disabled={saving} onClick={() => edit("new")}><Plus aria-hidden />{t("Tambah saldo awal", "Add opening balance")}</Button>
      <Button className="min-h-11" variant="outline" disabled={saving || !online} onClick={reload}>{t("Muat ulang", "Reload")}</Button>
      <Button className="h-auto min-h-11 w-full whitespace-normal" variant="outline" disabled={saving || !online || book.accounts.length < 2}
        onClick={transfer}><ArrowLeftRight aria-hidden />{t("Transfer antar rekening", "Internal transfer")}</Button>
      {book.accounts.length < 2 && <p className="text-xs text-muted-foreground">
        {t("Tambahkan dua rekening dalam mata uang yang sama untuk mencatat transfer.", "Add two accounts in the same currency to record a transfer.")}
      </p>}
    </div>
    {!!book.corrections?.length && <CorrectionHistory rows={book.corrections} currencyCode={book.currencyCode} />}
    {book.unassigned && book.unassigned.entries.length > 0 && <section
      aria-label={t("Belum punya rekening", "Unassigned transactions")} className="rounded-lg border border-amber-400/60 p-4">
      <div className="flex flex-wrap justify-between gap-x-2 font-semibold">
        <h3>{t("Belum punya rekening", "Unassigned transactions")}</h3>
        <span className="break-all tabular-nums">{money(book.unassigned.balance)}</span>
      </div>
      <p className="mt-1 text-xs text-muted-foreground">{t("Transaksi ini sudah termasuk dalam total buku. Pemetaan hanya mengubah saldo per rekening.",
        "These entries already count toward the book total. Assigning them only changes individual account balances.")}</p>
      <Transactions ledger={book.unassigned} book={book} assign={assign} disabled={saving || !online} />
    </section>}
    {book.accounts.map(row => <section key={row.id} aria-label={row.account} className="space-y-3 rounded-lg border p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0"><h3 className="break-words font-semibold">{row.account}</h3>
          <p className="text-xs text-muted-foreground">{label(row.kind)} · {row.date}</p>
        </div>
        <Button variant="outline" className="min-h-11" disabled={saving} onClick={() => edit(row)}>{t("Koreksi", "Correct")}</Button>
      </div>
      {row.book && <div className="space-y-0.5">
        <p className="text-xs text-muted-foreground">{t("Saldo buku rekening", "Account book balance")}</p>
        <p className="break-all text-xl font-semibold tabular-nums">{money(row.book.balance)}</p>
      </div>}
      <p className="break-words">{t("Saldo awal", "Opening balance")} · <b>{money(row.amount, row.currencyMinorUnit)}</b></p>
      {row.book && <Transactions ledger={row.book} book={book} disabled={saving || !online}
        correct={entry => correct({ row: entry, sourceId: row.id })} />}
      {row.kind === "bank" && (row.statement ? <div className="space-y-2 border-t pt-3">
        <p className="break-words">{t("Mutasi neto", "Net movement")} · {money((BigInt(row.statement.balance) -
          reportUnits(row.amount, row.currencyMinorUnit, book.currencyMinorUnit)).toString())}</p>
        <p className="break-words">{t("Saldo menurut mutasi", "Statement balance")} · <b>{money(row.statement.balance)}</b></p>
        {row.book && <StatementDifference book={book} statement={row.statement.balance} balance={row.book.balance} />}
        <p className="text-xs text-muted-foreground">{t(`${row.statement.count} mutasi diimpor sejak tanggal awal, ${row.statement.unmatched} belum dicocokkan.`,
          `${row.statement.count} imported entries since the opening date, ${row.statement.unmatched} unmatched.`)}</p>
        <Compare label={t("Saldo rekening aktual", "Actual bank balance")} expected={row.statement.balance} book={book} />
        <Button asChild variant="outline" className="min-h-11 w-full">
          <Link href={{ pathname: "/dashboard/payments/reconciliation",
            query: { accountId: row.id, from: row.date, to: jakartaDay.format(new Date()) } }}>
            {t("Telusuri mutasi", "Review entries")}
          </Link>
        </Button>
      </div> : <p>{t("Mutasi belum tersedia.", "No imported statement available.")}</p>)}
      {row.kind === "cash" && row.book && <>
        <Compare label={t("Kas aktual", "Actual cash")} expected={row.book.balance} book={book} />
        <Button variant="outline" className="min-h-11 w-full" disabled={saving || !online} onClick={() => count(row.id)}>
          {t("Rekonsiliasi kas fisik", "Cash count reconciliation")}
        </Button>
      </>}
      {row.history.length > 0 && <details>
        <summary className="cursor-pointer py-3 font-medium">{t("Riwayat saldo", "Balance history")}</summary>
        <ol className="divide-y">{row.history.map(item => <li key={item.version} className="space-y-1 break-words py-2">
          <p>{item.account} · {label(item.kind)} · {money(item.amount, row.currencyMinorUnit)}</p>
          <p>{t("Berlaku", "Effective")} {item.date}</p>
          <p>{item.reason || t("Saldo awal dicatat", "Opening balance recorded")}</p>
          <p className="text-xs text-muted-foreground">{item.actorName} · {dates.format(new Date(item.createdAt))} WIB</p>
        </li>)}</ol>
      </details>}
    </section>)}
  </div>;
}

function StatementDifference({ book, statement, balance }: { book: Book; statement: MinorAmount; balance: MinorAmount }) {
  const t = useCopy();
  const diff = BigInt(statement) - BigInt(balance);
  return <p className={diff === BigInt(0) ? "text-muted-foreground" : "break-words text-amber-800 dark:text-amber-300"}>
    {t("Selisih mutasi − buku", "Statement minus book")} · <b className="tabular-nums">
      {diff > 0 ? "+" : ""}{formatMoney(diff.toString(), book.currencyCode, book.currencyMinorUnit)}
    </b>
  </p>;
}

function Transactions({ ledger, book, assign, correct, disabled }: {
  ledger: Ledger; book: Book; assign?: Assign; correct?: (row: CashRow) => void; disabled?: boolean;
}) {
  const t = useCopy();
  const [open, setOpen] = useState(false);
  const [limit, setLimit] = useState(20);
  const money = (value: MinorAmount) => formatMoney(value, book.currencyCode, book.currencyMinorUnit);
  if (!ledger.entries.length) return <p className="text-muted-foreground">{t("Belum ada transaksi.", "No transactions yet.")}</p>;
  return <details className="border-t" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer py-3 font-medium">
      {t("Riwayat transaksi", "Transaction history")} ({ledger.entries.length})
    </summary>
    {open && <ol className="divide-y">
      {ledger.entries.slice(0, limit).map(row => <li key={row.kind + ":" + row.id} className="space-y-1 py-3 [overflow-wrap:anywhere]">
        <div className="flex flex-wrap justify-between gap-x-2 font-medium">
          <span>{row.kind === "posRefund" && t("Retur kasir · ", "POS refund · ")}
            {row.kind === "cashCount" ? t("Penyesuaian kas · ", "Cash adjustment · ") + row.id.slice(-8).toUpperCase() : row.label}</span>
          <span className={BigInt(row.amount) > 0 ? "tabular-nums text-emerald-700 dark:text-emerald-400" : "tabular-nums"}>
            {BigInt(row.amount) > 0 ? "+" : ""}{money(row.amount)}
          </span>
        </div>
        <div className="flex flex-wrap justify-between gap-x-2 text-xs tabular-nums text-muted-foreground">
          <time dateTime={row.date}>{row.date} WIB</time>
          <span>{t("Saldo setelahnya", "Balance after")} {money(row.balance)}</span>
        </div>
        {assign && row.assignable && <AssignAccount row={row} book={book} assign={assign} disabled={disabled} />}
        {correct && row.linked ? <p className="pt-1 text-xs text-muted-foreground">
          {t("Lepas pencocokan mutasi bank sebelum mengoreksi rekening.", "Unmatch the bank statement before correcting the account.")}
        </p> : correct && row.correctable && <Button className="min-h-11" variant="outline" disabled={disabled} onClick={() => correct(row)}>
          {t("Koreksi rekening", "Correct account")}
        </Button>}
      </li>)}
    </ol>}
    {limit < ledger.entries.length && <Button className="min-h-11 w-full" variant="outline" onClick={() => setLimit(n => n + 20)}>
      {t("Lihat lebih banyak", "Show more")}
    </Button>}
  </details>;
}

function AssignAccount({ row, book, assign, disabled }: { row: CashRow; book: Book; assign: Assign; disabled?: boolean }) {
  const t = useCopy();
  const [account, setAccount] = useState("");
  const available = book.accounts.filter(a => a.date <= row.date);
  if (!available.length) return <p className="text-xs text-muted-foreground">
    {t("Tambahkan rekening yang berlaku pada tanggal transaksi.", "Add an account effective by the transaction date.")}
  </p>;
  return <div className="flex flex-wrap gap-2 pt-1">
    <select className="h-11 min-w-0 max-w-full flex-[1_1_9rem] rounded-md border bg-background px-2 text-base"
      value={account} disabled={disabled} onChange={e => setAccount(e.target.value)}
      aria-label={t("Rekening untuk ", "Account for ") + row.label}>
      <option value="">{t("Pilih rekening", "Choose account")}</option>
      {available.map(option => <option key={option.id} value={option.id}>
        {option.kind === "bank" ? "Bank" : t("Kas", "Cash")} · {option.account}
      </option>)}
    </select>
    <Button className="min-h-11 flex-auto" disabled={!account || disabled} onClick={() => assign(row, account)}>
      {t("Tetapkan rekening", "Assign account")}
    </Button>
  </div>;
}

function Compare({ label, expected, book }: { label: string; expected: MinorAmount; book: Book }) {
  const t = useCopy();
  const [value, setValue] = useState("");
  const input = value.trim().replace(",", ".");
  const parsed = exactMinorUnits(input.replace(/^-/, ""), book.currencyMinorUnit);
  const diff = parsed === null ? null : BigInt((input.startsWith("-") ? "-" : "") + parsed) - BigInt(expected);
  return <div className="space-y-1">
    <label className="block space-y-1">{label}
      <Input type="text" inputMode="decimal" maxLength={40} value={value} onChange={e => setValue(e.target.value)}
        aria-invalid={!!value && diff === null} className="h-11 bg-background" placeholder="0" />
    </label>
    {value && <p role="status" className="break-words font-medium">
      {diff === null ? t("Periksa nominal.", "Check the amount.") : diff === BigInt(0) ? t("Saldo cocok", "Balances match") :
        t("Selisih aktual", "Actual difference") + " " + formatMoney(diff.toString(), book.currencyCode, book.currencyMinorUnit)}
    </p>}
  </div>;
}

function Editor({ book, entry, save, back, saving, online }: {
  book: Book; entry: Account | null; save: (body: Attempt) => void; back: () => void; saving: boolean; online: boolean;
}) {
  const t = useCopy();
  const today = jakartaDay.format(new Date());
  const digits = entry?.currencyMinorUnit ?? book.catalogMinorUnit;
  const [kind, setKind] = useState<Entry["kind"]>(entry?.kind ?? "cash");
  const [account, setAccount] = useState(entry?.account ?? "");
  const [date, setDate] = useState(entry?.date ?? today);
  const [reason, setReason] = useState("");
  const [value, setValue] = useState(() => {
    if (!entry) return "";
    const raw = String(entry.amount).padStart(digits + 1, "0");
    return digits ? raw.slice(0, -digits) + "." + raw.slice(-digits) : raw;
  });
  const amount = toMinorUnits(value.trim().replace(",", "."), digits);
  const validAmount = Number.isSafeInteger(amount);
  const validDate = /^[1-9]\d{3}-\d\d-\d\d$/.test(date) && date <= today;
  const changed = !entry || entry.account !== account.trim() || entry.date !== date || entry.amount !== amount || entry.kind !== kind;
  const valid = online && !saving && validAmount && validDate && !!account.trim() && (!entry || !!reason.trim()) && changed;
  function submit(event: FormEvent) {
    event.preventDefault();
    if (valid) save({
      requestId: generateId(), currencyCode: book.currencyCode, kind, account: account.trim(), date, amount,
      ...(entry && { id: entry.id, expectedVersion: entry.version, reason: reason.trim() }),
    });
  }

  return <form className="flex min-h-0 flex-col" onSubmit={submit}>
    <fieldset disabled={saving} className="min-h-0 min-w-0 space-y-3 overflow-y-auto p-5 text-sm">
      <p className="text-muted-foreground">{t("Gunakan saldo sebelum transaksi pertama pada tanggal ini. Hindari memasukkan uang yang sudah dibukukan.",
        "Use the balance before the first transaction on this date. Exclude money already recorded in BillKu.")}</p>
      <label className="block space-y-1 font-medium">{t("Jenis akun", "Account type")}
        <select className="block h-11 w-full rounded-md border bg-background px-3 text-base" value={kind}
          onChange={event => setKind(event.target.value === "bank" ? "bank" : "cash")}>
          <option value="cash">{t("Kas", "Cash")}</option><option value="bank">Bank</option>
        </select>
      </label>
      <label className="block space-y-1 font-medium">{t("Nama kas atau rekening", "Cash or bank account name")}
        <Input className="h-11" maxLength={80} value={account} required onChange={event => setAccount(event.target.value)} />
      </label>
      {kind === "bank" && <p className="text-xs text-muted-foreground">
        {t("Gunakan nama yang sama dengan saat mengimpor mutasi bank.", "Use the account name from your bank statement import.")}
      </p>}
      <label className="block space-y-1 font-medium">{t("Tanggal awal (WIB)", "Opening date (WIB)")}
        <Input type="date" className="h-11" required value={date} max={today} aria-invalid={!validDate}
          onChange={event => setDate(event.target.value)} />
      </label>
      {!validDate && <p role="alert">{t("Pilih tanggal hari ini atau sebelumnya.", "Choose today or an earlier date.")}</p>}
      <label className="block space-y-1 font-medium">{t("Nominal saldo awal", "Opening amount")} ({book.currencyCode})
        <Input className="h-11" inputMode="decimal" required value={value} maxLength={40} aria-invalid={!!value && !validAmount}
          onChange={event => setValue(event.target.value)} placeholder={digits ? "0." + "0".repeat(digits) : "0"} />
      </label>
      {value && !validAmount && <p role="alert">{t(`Gunakan angka mulai 0 dengan maksimal ${digits} desimal, tanpa pemisah ribuan.`,
        `Use a nonnegative amount with up to ${digits} decimal places and no thousands separators.`)}</p>}
      {entry && <label className="block space-y-1 font-medium">{t("Alasan koreksi", "Reason for correction")}
        <Textarea value={reason} required maxLength={500} rows={2} onChange={event => setReason(event.target.value)} />
      </label>}
      {validAmount && <p role="status" className="break-words rounded-md bg-muted p-3 tabular-nums">
        {entry && <>{formatMoney(entry.amount, book.currencyCode, digits)} → </>}
        <b>{formatMoney(amount, book.currencyCode, digits)}</b>
      </p>}
    </fieldset>
    <div className="flex flex-wrap items-center gap-2 border-t px-4 py-3">
      <Button type="button" variant="outline" className="min-h-11" disabled={saving} onClick={back}>{t("Batal", "Cancel")}</Button>
      <Button type="submit" className="min-h-11 flex-1" disabled={!valid}>
        {entry ? t("Simpan koreksi", "Save correction") : t("Simpan saldo", "Save balance")}
      </Button>
    </div>
  </form>;
}
