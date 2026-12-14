"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useLocale, useTranslations } from "next-intl";
import { ChevronRight } from "lucide-react";
import { toast } from "sonner";
import { useAuth } from "@/components/auth-provider";
import { useSync } from "@/components/sync-provider";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { authService } from "@/lib/auth";
import { HistoricalCostForm, type CostDetail, type CostSubmission } from "./historical-cost-form";

interface Filter {
  currencyCode: string;
  from: string;
  to: string;
}

interface MissingInvoices {
  invoices: {
    id: string; invoiceNumber: string; customerName: string; issueDate: string;
    currencyCode: string; itemCount: number; missingCostCount: number; returnCount: number;
  }[];
  page: number; total: number; totalPages: number;
}

interface Attempt {
  id: string;
  invoiceNumber: string;
  body: CostSubmission;
}

type Entry = { invoiceId: string; historyOnly: boolean; filter?: never } |
  { filter: Filter; invoiceId?: never; historyOnly?: never };

function readAttempt(key: string): Attempt | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(key) ?? "null");
    return typeof value?.id === "string" && typeof value.invoiceNumber === "string" &&
      value.body?.requestId && Array.isArray(value.body.items) ? value : null;
  } catch { return null; }
}

const invoicePath = (id: string) => "/invoices/" + encodeURIComponent(id) + "/historical-costs";

export function HistoricalCosts({ entry, refresh }: { entry: Entry; refresh: () => void }) {
  const { business, user, role } = useAuth();
  if (role !== "owner" || !business || !user) return null;
  const key = ["historical-costs", business.id, user.id, entry.invoiceId ?? "report"].join(":");
  return <Review key={key} storageKey={key} entry={entry} refresh={refresh} />;
}

function Review({ storageKey, entry, refresh }: { storageKey: string; entry: Entry; refresh: () => void }) {
  const t = useTranslations("historicalCosts"), common = useTranslations("common");
  const { isOnline } = useSync();
  const locale = useLocale();
  const [pending, setPending] = useState(() => readAttempt(storageKey));
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState(entry.invoiceId);
  const [allDates, setAllDates] = useState(false);
  const [page, setPage] = useState(1);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState("");
  const [revision, setRevision] = useState(0);
  const sending = useRef(false);
  const outdated = useRef(false);
  const filter = entry.filter;
  const params = new URLSearchParams({ page: String(page), limit: "20" });
  if (filter) {
    params.set("currencyCode", filter.currencyCode);
    if (!allDates && filter.from) params.set("from", filter.from);
    if (!allDates && filter.to) params.set("to", filter.to);
  }

  function close() {
    if (sending.current) return;
    setOpen(false);
    setSelected(entry.invoiceId);
    setFailure("");
    setAllDates(false);
    setPage(1);
    if (outdated.current) refresh();
  }

  async function save(attempt: Attempt) {
    if (!navigator.onLine || sending.current) return;
    sending.current = true;
    setSaving(true);
    setFailure("");
    try { sessionStorage.setItem(storageKey, JSON.stringify(attempt)); } catch { /* Keep pending data in memory. */ }
    try {
      const response = await authService.fetchWithAuth(invoicePath(attempt.id), {
        method: "POST", body: JSON.stringify(attempt.body),
      });
      const result = await response.json().catch(() => null);
      if (response.ok) {
        if (!result?.data?.after) throw new Error();
      } else if ([400, 403, 404, 409, 422].includes(response.status)) {
        outdated.current = true;
        setSelected(attempt.id);
        setFailure(locale === "id" && typeof result?.message === "string" ? result.message : t("changed"));
      } else throw new Error();
      try { sessionStorage.removeItem(storageKey); } catch { /* Cleared in memory. */ }
      setPending(null);
      if (response.ok) {
        setOpen(false);
        toast.success(t("saved", { number: attempt.invoiceNumber }));
        refresh();
      }
    } catch {
      setPending(attempt);
    } finally {
      sending.current = false;
      setSaving(false);
    }
  }

  return <>
    <Button type="button" variant="outline" className="mt-2 min-h-11 w-fit max-w-full whitespace-normal print:hidden"
      onClick={() => setOpen(true)}>
      {t(pending ? "check" : filter ? "review" : entry.historyOnly ? "history" : "complete")}
    </Button>
    <Dialog open={open} onOpenChange={value => { if (!value) close(); }}>
      <DialogContent className="flex max-h-[92dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-xl print:hidden"
        showCloseButton={!saving}>
        <DialogHeader className="border-b px-5 py-4 pr-10 text-left">
          <DialogTitle>{t(pending ? "uncertain" : selected ? "title" : "missing")}</DialogTitle>
          <DialogDescription>{t(pending ? "pendingHint" : selected ? "ownerHint" : "listHint")}</DialogDescription>
        </DialogHeader>
        {!isOnline && <p role="status" className="px-5 pt-3 text-sm font-medium">{t("offline")}</p>}
        {pending ? <>
          <p className="break-words px-5 py-4 text-sm">
            {pending.body.correction && <strong className="block">{t("correction")}</strong>}
            {pending.invoiceNumber} · {t("entryCount", { count: pending.body.items.length })}
          </p>
          <DialogFooter className="px-5 pb-5">
            <Button variant="outline" disabled={saving} onClick={close}>{common("close")}</Button>
            <Button disabled={saving || !isOnline} onClick={() => save(pending)}>{saving ? common("loading") : t("check")}</Button>
          </DialogFooter>
        </> : failure ? <div className="space-y-3 p-5">
          <p role="alert" className="text-sm text-destructive">{failure}</p>
          <Button disabled={!isOnline} onClick={() => { setRevision(n => n + 1); setFailure(""); }}>{t("reload")}</Button>
        </div> : selected ? <Read<CostDetail> key={selected + ":" + revision} path={invoicePath(selected)}>
          {detail => <HistoricalCostForm detail={detail} online={isOnline} saving={saving} fromList={!!filter}
            path={invoicePath(selected)} changed={() => { outdated.current = true; setFailure(t("changed")); }}
            back={() => filter ? setSelected(undefined) : close()}
            save={body => save({ id: selected, invoiceNumber: detail.invoiceNumber, body })} />}
        </Read> : filter && <>
          <div className="mx-5 mt-3 flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm font-medium">{filter.currencyCode}</span>
            <label className="flex min-h-11 items-center gap-2 text-sm">
              <input type="checkbox" className="size-4 accent-primary" checked={allDates}
                onChange={event => { setAllDates(event.target.checked); setPage(1); }} />
              {t("allDates")}
            </label>
          </div>
          <Read<MissingInvoices> key={String(params)} path={"/invoices/historical-costs?" + params}>
            {list => <>
              <div className="min-h-0 overflow-y-auto px-5 pb-4 text-sm">
                {!list.invoices.length ? <p className="py-3">{t("none")}</p> :
                  <ul className="divide-y rounded-lg border">
                    {list.invoices.map(row => <li key={row.id}>
                      <button type="button" className="flex w-full items-center gap-2 p-3 text-left hover:bg-muted"
                        onClick={() => setSelected(row.id)}>
                        <div className="min-w-0 flex-1 space-y-1 break-words">
                          <p className="font-semibold">{row.invoiceNumber} · {row.customerName}</p>
                          <p className="text-muted-foreground">
                            {new Date(row.issueDate).toLocaleDateString(locale, { timeZone: "Asia/Jakarta" })} ·{" "}
                            {row.itemCount ? t("missingCount", { count: row.missingCostCount }) : t("noLines")}
                          </p>
                        </div>
                        <ChevronRight className="size-4 shrink-0" aria-hidden />
                      </button>
                    </li>)}
                  </ul>}
              </div>
              {list.totalPages > 1 && <div className="flex items-center justify-between gap-2 border-t p-3 text-sm">
                <Button variant="outline" disabled={page <= 1} onClick={() => setPage(page - 1)}>{common("previous")}</Button>
                {page} / {list.totalPages}
                <Button variant="outline" disabled={page >= list.totalPages} onClick={() => setPage(page + 1)}>{common("next")}</Button>
              </div>}
            </>}
          </Read>
        </>}
      </DialogContent>
    </Dialog>
  </>;
}

function Read<T>({ path, children }: { path: string; children: (data: T) => ReactNode }) {
  const t = useTranslations("historicalCosts"), common = useTranslations("common");
  const [data, setData] = useState<T>();
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      const response = await authService.fetchWithAuth(path, { signal: controller.signal, cache: "no-store" });
      if (!response.ok) throw new Error();
      const result = await response.json();
      if (!result?.data) throw new Error();
      if (!controller.signal.aborted) setData(result.data);
    }
    void load().catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [path, retry]);
  if (failed) return <div className="space-y-3 p-5">
    <p role="alert">{t("loadFailed")}</p>
    <Button variant="outline" onClick={() => { setFailed(false); setRetry(n => n + 1); }}>{common("tryAgain")}</Button>
  </div>;
  return data ? children(data) : <p className="p-5 text-sm" role="status">{common("loading")}</p>;
}
