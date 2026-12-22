"use client";

import { useEffect, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Copy, RefreshCw } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { authService } from "@/lib/auth";
import { notifyCustomerLinksChange } from "@/lib/customer-link-events";
import { refreshReminderLedger } from "@/lib/db/remote-cache";

interface CustomerLink {
  version: string;
  kind: "invoice" | "receipt" | "return" | "statement" | "quotation" | "checkout";
  label: string;
  state: "active" | "expired" | "revoked";
  path: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  canRotate: boolean;
  cancelled: boolean;
  returnStatus?: "active" | "corrected" | "cancelled";
  contentVersion: number | null;
}

interface Snapshot { version: string; links: CustomerLink[] }
type Change = { action: "revoke-all" } | { action: "revoke" | "rotate" | "expire"; link: CustomerLink };
type Notice = { message: string; error?: boolean; address?: CustomerLink };

function statusOf(link: CustomerLink, now: number) {
  return link.state === "active" && link.expiresAt && Date.parse(link.expiresAt) <= now ? "expired" : link.state;
}

function publicAddress(link: CustomerLink, now: number) {
  if (statusOf(link, now) !== "active" || !link.path || !/^\/(i|s|q|r|retur|pay)\/[\w-]+$/.test(link.path)) return null;
  return new URL(link.path, window.location.origin).href;
}

// The input is always a Jakarta wall-clock time, even on a phone in a different time zone.
function localExpiry(value: string | null) {
  return value ? new Date(Date.parse(value) + 7 * 3600_000).toISOString().slice(0, 16) : "";
}

async function snapshot(response: Response): Promise<Snapshot> {
  if (!response.ok) throw new Error();
  const { data } = await response.json();
  if (!data?.version || !Array.isArray(data.links)) throw new Error();
  return data;
}

export function CustomerLinks({ customer, archived = false, onClose }: {
  customer: { id: string; name: string }; archived?: boolean; onClose: () => void;
}) {
  const t = useTranslations("customerLinks"), common = useTranslations("common");
  const dates = new Intl.DateTimeFormat(useLocale(), {
    dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Jakarta", hour12: false,
  });
  const endpoint = "/customers/" + encodeURIComponent(customer.id) + "/links";
  const [data, setData] = useState<Snapshot>();
  const [change, setChange] = useState<Change>();
  const [expiry, setExpiry] = useState("");
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>();
  const [now, setNow] = useState(() => Date.now());
  const saving = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      const result = await snapshot(await authService.fetchWithAuth(endpoint, {
        signal: controller.signal, cache: "no-store",
      }));
      if (!controller.signal.aborted) {
        setNow(Date.now());
        setData(result);
      }
    }
    load().catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [endpoint, revision]);

  useEffect(() => {
    if (!data) return;
    const next = data.links.reduce((min, link) => {
      const time = link.expiresAt && link.state === "active" ? Date.parse(link.expiresAt) : 0;
      return time > now ? Math.min(time, min) : min;
    }, Infinity);
    if (Number.isFinite(next)) {
      const timer = window.setTimeout(() => {
        setNow(Date.now());
        if (Date.now() >= next && !saving.current && !change) {
          // Expiry changes the version required by the next confirmation.
          setData(undefined);
          setRevision(value => value + 1);
          notifyCustomerLinksChange();
        }
      }, Math.min(86400_000, Math.max(0, next - Date.now()) + 1));
      return () => window.clearTimeout(timer);
    }
  }, [now, data, change]);

  function refresh(message?: string) {
    setData(undefined);
    setChange(undefined);
    setFailed(false);
    setNotice(message ? { message, error: true } : undefined);
    setRevision(n => n + 1);
  }

  function label(link: CustomerLink) {
    const version = link.kind === "quotation" && link.contentVersion != null ?
      " · " + t("version", { number: link.contentVersion + 1 }) : "";
    return t(link.kind) + " · " + link.label + version;
  }

  async function copy(link: CustomerLink) {
    const address = publicAddress(link, Date.now());
    if (!address) return refresh(t("changed"));
    try {
      await navigator.clipboard.writeText(address);
      setNotice({ message: t("copied") });
    } catch {
      setNotice({ message: t("manual"), address: link });
    }
  }

  function begin(next: Change) {
    setNotice(undefined);
    setChange(next);
    setExpiry("link" in next && statusOf(next.link, now) === "active" ? localExpiry(next.link.expiresAt) : "");
  }

  const allowsExpiry = change?.action === "expire" || change?.action === "rotate";
  const expiryTime = expiry ? Date.parse(expiry + "+07:00") : null;
  const invalidExpiry = expiryTime != null && (!Number.isFinite(expiryTime) || expiryTime <= now);

  async function apply() {
    if (!data || !change || saving.current) return;
    if (allowsExpiry && (invalidExpiry || (expiryTime != null && expiryTime <= Date.now()))) {
      setNow(Date.now());
      return;
    }
    saving.current = true;
    setBusy(true);
    setNotice(undefined);
    try {
      const response = await authService.fetchWithAuth(endpoint, {
        method: "POST", body: JSON.stringify({
          action: change.action,
          expectedVersion: "link" in change ? change.link.version : data.version,
          ...(allowsExpiry && { expiresAt: expiryTime == null ? null : new Date(expiryTime).toISOString() }),
        }),
      });
      if (response.status === 409) return refresh(t("changed"));
      const result = await snapshot(response);
      setNow(Date.now());
      setData(result);
      setChange(undefined);
      if (change.action === "rotate") {
        const address = result.links.find(link => link.kind === change.link.kind && link.label === change.link.label &&
          link.contentVersion === change.link.contentVersion && link.version !== change.link.version);
        setNotice({ message: t("rotated"), address });
      } else {
        setNotice({ message: t(change.action === "expire" ? "saved" : "removed") });
      }
    } catch {
      // A lost response may still have disabled the original address.
      refresh(t("uncertain"));
    } finally {
      setBusy(false);
      saving.current = false;
      notifyCustomerLinksChange();
      if (change.action === "revoke-all" || change.link.kind === "invoice") {
        void refreshReminderLedger().catch(() => { /* Readers refresh again on their next visit. */ });
      }
    }
  }

  const address = notice?.address && publicAddress(notice.address, now);
  const hasCheckout = data?.links.some(link => link.kind === "checkout" && link.state !== "revoked");

  return <Dialog open onOpenChange={open => { if (!open && !saving.current) onClose(); }}>
    <DialogContent className="flex max-h-[92dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-xl" showCloseButton={!busy}>
      <DialogHeader className="border-b px-4 py-4 pr-10 text-left">
        <DialogTitle>{t("title")}</DialogTitle>
        <DialogDescription className="line-clamp-2 break-words">{customer.name}</DialogDescription>
      </DialogHeader>
      {notice && <div className="space-y-2 border-b bg-muted/60 px-4 py-3 text-sm">
        <p role={notice.error ? "alert" : "status"}>{notice.message}</p>
        {address && <div className="flex gap-2">
          <Input aria-label={t("address")} className="h-11 min-w-0" value={address} readOnly onFocus={e => e.target.select()} />
          <Button className="h-11" onClick={() => void copy(notice.address!)}><Copy aria-hidden />{t("copy")}</Button>
        </div>}
      </div>}
      <div key={change?.action ?? "list"} className="min-h-0 space-y-4 overflow-y-auto p-4 text-sm">
        {failed ? <div className="space-y-3">
          <p role="alert">{t("loadError")}</p>
          <Button variant="outline" onClick={() => refresh()}>{common("tryAgain")}</Button>
        </div> : !data ? <p role="status">{common("loading")}</p> : change ? <>
          <h3 className="break-words font-semibold">{"link" in change ? label(change.link) : t("all")}</h3>
          <p>{t("confirm." + change.action)}</p>
          {((change.action === "revoke-all" && hasCheckout) || ("link" in change && change.link.kind === "checkout")) &&
            <p className="text-muted-foreground">{t("checkoutHint")}</p>}
          {allowsExpiry && <>
            <label className="block space-y-2 font-medium">{t("expires")}
              <Input type="datetime-local" className="h-11" disabled={busy} value={expiry} onChange={e => setExpiry(e.target.value)} />
            </label>
            {invalidExpiry && <p role="alert" className="text-destructive">{t("future")}</p>}
            {expiry ? <Button variant="outline" className="h-11" disabled={busy} onClick={() => setExpiry("")}>{t("clear")}</Button>
              : <p className="text-muted-foreground">{t("unlimited")}</p>}
          </>}
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="outline" className="h-11" disabled={busy} onClick={() => setChange(undefined)}>{common("cancel")}</Button>
            <Button variant={allowsExpiry ? "default" : "destructive"} className="h-11"
              disabled={busy || (allowsExpiry && invalidExpiry) || (change.action === "expire" && !expiry && !change.link.expiresAt)}
              onClick={apply}>{busy ? common("loading") : t("submit." + change.action)}</Button>
          </div>
        </> : <>
          <p className="text-muted-foreground">{data.links.length ? t(archived ? "revokeOnly" : "hint") : t("empty")}</p>
          <ul className="space-y-3">
            {data.links.map(link => {
              const state = statusOf(link, now);
              const time = state === "revoked" ? link.revokedAt : link.expiresAt;
              return <li key={link.version} aria-label={label(link)} className="space-y-3 rounded-lg border p-3">
                <div className="flex items-start justify-between gap-2">
                  <h3 className="min-w-0 break-words font-semibold">{label(link)}</h3>
                  <Badge variant={state === "active" ? "default" : "secondary"}>{t(state)}</Badge>
                </div>
                <div className="space-y-1 text-muted-foreground">
                  {time ? <p>{t(state === "revoked" ? "removedAt" : "until", { date: dates.format(new Date(time)) })}</p>
                    : state === "active" && <p>{t("unlimited")}</p>}
                  {link.cancelled && <p>{t("cancelled")}</p>}
                  {link.returnStatus === "corrected" && <p>{t("correctedReturn")}</p>}
                  {link.returnStatus === "cancelled" && <p>{t("cancelledReturn")}</p>}
                  {link.kind === "checkout" && <p>{t("checkoutHint")}</p>}
                  {link.kind === "quotation" && !link.canRotate && <p>{t("archived")}</p>}
                </div>
                <div className="grid grid-cols-2 gap-2">
                  {!archived && publicAddress(link, now) && <Button className="h-11" variant="outline" onClick={() => void copy(link)}>{t("copy")}</Button>}
                  {!archived && state === "active" && <Button className="h-11" variant="outline" onClick={() => begin({ action: "expire", link })}>{t("expire")}</Button>}
                  {!archived && link.canRotate && <Button className="h-11" variant="outline" onClick={() => begin({ action: "rotate", link })}>{t("rotate")}</Button>}
                  {state !== "revoked" && <Button className="h-11 text-destructive" variant="ghost" onClick={() => begin({ action: "revoke", link })}>{t("revoke")}</Button>}
                </div>
              </li>;
            })}
          </ul>
        </>}
      </div>
      {!change && data && <div className="flex flex-wrap justify-between gap-2 border-t p-3">
        <Button variant="ghost" className="h-11" onClick={() => refresh()}><RefreshCw aria-hidden />{t("refresh")}</Button>
        {data.links.some(link => link.state !== "revoked") && <Button className="h-11 text-destructive" variant="outline"
          onClick={() => begin({ action: "revoke-all" })}>{t("all")}</Button>}
      </div>}
    </DialogContent>
  </Dialog>;
}
