import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useLocale } from "next-intl";
import { toast } from "sonner";
import { SubmissionActions } from "@/components/submission-actions";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { authService } from "@/lib/auth";
import { generateId } from "@/lib/id";
import { jakartaDay } from "@/lib/jakarta-date";
import { formatMoney, toMinorUnits, type MinorAmount } from "@/lib/money";
import { checkSubmission, clearSubmission, retainSubmission } from "@/lib/submission-recovery";
import { cashCountPath, cashPosition, countAttempt, countPreview, type CashPosition, type CountAttempt } from "./cash-count-attempt";
import type { Book } from "./opening-cash";

type Action = CountAttempt["body"]["action"];
type Props = {
  accountId: string; book: Book; storageKey: string; pending: CountAttempt | null; trail: ReactNode;
  online: boolean; busy: boolean; setBusy: (value: boolean) => void;
  retain: (attempt: CountAttempt | null) => void; back: () => void;
  finish: (changed: boolean, error?: string) => void;
};

export function CashCount({ accountId, book, storageKey, pending, trail, online, busy, setBusy, retain, back, finish }: Props) {
  const locale = useLocale();
  const t = (id: string, en: string) => locale === "id" ? id : en;
  const dates = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Jakarta" });
  const time = (value: string) => dates.format(new Date(value)) + " WIB";
  const [position, setPosition] = useState<CashPosition | null>(null);
  const [error, setError] = useState("");
  const [action, setAction] = useState<Action>("count");
  const [value, setValue] = useState("");
  const [reason, setReason] = useState("");
  const [preview, setPreview] = useState<CountAttempt | null>(null);
  const [missing, setMissing] = useState(false);
  const lock = useRef(false);
  const review = pending ?? preview;
  const snapshot = review ?? position;
  const path = cashCountPath(accountId);
  const { currencyCode, catalogMinorUnit: digits } = book;
  const today = jakartaDay.format(new Date());
  const money = (amount: MinorAmount) => formatMoney(amount, currencyCode, review?.currencyMinorUnit ?? digits);
  const signed = (amount: MinorAmount) => (BigInt(amount) > 0 ? "+" : "") + money(amount);
  const actual = toMinorUnits(value.trim().replace(",", "."), digits);
  const latest = position?.history[0];
  const valid = action === "cancel" || (Number.isSafeInteger(actual) && (action !== "correct" || String(actual) !== String(latest?.actual)));
  const labels = {
    count: t("Hitungan kas", "Cash count"), correct: t("Koreksi hitungan", "Correct count"),
    cancel: t("Batalkan hitungan", "Cancel count"),
  };
  const unavailable = t("Data kas belum dapat dimuat. Buka kembali Buku Kas.", "Cash details unavailable. Reopen the Cash book.");
  const fallback = t("Muat ulang dan periksa saldo, sif aktif, serta periode terkunci.",
    "Reload and check balances, open shifts and closed periods.");
  const rejection = (message: unknown) => typeof message === "string" ? t(message, fallback) : fallback;

  useEffect(() => {
    if (pending) return;
    const controller = new AbortController();
    async function load() {
      const response = await authService.fetchWithAuth(path, { cache: "no-store", signal: controller.signal });
      const result = await response.json();
      if (controller.signal.aborted) return;
      if (!response.ok) return setError(locale === "id" && typeof result?.message === "string" ? result.message : fallback);
      const row = cashPosition.parse(result.data);
      if (row.id !== accountId || row.currencyCode !== currencyCode || row.currencyMinorUnit !== digits) throw Error();
      setPosition(row);
    }
    void load().catch(() => { if (!controller.signal.aborted) setError(unavailable); });
    return () => controller.abort();
  }, [accountId, currencyCode, digits, fallback, locale, path, pending, unavailable]);

  function edit(next: Action) {
    setError("");
    setAction(next);
    setPreview(null);
    setReason("");
    const raw = String(latest?.actual ?? 0).padStart(digits + 1, "0");
    setValue(next !== "correct" ? "" : digits ? raw.slice(0, -digits) + "." + raw.slice(-digits) : raw);
  }

  async function run(task: "review" | "save" | "check" | "discard") {
    if (lock.current || !online || !navigator.onLine || busy) return;
    lock.current = true;
    setBusy(true);
    setMissing(false);
    setError("");
    try {
      if (task === "review") {
        if (!position || !valid || (action !== "count" && (!position.canChange || !latest))) return;
        const query = { action, ...(action !== "cancel" && { actual }), ...(action !== "count" && { priorId: latest?.id }) };
        const response = await authService.fetchWithAuth(path + "/preview", {
          method: "POST", body: JSON.stringify(query), signal: AbortSignal.timeout(20000),
        });
        const result = await response.json();
        if (!response.ok) return setError(rejection(result?.message));
        const { id, reviewVersion, ...data } = countPreview.parse(result.data);
        if (id !== accountId || data.currencyCode !== currencyCode || data.currencyMinorUnit !== digits ||
            BigInt(data.after) - BigInt(data.book) !== BigInt(data.delta) ||
            (action !== "cancel" && (BigInt(data.after) !== BigInt(actual) || BigInt(data.expectedAfter) !== BigInt(actual)))) throw Error();
        setPreview({ ...data, accountId, date: today, body: { ...query, reviewVersion, reason: "", requestId: generateId() } });
        return;
      }
      if (task === "check" || task === "discard") {
        if (!pending) return;
        const { status } = await checkSubmission(path + "/requests/" + pending.body.requestId);
        if (status === "missing" && task !== "discard") return setMissing(true);
        if (status === "deleted") throw Error();
        clearSubmission(storageKey, pending);
        if (status === "saved") toast.success(t("Hitungan sudah tercatat.", "Count already recorded."));
        return finish(status === "saved");
      }
      if (!review || (pending && !missing) || (!pending && !reason.trim())) return;
      const item = pending ?? countAttempt.parse({ ...review, body: { ...review.body, reason: reason.trim() } });
      if (!retainSubmission(storageKey, item, pending ? "resume" : "new")) {
        return setError(t("Periksa tab lain dan izin penyimpanan peramban.", "Check other tabs and browser storage permissions."));
      }
      try {
        const response = await authService.fetchWithAuth(path, {
          method: "POST", body: JSON.stringify(item.body), signal: AbortSignal.timeout(30000),
        });
        const result = await response.json().catch(() => null);
        if ([400, 403, 404, 409, 422].includes(response.status)) {
          clearSubmission(storageKey, item);
          return finish(false, rejection(result?.message));
        }
        if (!response.ok || !result?.data?.id) throw Error();
        clearSubmission(storageKey, item);
        toast.success(t("Rekonsiliasi kas tersimpan.", "Cash reconciliation saved."));
        finish(true);
      } catch { retain(item); }
    } catch {
      setError(t("Pemeriksaan belum berhasil. Coba lagi.", "Could not verify the count. Try again."));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!pending) void run(review ? "save" : "review");
  }
  const line = (label: string, amount: string, total = false) =>
    <div className={"flex flex-wrap justify-between gap-x-2" + (total ? " border-t pt-2 font-semibold" : "")}>
    <dt>{label}</dt><dd className="font-medium tabular-nums">{amount}</dd>
  </div>;
  return <form className="flex min-h-0 min-w-0 flex-col text-sm [overflow-wrap:anywhere]" onSubmit={submit}>
    <div key={review ? "review" : action} className="min-h-0 space-y-4 overflow-y-auto p-5">
      {pending && <p role="alert" className="font-medium">{missing ?
        t("Hitungan belum ditemukan. Periksa rincian sebelum mengirim ulang.", "Count not found. Review before resending.") :
        t("Hasil penyimpanan belum diketahui. Periksa hitungan sebelum melanjutkan.", "Save status unknown. Check the count before continuing.")}</p>}
      {!snapshot && !error && <p role="status">{t("Memuat kas…", "Loading cash…")}</p>}
      {snapshot && <>
        <div>
          <h3 className="font-semibold">{snapshot.account} · {labels[review?.body.action ?? action]}</h3>
          <p className="text-xs text-muted-foreground">{review?.date ?? today} WIB</p>
        </div>
        <dl className="space-y-2 rounded-lg bg-muted/60 p-3">
          {line(t("Saldo buku", "Book balance"), money(snapshot.book))}
          {line(t("Kas tersedia", "Cash available"), money(snapshot.expected))}
          {review && <>
            {review.body.actual != null && line(t("Kas fisik", "Counted cash"), money(review.body.actual))}
            {line(t("Penyesuaian buku", "Book adjustment"), signed(review.delta))}
            {line(t("Saldo setelahnya (buku)", "New book balance"), money(review.after), true)}
            {line(t("Kas tersedia setelahnya", "New available cash"), money(review.expectedAfter))}
          </>}
        </dl>
        {!review && position?.lastShift && <p className="text-xs text-muted-foreground">
          {t("Tutup sif terakhir", "Last shift close")} · {time(position.lastShift.closedAt)} · {money(position.lastShift.closingCash)}
        </p>}
        <p>{(review?.body.action ?? action) === "cancel" ?
          t("Pembatalan membalik penyesuaian hitungan terakhir beserta koreksinya. Riwayat tetap tersimpan.",
            "This reverses the last count and its corrections. The history is retained.") :
          t("Hitung uang yang ada sekarang. BillKu menyesuaikan saldo buku dan kas tersedia hari ini. Selisih dicatat terpisah dari penjualan dan biaya.",
            "Count the cash on hand now. BillKu updates today’s book balance and available cash. Differences are recorded separately from sales and expenses.")}</p>
      </>}
      {review ? pending ? <p>{t("Alasan", "Reason")} · {pending.body.reason}</p> :
        <label className="block space-y-1 font-medium">{t("Alasan", "Reason")}
          <Textarea required maxLength={500} rows={2} value={reason} disabled={busy} onChange={e => setReason(e.target.value)} />
        </label> : position && <>
        {action !== "cancel" && <label className="block space-y-1 font-medium">{t("Kas fisik sekarang", "Cash counted now")} ({currencyCode})
          <Input required inputMode="decimal" maxLength={40} className="h-11" value={value} disabled={busy}
            aria-invalid={!!value && !Number.isSafeInteger(actual)} onChange={e => { setValue(e.target.value); setError(""); }} />
        </label>}
        {value && !Number.isSafeInteger(actual) && <p role="alert">{t(
          "Gunakan angka mulai 0, maksimal " + digits + " desimal tanpa pemisah ribuan.",
          "Enter a nonnegative amount with up to " + digits + " decimals and no thousands separators.")}</p>}
        {action === "correct" && String(actual) === String(latest?.actual) && <p className="text-xs text-muted-foreground">
          {t("Masukkan hasil hitung yang benar untuk meninjau koreksi.", "Enter the corrected amount to review the change.")}
        </p>}
        {action === "count" && position.canChange && latest && <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" disabled={busy} onClick={() => edit("correct")}>{labels.correct}</Button>
          <Button type="button" variant="ghost" disabled={busy} onClick={() => edit("cancel")}>{labels.cancel}</Button>
        </div>}
        {trail}
        {!!position.history.length && <details className="border-t">
          <summary className="cursor-pointer py-3 font-medium">{t("Riwayat hitungan", "Count history")} ({position.history.length})</summary>
          <ol className="divide-y">{position.history.map(row => <li key={row.id} className="space-y-1 py-3">
            <p className="font-medium">{row.action === "count" ? labels.count : row.action === "cancel" ?
              t("Dibatalkan", "Cancelled") : t("Dikoreksi", "Corrected")} · {signed(row.delta)}</p>
            <p className="tabular-nums">{money(row.before)} → {money(row.after)}</p>
            <p>{row.reason}</p><p className="text-xs text-muted-foreground">{row.actorName} · {time(row.createdAt)}</p>
          </li>)}</ol>
        </details>}
      </>}
    </div>
    {error && <p role="alert" className="px-5 pb-3 text-destructive">{error}</p>}
    <div className="flex flex-wrap gap-2 border-t px-4 py-3">
      {pending ? <SubmissionActions disabled={busy || !online} label={t("Periksa hitungan", "Check count")} missing={missing}
        check={discard => run(discard ? "discard" : "check")} resend={() => run("save")} /> : <>
        <Button type="button" variant="outline" className="min-h-11" disabled={busy} onClick={() => {
          if (preview) setPreview(null);
          else if (action !== "count") edit("count");
          else back();
          setError("");
        }}>{t("Kembali", "Back")}</Button>
        {position && <Button type="submit" variant={review && action === "cancel" ? "destructive" : "default"}
          className="h-auto min-h-11 min-w-0 flex-1 whitespace-normal" disabled={busy || !online || (review ? !reason.trim() : !valid)}>
          {review ? action === "count" ? t("Simpan hitungan", "Save count") : action === "correct" ?
            t("Simpan koreksi", "Save correction") : t("Ya, batalkan hitungan", "Yes, cancel count") :
            action === "count" ? t("Tinjau hitungan", "Review count") : action === "correct" ?
              t("Tinjau koreksi", "Review correction") : t("Tinjau pembatalan", "Review cancellation")}
        </Button>}
      </>}
    </div>
  </form>;
}
