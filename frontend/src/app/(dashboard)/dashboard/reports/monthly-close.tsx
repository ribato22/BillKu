"use client";

import { Suspense, useEffect, useRef, useState, type ReactNode } from "react";
import { BookLock, Download } from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useAuth } from "@/components/auth-provider";
import { useSync } from "@/components/sync-provider";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { authService } from "@/lib/auth";
import { getBusinessDb, withBusinessLock } from "@/lib/db";
import { readCostHolds, useCostHolds } from "../products/use-cost-holds";
import { generateId } from "@/lib/id";
import { clearSubmission, retainSubmission } from "@/lib/submission-recovery";
import { jakartaDay } from "@/lib/jakarta-date";
import { formatMoney, type MinorAmount } from "@/lib/money";
import { checkClosing, closingEndpoint as endpoint, readClosing, type ClosingReference } from "./closing-attempt";
import { throughMonth, useReview } from "../transaction-review/use-review";
import { MonthFigures, type CurrencyReport } from "./monthly-figures";
import { LegacyReceipts } from "./pos-summary";
import { ClosingQris, type QrisSnapshot } from "../payments/reconciliation/qris-pending";
import { ClosingChecks, reviewCash, type CashCount, type ClosingCheck } from "./closing-checks";

type Action = ClosingReference["action"];
interface Attempt extends ClosingReference {
  expectedVersion: string; acknowledgeWarnings: boolean;
  cashCounts?: CashCount[];
  bankBalances?: CashCount[];
}
const warningKeys = ["missingCostCount", "draftCount", "unmatchedCount"] as const;
type Cashier = { cashierId: string; cashierName: string; currencyCode: string | null; currencyMinorUnit: number | null };
interface ShiftChecks {
  openCount: number; carryoverCount: number; closedCount: number; unresolvedCount: number;
  summaries: (Cashier & {
    closedCount: number; unresolvedCount: number;
    openingDifference: MinorAmount; absoluteOpeningDifference: MinorAmount;
    difference: MinorAmount; absoluteDifference: MinorAmount;
  })[];
  exceptions: (Cashier & {
    sessionId: string; openedAt: string; closedAt: string | null; status: "open" | "carryover" | "unresolved" | "approved";
    openingDifference: MinorAmount | null; openingReason: string | null; difference: MinorAmount | null; reason: string | null;
    reviewer?: string; reviewReason?: string; reviewedAt?: string;
  })[];
}

function shiftsBlockClose(shifts?: ShiftChecks) {
  return !!shifts && (shifts.openCount > 0 || shifts.unresolvedCount > 0);
}

interface Snapshot extends QrisSnapshot {
  shifts?: ShiftChecks;
  legacyPosCount?: number;
  month: string; reports: CurrencyReport[]; createdAt: string; actorName: string;
  checks?: ClosingCheck[]; acknowledged?: boolean; missingCostCount?: number; draftCount?: number; unmatchedCount?: number;
}
interface Preview extends QrisSnapshot {
  shifts?: ShiftChecks;
  legacyPosCount?: number;
  month: string; reports: CurrencyReport[]; version: string; closedThrough: string | null;
  canClose: boolean; canReopen: boolean; missingCostCount: number; draftCount: number; unmatchedCount: number;
  pendingGatewayCount?: number; checks?: ClosingCheck[]; reviewRequired?: boolean;
  history: { id: string; month: string; action: Action; actorName: string; reason: string | null; createdAt: string }[];
}

function monthOffset(value: string, offset: number) {
  const [year, month] = value.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1 + offset, 1)).toISOString().slice(0, 7);
}

export function MonthlyClose({ initialMonth }: { initialMonth?: string }) {
  const { role, business, user } = useAuth();
  if (role !== "owner" || !business || !user) return null;
  const key = ["monthly-close", business.id, user.id].join(":");
  return <Suspense><MonthControl key={key} storageKey={key} initialMonth={initialMonth} /></Suspense>;
}

function MonthControl({ storageKey, initialMonth }: { storageKey: string; initialMonth?: string }) {
  const t = useTranslations("monthlyClose"), common = useTranslations("common");
  const locale = useLocale();
  const { isOnline } = useSync();
  const current = jakartaDay.format(new Date()).slice(0, 7);
  const [month, setMonth] = useState(() => initialMonth || monthOffset(current, -1));
  const [pending, setPending] = useState(() => readClosing(storageKey));
  const reviewing = useSearchParams().get("review") === "month";
  const [open, setOpen] = useState(!!pending && reviewing);
  const [archive, setArchive] = useState("");
  const [status, setStatus] = useState<"unknown" | "missing" | "failed">("unknown");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [revision, setRevision] = useState(0);
  const sending = useRef(false);
  const title = useRef<HTMLHeadingElement>(null);
  const valid = /^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(month) && month <= current;

  useEffect(() => {
    const previous = readClosing(storageKey);
    if (previous) retainSubmission(storageKey, previous, "resume");
    function syncPending(event: StorageEvent) {
      if (sending.current || (event.key !== null && event.key !== storageKey)) return;
      setPending(readClosing(storageKey));
      setStatus("unknown");
      setError("");
      setNotice("");
      setArchive("");
      setRevision(n => n + 1);
    }
    window.addEventListener("storage", syncPending);
    return () => window.removeEventListener("storage", syncPending);
  }, [storageKey]);

  function select(next: string) {
    setNotice("");
    setError("");
    setMonth(next);
  }

  function finish(ref: ClosingReference) {
    clearSubmission(storageKey, ref);
    setPending(readClosing(storageKey));
    setStatus("unknown");
    setMonth(ref.month);
    setRevision(n => n + 1);
  }

  async function check() {
    if (!pending || !navigator.onLine || sending.current) return;
    sending.current = true;
    setSaving(true);
    try {
      const result = await checkClosing(pending);
      if (result === "missing" && status !== "missing") {
        setStatus("missing");
        return;
      }
      // Recheck before replacing the reference with a fresh preview.
      // If a delayed request already committed, show the resulting history.
      finish(pending);
      setNotice(t(result === "saved" ? "verified" : "freshReview"));
    } catch {
      setStatus("failed");
    } finally {
      sending.current = false;
      setSaving(false);
    }
  }

  async function save(attempt: Attempt) {
    if (!navigator.onLine || sending.current) return;
    const { action, month, requestId, reason } = attempt;
    const reference = { action, month, requestId, reason };
    if (!retainSubmission(storageKey, reference, "new")) {
      const other = readClosing(storageKey);
      if (other) setPending(other);
      else setError(t("storageError"));
      return;
    }
    sending.current = true;
    setSaving(true);
    try {
      const response = await authService.fetchWithAuth(endpoint, { method: "POST", body: JSON.stringify(attempt) });
      const result = await response.json().catch(() => null);
      if (response.ok && result?.data?.id) {
        setNotice(t(attempt.action === "close" ? "closed" : "reopened", { month: attempt.month }));
      } else if ([400, 403, 404, 409, 422].includes(response.status)) {
        setError(locale === "id" && typeof result?.message === "string" ? result.message : t("changed"));
      } else throw new Error();
      finish(reference);
    } catch {
      setStatus("unknown");
      setPending(readClosing(storageKey));
      setNotice("");
      setRevision(n => n + 1);
    }
    finally { sending.current = false; setSaving(false); }
  }

  return <Dialog open={open} onOpenChange={next => {
    if (sending.current) return;
    if (next) { setPending(readClosing(storageKey)); setStatus("unknown"); setArchive(""); select(month); }
    if (!next && reviewing) {
      const url = new URL(window.location.href);
      url.searchParams.delete("review");
      window.history.replaceState(null, "", url);
    }
    setOpen(next);
  }}>
    <DialogTrigger asChild><Button variant="outline" className="min-h-11 print:hidden">
      <BookLock aria-hidden />{t(pending ? "retry" : "title")}
    </Button></DialogTrigger>
    <DialogContent showCloseButton={!saving} className="flex max-h-[92dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl"
      onOpenAutoFocus={event => { event.preventDefault(); title.current?.focus(); }}>
      <DialogHeader className="border-b px-5 py-4 pr-10 text-left">
        <DialogTitle ref={title} tabIndex={-1} className="outline-none">{t(archive ? "archive" : "title")}</DialogTitle>
        <DialogDescription>{t(archive ? "archiveHint" : "scope")}</DialogDescription>
      </DialogHeader>
      {!isOnline && <p role="status" className="px-5 pt-3 text-sm">{t("offline")}</p>}
      {pending ? <div className="space-y-3 overflow-y-auto p-5 text-sm">
        <p role="alert">{t(status === "failed" ? "checkFailed" : status === "missing" ? "missing" : "uncertain")}</p>
        <p className="font-medium">{t(pending.action === "close" ? "closeRequest" : "reopenRequest")} · {pending.month} WIB</p>
        {pending.reason && <p className="break-words">{pending.reason}</p>}
        <Button className="h-11" disabled={saving || !isOnline} onClick={check}>
          {saving ? common("loading") : t(status === "missing" ? "reviewAgain" : "retry")}
        </Button>
      </div> : error ? <div className="space-y-3 p-5 text-sm">
        <p role="alert">{error}</p>
        <Button disabled={!isOnline} onClick={() => { select(month); setRevision(n => n + 1); }}>{t("reload")}</Button>
      </div> : archive ? <Read<Snapshot> key={archive} path={endpoint + "/" + encodeURIComponent(archive)}>
        {snapshot => <Archive snapshot={snapshot} id={archive} back={() => setArchive("")} />}
      </Read> : <>
        <label className="flex flex-wrap items-center justify-between gap-2 px-5 pt-3 text-sm font-medium">{t("month")}
          <Input type="month" min="1000-01" max={current} value={month} disabled={saving} className="h-11 w-auto max-w-full"
            onChange={event => select(event.target.value)} />
        </label>
        {notice && <p role="status" className="px-5 pt-3 text-sm font-medium text-primary">{notice}</p>}
        {!valid ? <p role="alert" className="p-5 text-sm">{t("invalidMonth")}</p> :
          <Read<Preview> key={month + ":" + revision} path={endpoint + "?month=" + month}>
            {preview => <Review data={preview} current={current} saving={saving} select={select}
              archive={setArchive} save={save} close={() => setOpen(false)} />}
          </Read>}
      </>}
    </DialogContent>
  </Dialog>;
}

function Review({ data, current, saving, select, archive, save, close }: {
  data: Preview; current: string; saving: boolean; select: (month: string) => void;
  archive: (id: string) => void; save: (attempt: Attempt) => Promise<void>; close: () => void;
}) {
  const t = useTranslations("monthlyClose"), common = useTranslations("common");
  const { isOnline, pendingCount } = useSync();
  const gateway = useTranslations("pendingGateway");
  const review = useReview();
  const costs = useCostHolds(data.month);
  const [checkFailed, setCheckFailed] = useState(false);
  const [checking, setChecking] = useState(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const local = throughMonth(review.entries, data.month);
  const fingerprint = JSON.stringify([pendingCount, local]);
  const [acknowledgedPending, setAcknowledgedPending] = useState<string | null>(null);
  const [cashInputs, setCashInputs] = useState<Record<string, string>>({});
  const [reason, setReason] = useState("");
  const locale = useLocale();
  const dates = new Intl.DateTimeFormat(locale, { timeZone: "Asia/Jakarta", dateStyle: "medium", timeStyle: "short" });
  const { month, closedThrough, canClose, canReopen } = data;
  const next = closedThrough && monthOffset(closedThrough, 1);
  const cash = reviewCash(data.checks, cashInputs);
  const warnings = warningKeys.filter(key => data[key] > 0);
  const needsReview = local.length > 0 || warnings.length > 0 || pendingCount > 0 || !!data.reviewRequired || cash.different || cash.bankDifferent || cash.bankMissing;
  const ack = needsReview && acknowledgedPending === fingerprint;
  const action = canReopen ? "reopen" : "close";
  const pendingPayment = (data.pendingGatewayCount ?? 0) > 0;
  const hold = canClose && (!costs || !!costs.conflicts.length || !!costs.pending);
  const blocked = pendingPayment || cash.mismatch || hold || shiftsBlockClose(data.shifts);
  const valid = canReopen ? !!reason.trim() : canClose && !blocked && !cash.invalid && month < current && (!needsReview || ack);

  async function submit() {
    if (!valid || checking || saving) return;
    const attempt: Attempt = {
      action, month, requestId: generateId(), expectedVersion: data.version, acknowledgeWarnings: ack,
      ...(!canReopen && cash.counts.length > 0 && { cashCounts: cash.counts }),
      ...(!canReopen && cash.bankBalances.length > 0 && { bankBalances: cash.bankBalances }),
      ...(canReopen && { reason: reason.trim() }),
    };
    if (canReopen) return save(attempt);
    setChecking(true);
    setCheckFailed(false);
    try {
      const db = getBusinessDb();
      await withBusinessLock(db.cacheScope, async () => {
        const latest = await readCostHolds(month);
        if (!mounted.current || authService.getCacheScope() !== db.cacheScope) return;
        const count = await db.syncQueue.count();
        if (!mounted.current || latest.conflicts.length || latest.pending ||
            JSON.stringify([count, throughMonth(review.refresh(), month)]) !== fingerprint) {
          setAcknowledgedPending(null);
          return;
        }
        await save(attempt);
      });
    } catch {
      setCheckFailed(true);
    } finally {
      setChecking(false);
    }
  }
  return <>
    <div className="min-h-0 space-y-4 overflow-y-auto px-5 py-4 text-sm">
      <div className="space-y-2">
        <p className="font-semibold">{closedThrough ? t("locked", { month: closedThrough }) : t("first")}</p>
        {closedThrough && <p>{t("sequence")}</p>}
        {month === current && <p>{t("current")}</p>}
        {next && next < current && month !== next && <Button disabled={saving} variant="outline" className="min-h-11"
          onClick={() => select(next)}>{t("next", { month: next })}</Button>}
        {closedThrough && !canReopen && <Button disabled={saving} variant="link" className="min-h-11 px-1"
          onClick={() => select(closedThrough)}>{t("latest", { month: closedThrough })}</Button>}
      </div>
      {canClose && (checkFailed || costs === null) && <p role="alert" className="text-destructive">
        {locale === "id" ? "HPP di peramban ini belum dapat diperiksa. Buka kembali pratinjau sebelum mengunci." :
          "Could not verify local costs. Reopen the preview before closing."}
      </p>}
      {hold && costs && <div role="alert" className="rounded-lg border border-amber-400/60 bg-amber-50 p-3 dark:bg-amber-950">
        {costs.conflicts.length > 0 ? <>
          <p>{locale === "id" ? "Selesaikan tinjauan HPP sebelum mengunci bulan ini." : "Resolve cost changes before closing this month."}</p>
          {costs.conflicts.map(product => <Link key={product.id} className="flex min-h-11 items-center font-medium underline wrap-anywhere"
            href={"/dashboard/products?filter=missing-cost&conflict=" + encodeURIComponent(product.costConflict!.id)}
            onClick={close}>{product.name}</Link>)}
        </> : <p>{locale === "id" ? "Tunggu sinkronisasi HPP di peramban ini sebelum mengunci bulan ini." :
          "Wait for this browser to sync pending product costs before closing."}</p>}
      </div>}
      {pendingPayment && <div role="alert" className="space-y-2 rounded-lg border border-amber-400/60 bg-amber-50 p-3 dark:bg-amber-950">
        <p>{gateway("blocksClose", { count: data.pendingGatewayCount! })}</p>
        <Button asChild className="min-h-11"><Link href="/dashboard/payments">{gateway("review")}</Link></Button>
      </div>}
      <LegacyReceipts count={data.legacyPosCount} />
      <ClosingQris data={data} close={close} />
      {data.shifts && <ShiftReport shifts={data.shifts} close={close} />}
      <ClosingChecks month={month} checks={data.checks} inputs={cashInputs} unmatched={data.unmatchedCount} saving={saving} close={close}
        change={canClose && !blocked ? (id, value) => {
          setCashInputs(values => ({ ...values, [id]: value }));
          setAcknowledgedPending(null);
        } : undefined} />
      {(!canClose || blocked) && data.unmatchedCount > 0 && <p>{t("unmatchedCount", { count: data.unmatchedCount })}</p>}
      {canClose && !blocked && needsReview && <section aria-label={t("warning")} className="space-y-2 rounded-lg border border-amber-400/60 bg-amber-50 p-3 text-amber-950 dark:bg-amber-950 dark:text-amber-100">
        <h3 className="font-semibold">{t("warning")}</h3>
        <ul className="list-disc pl-4">
          {warnings.map(key => <li key={key}>{t(key, { count: data[key] })}</li>)}
          {!!data.pendingQris?.length && <li>{data.pendingQris.length} {locale === "id"
            ? "transaksi QRIS belum dicocokkan." : "QRIS entries await reconciliation."}</li>}
          {data.reviewRequired && !warnings.length && !data.pendingQris?.length && <li>{locale === "id"
            ? "Periksa catatan rekening dan persediaan di atas." : "Review the account and inventory checks above."}</li>}
          {cash.different && <li>{locale === "id" ? "Kas fisik berbeda dari saldo buku." : "Cash on hand differs from the book balance."}</li>}
          {cash.bankMissing && <li>{locale === "id" ? "Ada saldo bank yang belum diverifikasi." : "Some bank balances are unverified."}</li>}
          {cash.bankDifferent && <li>{locale === "id" ? "Saldo akhir bank berbeda dari buku atau mutasi impor."
            : "A bank ending balance differs from the book or imported balance."}</li>}
          {pendingCount > 0 && <li>{t("pending", { count: pendingCount })}</li>}
          {local.length > 0 && <li>{t("localReview", { count: local.length })}{" "}
            <Link className="font-medium underline underline-offset-2" href="/dashboard#transaction-review" onClick={close}>
              {t("openReview")}
            </Link>
          </li>}
        </ul>
        <label className="flex min-h-11 cursor-pointer items-start gap-2 pt-1 font-medium">
          <input type="checkbox" className="size-5 shrink-0 accent-primary" checked={ack} disabled={saving || cash.invalid}
            onChange={event => setAcknowledgedPending(event.target.checked ? fingerprint : null)} />{t("ack")}
        </label>
      </section>}
      {canReopen && <>
        <p>{t("reopenHint")}</p>
        <label className="grid gap-1.5 font-medium">{t("reason")}
          <Textarea required maxLength={300} disabled={saving} value={reason} onChange={event => setReason(event.target.value)} />
        </label>
      </>}
      <h3 className="font-semibold">{t("live", { month })}</h3>
      <MonthFigures reports={data.reports} />
      {!!data.history.length && <section aria-label={t("history")}>
        <h3 className="mb-2 font-semibold">{t("history")}</h3>
        <ol className="divide-y">{data.history.map(event => <li key={event.id} className="space-y-1 break-words py-3">
          <p className="font-medium">{t(event.action)} · {event.month}</p>
          <p className="text-xs text-muted-foreground">{dates.format(new Date(event.createdAt))} WIB · {event.actorName}</p>
          {event.reason && <p>{event.reason}</p>}
          {event.action === "close" && <Button className="h-11" variant="outline" disabled={saving}
            onClick={() => archive(event.id)}>{t("viewArchive")}</Button>}
        </li>)}</ol>
      </section>}
    </div>
    <DialogFooter className="flex-row flex-wrap items-center justify-end gap-2 border-t p-4">
      <Button variant="outline" className="h-11" disabled={saving} onClick={close}>{common("close")}</Button>
      {(canReopen || canClose) && <Button className="min-h-11 whitespace-normal" variant={canReopen ? "destructive" : "default"}
        disabled={!isOnline || saving || checking || !valid} onClick={submit}>
        {saving || checking ? common("loading") : t(canReopen ? "confirmReopen" : "confirmClose", { month })}</Button>}
    </DialogFooter>
  </>;
}

function Archive({ snapshot, id, back }: { snapshot: Snapshot; id: string; back: () => void }) {
  const t = useTranslations("monthlyClose"), common = useTranslations("common");
  const dates = new Intl.DateTimeFormat(useLocale(), { timeZone: "Asia/Jakarta", dateStyle: "medium", timeStyle: "short" });
  function download() {
    const file = new Blob([JSON.stringify(snapshot, null, 2)], { type: "application/json" });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(file);
    link.download = "BillKu-" + snapshot.month + "-" + id + ".json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }
  return <>
    <div className="min-h-0 space-y-3 overflow-y-auto p-5 text-sm">
      <p className="font-semibold">{snapshot.month} WIB</p>
      <LegacyReceipts count={snapshot.legacyPosCount} />
      <ClosingQris data={snapshot} />
      {snapshot.shifts && <ShiftReport shifts={snapshot.shifts} />}
      <p className="break-words">{dates.format(new Date(snapshot.createdAt))} WIB · {snapshot.actorName}</p>
      {warningKeys.map(key => (snapshot[key] ?? 0) > 0 && <p key={key}>{t(key, { count: snapshot[key]! })}</p>)}
      <ClosingChecks checks={snapshot.checks} archived acknowledged={snapshot.acknowledged} unmatched={snapshot.unmatchedCount} />
      <MonthFigures reports={snapshot.reports} archived />
    </div>
    <DialogFooter className="flex-row justify-end gap-2 border-t p-4">
      <Button className="h-11" variant="outline" onClick={back}>{common("back")}</Button>
      <Button className="h-11" onClick={download}><Download aria-hidden />{t("download")}</Button>
    </DialogFooter>
  </>;
}

function ShiftReport({ shifts, close }: { shifts: ShiftChecks; close?: () => void }) {
  const locale = useLocale();
  const id = locale === "id";
  const title = id ? "Sif kasir" : "Register shifts";
  const dates = new Intl.DateTimeFormat(locale, { timeZone: "Asia/Jakarta", dateStyle: "medium", timeStyle: "short" });
  const time = (value: string) => dates.format(new Date(value)) + " WIB";
  const money = (row: Cashier, amount: MinorAmount) => row.currencyCode && row.currencyMinorUnit != null ?
    formatMoney(amount, row.currencyCode, row.currencyMinorUnit) : id ? "Mata uang tidak tersedia" : "Currency unavailable";
  const status = {
    open: id ? "Terbuka" : "Open", carryover: id ? "Ditutup setelah akhir bulan" : "Closed in a later month",
    unresolved: id ? "Belum diselesaikan" : "Unresolved", approved: id ? "Diselesaikan" : "Resolved",
  };
  const { openCount, unresolvedCount, carryoverCount, closedCount, summaries, exceptions } = shifts;
  return <section aria-label={title} className="space-y-3 border-y border-dashed py-3 wrap-anywhere">
    <h3 className="font-semibold">{title}</h3>
    {shiftsBlockClose(shifts) && <div role="alert" className="space-y-1 rounded-lg border border-amber-400/60 bg-amber-50 p-3 dark:bg-amber-950">
      <p className="font-medium">{id ? "Selesaikan sif sebelum mengunci bulan ini." : "Resolve shifts before locking this month."}</p>
      {openCount > 0 && <p>{id ? openCount + " sif masih terbuka." : "Open shifts · " + openCount}</p>}
      {unresolvedCount > 0 && <p>{id ? unresolvedCount + " sif dengan selisih belum diselesaikan." : "Unresolved shifts · " + unresolvedCount}</p>}
      <p>{id ? "Pemeriksaan mencakup sif bulan sebelumnya." : "The check includes shifts from earlier months."}</p>
      {close && <Button asChild variant="outline" className="min-h-11">
        <Link href="/dashboard/pos?review=shifts" onClick={close}>{id ? "Buka riwayat sif" : "Open shift history"}</Link>
      </Button>}
    </div>}
    {carryoverCount > 0 && <p>{id ? carryoverCount + " sif ditutup setelah akhir bulan. Selisihnya masuk ke bulan penutupan." :
      "Shifts closed later · " + carryoverCount + ". Differences count toward the closing month."}</p>}
    {closedCount > 0 && <p>{id ? closedCount + " sif ditutup bulan ini." : "Shifts closed this month · " + closedCount}</p>}
    {summaries.map(row => <div key={[row.cashierId, row.currencyCode, row.currencyMinorUnit].join(":")} className="space-y-1">
      <h4 className="font-medium">{row.cashierName} · {row.currencyCode ?? "—"} · {row.closedCount} {id ? "sif" : "closed"}</h4>
      <dl>{[
        [id ? "Selisih awal bersih" : "Net opening difference", row.openingDifference],
        [id ? "Total selisih awal absolut" : "Absolute opening differences", row.absoluteOpeningDifference],
        [id ? "Selisih akhir bersih" : "Net closing difference", row.difference],
        [id ? "Total selisih akhir absolut" : "Absolute closing differences", row.absoluteDifference],
      ].map(([label, amount]) => <div key={label} className="flex flex-wrap justify-between gap-x-2">
        <dt className="text-muted-foreground">{label}</dt>
        <dd className="bk-amount">{money(row, amount)}</dd>
      </div>)}</dl>
      {row.unresolvedCount > 0 && <p>{id ? row.unresolvedCount + " sif perlu ditinjau pemilik." : "Awaiting owner review · " + row.unresolvedCount}</p>}
    </div>)}
    {summaries.length > 0 && <p className="text-xs text-muted-foreground">{id ?
      "Total absolut menjumlahkan semua kekurangan dan kelebihan tanpa saling mengurangi." :
      "Absolute totals add shortages and overages without offsetting them."}</p>}
    {exceptions.length > 0 && <details>
      <summary className="cursor-pointer py-3 font-medium">{id ? "Rincian sif" : "Shift details"} ({exceptions.length})</summary>
      <ol className="divide-y divide-dashed">{exceptions.map(row => <li key={row.sessionId} className="space-y-1 py-2">
        <h4 className="font-medium">{row.cashierName} · {status[row.status]}</h4>
        <p className="text-xs text-muted-foreground">{time(row.openedAt)}{row.closedAt && " → " + time(row.closedAt)}</p>
        {row.openingDifference != null && <p>{id ? "Selisih awal" : "Opening difference"} · {money(row, row.openingDifference)}</p>}
        {row.openingReason && <p>{row.openingReason}</p>}
        {row.difference != null && <p>{id ? "Selisih akhir" : "Closing difference"} · {money(row, row.difference)}</p>}
        {row.reason && <p>{row.reason}</p>}
        {row.reviewedAt && <p className="text-xs text-muted-foreground">{row.reviewer} · {time(row.reviewedAt)}</p>}
        {row.reviewReason && <p>{row.reviewReason}</p>}
      </li>)}</ol>
    </details>}
  </section>;
}

function Read<T extends { month: string; reports: CurrencyReport[] }>({ path, children }: {
  path: string; children: (value: T) => ReactNode;
}) {
  const t = useTranslations("monthlyClose"), common = useTranslations("common");
  const [state, setState] = useState<T | "error" | null>(null);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      const response = await authService.fetchWithAuth(path, { cache: "no-store", signal: controller.signal });
      if (!response.ok) throw new Error();
      const { data } = await response.json();
      if (!data?.month || !Array.isArray(data.reports)) throw new Error();
      if (!controller.signal.aborted) setState(data);
    }
    load().catch(() => { if (!controller.signal.aborted) setState("error"); });
    return () => controller.abort();
  }, [path, retry]);
  if (state === "error") return <div className="space-y-3 p-5 text-sm">
    <p role="alert">{t("failed")}</p>
    <Button variant="outline" onClick={() => { setState(null); setRetry(n => n + 1); }}>{common("tryAgain")}</Button>
  </div>;
  return state ? children(state) : <p role="status" className="p-5 text-sm">{common("loading")}</p>;
}
