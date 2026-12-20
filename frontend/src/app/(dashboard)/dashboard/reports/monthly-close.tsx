"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { BookLock, Download } from "lucide-react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { useAuth } from "@/components/auth-provider";
import { useSync } from "@/components/sync-provider";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { authService } from "@/lib/auth";
import { generateId } from "@/lib/id";
import { jakartaDay } from "@/lib/jakarta-date";
import { throughMonth, useReview } from "../transaction-review/use-review";
import { MonthFigures, type CurrencyReport } from "./monthly-figures";
import { ClosingChecks, reviewCash, type CashCount, type ClosingCheck } from "./closing-checks";

const endpoint = "/reports/monthly-close";
type Action = "close" | "reopen";
interface Attempt {
  month: string; action: Action; expectedVersion: string; acknowledgeWarnings: boolean; requestId: string; reason?: string;
  cashCounts?: CashCount[];
  bankBalances?: CashCount[];
}
const warningKeys = ["missingCostCount", "draftCount", "unmatchedCount"] as const;
interface Snapshot {
  month: string; reports: CurrencyReport[]; createdAt: string; actorName: string;
  checks?: ClosingCheck[]; acknowledged?: boolean; missingCostCount?: number; draftCount?: number; unmatchedCount?: number;
}
interface Preview {
  month: string; reports: CurrencyReport[]; version: string; closedThrough: string | null;
  canClose: boolean; canReopen: boolean; missingCostCount: number; draftCount: number; unmatchedCount: number;
  pendingGatewayCount?: number; checks?: ClosingCheck[]; reviewRequired?: boolean;
  history: { id: string; month: string; action: Action; actorName: string; reason: string | null; createdAt: string }[];
}

function monthOffset(value: string, offset: number) {
  const [year, month] = value.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1 + offset, 1)).toISOString().slice(0, 7);
}

function readPending(key: string): Attempt | null {
  try {
    const data = JSON.parse(sessionStorage.getItem(key) ?? "null");
    return data?.requestId && data.expectedVersion && ["close", "reopen"].includes(data.action) &&
      /^\d{4}-\d{2}$/.test(data.month) ? data : null;
  } catch { return null; }
}

export function MonthlyClose({ initialMonth }: { initialMonth?: string }) {
  const { role, business, user } = useAuth();
  if (role !== "owner" || !business || !user) return null;
  const key = ["monthly-close", business.id, user.id].join(":");
  return <MonthControl key={key} storageKey={key} initialMonth={initialMonth} />;
}

function MonthControl({ storageKey, initialMonth }: { storageKey: string; initialMonth?: string }) {
  const t = useTranslations("monthlyClose"), common = useTranslations("common");
  const locale = useLocale();
  const { isOnline } = useSync();
  const current = jakartaDay.format(new Date()).slice(0, 7);
  const [month, setMonth] = useState(() => initialMonth || monthOffset(current, -1));
  const [open, setOpen] = useState(false);
  const [archive, setArchive] = useState("");
  const [pending, setPending] = useState(() => readPending(storageKey));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [revision, setRevision] = useState(0);
  const sending = useRef(false);
  const title = useRef<HTMLHeadingElement>(null);
  const valid = /^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(month) && month <= current;

  function select(next: string) {
    setNotice("");
    setError("");
    setMonth(next);
  }

  async function save(attempt: Attempt) {
    if (!navigator.onLine || sending.current) return;
    sending.current = true;
    setSaving(true);
    try { sessionStorage.setItem(storageKey, JSON.stringify(attempt)); } catch { /* Retain in memory on failure. */ }
    try {
      const response = await authService.fetchWithAuth(endpoint, { method: "POST", body: JSON.stringify(attempt) });
      const result = await response.json().catch(() => null);
      if (response.ok && result?.data?.id) {
        setMonth(attempt.month);
        setRevision(n => n + 1);
        setNotice(t(attempt.action === "close" ? "closed" : "reopened", { month: attempt.month }));
      } else if ([400, 403, 404, 409, 422].includes(response.status)) {
        setMonth(attempt.month);
        setError(locale === "id" && typeof result?.message === "string" ? result.message : t("changed"));
      } else throw new Error();
      try { sessionStorage.removeItem(storageKey); } catch { /* Already cleared in memory. */ }
      setPending(null);
    } catch { setPending(attempt); }
    finally { sending.current = false; setSaving(false); }
  }

  return <Dialog open={open} onOpenChange={next => {
    if (sending.current) return;
    if (next) { setPending(readPending(storageKey) ?? pending); setArchive(""); select(month); }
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
      {pending ? <div className="space-y-3 p-5 text-sm">
        <p role="alert">{t("uncertain")}</p>
        <p className="font-medium">{t(pending.action)} · {pending.month} WIB</p>
        {pending.reason && <p className="break-words">{pending.reason}</p>}
        <Button className="h-11" disabled={saving || !isOnline} onClick={() => save(pending)}>{saving ? common("loading") : t("retry")}</Button>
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
  archive: (id: string) => void; save: (attempt: Attempt) => void; close: () => void;
}) {
  const t = useTranslations("monthlyClose"), common = useTranslations("common");
  const { isOnline, pendingCount } = useSync();
  const gateway = useTranslations("pendingGateway");
  const review = useReview();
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
  const blocked = pendingPayment || cash.mismatch;
  const valid = canReopen ? !!reason.trim() : canClose && !blocked && !cash.invalid && month < current && (!needsReview || ack);

  function submit() {
    if (!valid) return;
    if (canClose && JSON.stringify([pendingCount, throughMonth(review.refresh(), month)]) !== fingerprint) {
      setAcknowledgedPending(null);
      return;
    }
    save({
      action, month, requestId: generateId(), expectedVersion: data.version, acknowledgeWarnings: ack,
      ...(!canReopen && cash.counts.length > 0 && { cashCounts: cash.counts }),
      ...(!canReopen && cash.bankBalances.length > 0 && { bankBalances: cash.bankBalances }),
      ...(canReopen && { reason: reason.trim() }),
    });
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
      {pendingPayment && <div role="alert" className="space-y-2 rounded-lg border border-amber-400/60 bg-amber-50 p-3 dark:bg-amber-950">
        <p>{gateway("blocksClose", { count: data.pendingGatewayCount! })}</p>
        <Button asChild className="min-h-11"><Link href="/dashboard/payments">{gateway("review")}</Link></Button>
      </div>}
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
          {data.reviewRequired && !warnings.length && <li>{locale === "id"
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
        disabled={!isOnline || saving || !valid} onClick={submit}>
        {saving ? common("loading") : t(canReopen ? "confirmReopen" : "confirmClose", { month })}</Button>}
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
