"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { z } from "zod";
import { useSync } from "@/components/sync-provider";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { authService } from "@/lib/auth";
import { notifyCustomerLinksChange } from "@/lib/customer-link-events";
import { jakartaDay } from "@/lib/jakarta-date";
import { formatMoney } from "@/lib/money";

const amount = z.union([z.int().nonnegative(), z.string().regex(/^\d+$/)]);
const preview = z.object({
  version: z.string().min(1), name: z.string(), archived: z.boolean(),
  balances: z.array(z.object({
    currencyCode: z.string().regex(/^[A-Z]{3}$/), currencyMinorUnit: z.int().min(0).max(9),
    receivable: amount, credit: amount,
  })),
  activeLinks: z.int().nonnegative(), statementActive: z.boolean(),
  schedules: z.array(z.object({
    id: z.string().min(1), label: z.string(), nextDueDate: z.iso.date(),
    frequency: z.enum(["weekly", "monthly", "quarterly", "yearly"]), isActive: z.boolean(), resumable: z.boolean(),
  })),
});

const frequency = {
  weekly: "frequencyWeekly", monthly: "frequencyMonthly", quarterly: "frequencyQuarterly", yearly: "frequencyYearly",
} as const;

export function CustomerArchiveDialog({ customer, archived, onClose }: {
  customer: { id: string; name: string }; archived: boolean; onClose: (refresh: boolean) => void;
}) {
  const t = useTranslations("customers");
  const common = useTranslations("common");
  const recurring = useTranslations("recurring");
  const { isOnline } = useSync();
  const path = "/customers/" + encodeURIComponent(customer.id);
  const [data, setData] = useState<z.infer<typeof preview>>();
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [revokeLinks, setRevokeLinks] = useState(true);
  const [resumeIds, setResumeIds] = useState<string[]>([]);
  const saving = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      const res = await authService.fetchWithAuth(path + "/archive-preview", { signal, cache: "no-store" });
      if (!res.ok) throw new Error();
      const review = preview.parse((await res.json()).data);
      if (review.archived !== archived) throw new Error();
      if (!signal.aborted) setData(review);
    }
    load().catch(() => { if (!signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [archived, path, revision]);

  async function save() {
    if (!data || saving.current || !isOnline || !navigator.onLine) return;
    saving.current = true;
    setBusy(true);
    try {
      const res = await authService.fetchWithAuth(path + (archived ? "/restore" : "/archive"), {
        method: "POST", body: JSON.stringify({ expectedVersion: data.version, ...(archived ? { resumeIds } : { revokeLinks }) }),
      });
      if (res.status === 409) {
        toast.error(t("archiveChanged"));
      } else {
        if (!res.ok || (await res.json()).data?.success !== true) throw new Error();
        toast.success(t(archived ? "restored" : "archiveDone", { name: data.name }));
      }
    } catch {
      toast.error(t("archiveUncertain"));
    } finally {
      // An interrupted response can follow a successful write. Refresh without replaying it.
      notifyCustomerLinksChange();
      onClose(true);
    }
  }

  const today = jakartaDay.format(new Date());
  const schedules = data?.schedules.filter(row => archived ? row.resumable : row.isActive) ?? [];
  const otherLinks = data ? data.activeLinks - Number(data.statementActive) : 0;
  return <Dialog open onOpenChange={open => { if (!open && !saving.current) onClose(failed); }}>
    <DialogContent className="max-h-[92dvh] grid-rows-[auto_minmax(0,1fr)_auto] gap-0 overflow-hidden p-0" showCloseButton={false}>
      <DialogHeader className="min-w-0 border-b p-4 text-left">
        <DialogTitle>{t(archived ? "restoreTitle" : "archiveTitle")}</DialogTitle>
        <DialogDescription className="line-clamp-2 wrap-anywhere">{data?.name ?? customer.name}</DialogDescription>
      </DialogHeader>
      <div className="min-w-0 space-y-4 overflow-y-auto p-4 text-sm wrap-anywhere">
        {failed ? <div className="space-y-2">
          <p role="alert">{t("archiveFailed")}</p>
          <Button variant="outline" disabled={!isOnline} onClick={() => { setFailed(false); setRevision(n => n + 1); }}>
            {common("tryAgain")}
          </Button>
        </div> : !data ? <p role="status">{common("loading")}</p> : <>
          <p>{t(archived ? "restoreHint" : "archiveHint")}</p>
          <section className="space-y-2">
            <h3 className="font-semibold">{t("balances")}</h3>
            {!data.balances.length && <p className="text-muted-foreground">{t("noBalances")}</p>}
            {data.balances.map(row => <div key={row.currencyCode} className="rounded-lg border p-3">
              <h4 className="font-medium">{row.currencyCode}</h4>
              <dl className="mt-1 space-y-1 tabular-nums [&_dt]:text-muted-foreground">
                {(["receivable", "credit"] as const).map(field => <div className="flex flex-wrap justify-between gap-x-3" key={field}>
                  <dt>{t(field)}</dt>
                  <dd>{formatMoney(row[field], row.currencyCode, row.currencyMinorUnit)}</dd>
                </div>)}
              </dl>
            </div>)}
          </section>
          <section className="space-y-2">
            <h3 className="font-semibold">{t("activeLinks", { count: data.activeLinks })}</h3>
            {!archived && <>
              <p className="text-muted-foreground">{t(data.statementActive ? "statementRemoval" : "noStatement")}</p>
              {otherLinks > 0 && <>
                <label className="flex min-h-11 items-start gap-2 rounded-lg border p-3">
                  <input type="checkbox" className="size-5 shrink-0" checked={revokeLinks} disabled={busy}
                    onChange={event => setRevokeLinks(event.target.checked)} />
                  {t("revokeLinks", { count: otherLinks })}
                </label>
                {!revokeLinks && <p className="text-muted-foreground">{t("retainedLinks")}</p>}
              </>}
            </>}
          </section>
          <section className="space-y-2">
            <h3 className="font-semibold">{t("scheduleCount", { count: schedules.length })}</h3>
            <p className="text-muted-foreground">{t(archived ? "resumeHint" : "pauseHint")}</p>
            {schedules.map(row => {
              const details = <span className="min-w-0">
                <span className="block font-medium">{row.label}</span>
                <span className="block text-muted-foreground">{recurring(frequency[row.frequency])} · {row.nextDueDate} WIB</span>
                {archived && row.nextDueDate < today && <span className="mt-1 block font-medium text-destructive">{t("missed")}</span>}
              </span>;
              return archived ? <label key={row.id} className="flex items-start gap-2 rounded-lg border p-3">
                <input type="checkbox" className="size-5 shrink-0" disabled={busy} checked={resumeIds.includes(row.id)}
                  onChange={event => setResumeIds(event.target.checked ? [...resumeIds, row.id] : resumeIds.filter(id => id !== row.id))} />
                {details}
              </label> : <div className="border-l-2 pl-3" key={row.id}>{details}</div>;
            })}
          </section>
        </>}
      </div>
      <div className="space-y-2 border-t p-4">
        {!isOnline && <p role="alert" className="text-sm">{t("archiveOffline")}</p>}
        <DialogFooter className="flex-row flex-wrap justify-end">
          <Button variant="outline" disabled={busy} onClick={() => onClose(failed)}>{common("cancel")}</Button>
          <Button disabled={!data || !isOnline || busy} onClick={save}>{busy ? common("loading") : t(archived ? "restore" : "archive")}</Button>
        </DialogFooter>
      </div>
    </DialogContent>
  </Dialog>;
}
