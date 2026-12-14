"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { authService } from "@/lib/auth";
import { onCustomerLinksChange } from "@/lib/customer-link-events";

type LinkState =
  | { status: "loading" | "error" }
  | { status: "ready"; publicId: string | null; expiresAt?: string };

async function statementRequest(endpoint: string, method: "GET" | "POST" | "DELETE", signal?: AbortSignal, expectedPublicId?: string) {
  let response = await authService.fetchWithAuth(endpoint, {
    method, cache: "no-store", signal, body: expectedPublicId ? JSON.stringify({ expectedPublicId }) : undefined,
  });
  const stale = method === "DELETE" && response.status === 409;
  if (stale) response = await authService.fetchWithAuth(endpoint, { cache: "no-store", signal });
  if (!response.ok) throw new Error();
  const { data } = await response.json();
  if (data?.publicId !== null && (typeof data?.publicId !== "string" || !data.publicId)) throw new Error();
  return { data, stale };
}

export function CustomerStatementLink({ customerId, customerName }: { customerId: string; customerName: string }) {
  const t = useTranslations("customerStatement");
  return <Dialog>
    <DialogTrigger asChild>
      <Button variant="outline" size="sm" type="button">{t("title")}</Button>
    </DialogTrigger>
    <DialogContent className="sm:max-w-md">
      <DialogHeader>
        <DialogTitle>{t("shareTitle", { name: customerName })}</DialogTitle>
        <DialogDescription>{t("shareHint")}</DialogDescription>
      </DialogHeader>
      <StatementControls key={customerId} customerId={customerId} />
    </DialogContent>
  </Dialog>;
}

function StatementControls({ customerId }: { customerId: string }) {
  const t = useTranslations("customerStatement");
  const common = useTranslations("common");
  const [link, setLink] = useState<LinkState>({ status: "loading" });
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const [notice, setNotice] = useState<"copied" | "copyManually" | "revoked" | "changed" | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const requestVersion = useRef(0);
  const endpoint = "/customers/" + encodeURIComponent(customerId) + "/statement-link";

  const load = useCallback((method: "GET" | "POST" | "DELETE", signal?: AbortSignal, expectedPublicId?: string) => {
    const current = ++requestVersion.current;
    return statementRequest(endpoint, method, signal, expectedPublicId).then(({ data, stale }) => {
      if (signal?.aborted || requestVersion.current !== current) return;
      setLink({ status: "ready", publicId: data.publicId, expiresAt: data.expiresAt });
      if (method === "DELETE") setNotice(stale ? "changed" : "revoked");
    }).catch(() => {
      if (!signal?.aborted && requestVersion.current === current) setLink({ status: "error" });
    });
  }, [endpoint]);

  const request = useCallback((...args: Parameters<typeof load>) => {
    setLink({ status: "loading" });
    setNotice(null);
    setConfirmRevoke(false);
    return load(...args);
  }, [load]);

  useEffect(() => {
    const controller = new AbortController();
    void load("GET", controller.signal);
    const unsubscribe = onCustomerLinksChange(() => void request("GET", controller.signal));
    return () => { unsubscribe(); controller.abort(); };
  }, [load, request]);

  useEffect(() => {
    if (link.status !== "ready" || !link.expiresAt) return;
    const timer = window.setTimeout(() => void request("GET"), Math.min(86400_000, Math.max(0, Date.parse(link.expiresAt) - Date.now()) + 1));
    return () => window.clearTimeout(timer);
  }, [link, request]);

  async function copy(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      setNotice("copied");
    } catch {
      input.current?.focus();
      input.current?.select();
      setNotice("copyManually");
    }
  }

  if (link.status === "loading") return <p role="status">{common("loading")}</p>;
  if (link.status !== "ready") return <div className="space-y-3">
    <p role="alert">{t("linkError")}</p>
    <Button type="button" variant="outline" onClick={() => void request("GET")}>{common("tryAgain")}</Button>
  </div>;
  const url = link.publicId ? new URL("/s/" + encodeURIComponent(link.publicId), window.location.origin).href : null;
  return <div className="space-y-4">
    {url ? <>
      <label className="grid gap-2 text-sm font-medium">
        {t("linkLabel")}
        <Input readOnly value={url} ref={input} onFocus={event => event.currentTarget.select()} />
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" onClick={() => void copy(url)}>{t("copy")}</Button>
        <Button asChild variant="outline"><a href={url} target="_blank" rel="noopener noreferrer">{t("open")}</a></Button>
      </div>
      <div className="border-t pt-3">
        {confirmRevoke ? <div className="space-y-2">
          <p className="text-sm">{t("revokeHint")}</p>
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" variant="destructive" onClick={() => void request("DELETE", undefined, link.publicId!)}>{t("confirmRevoke")}</Button>
            <Button type="button" size="sm" variant="outline" onClick={() => setConfirmRevoke(false)}>{common("cancel")}</Button>
          </div>
        </div> : <Button type="button" variant="ghost" size="sm" onClick={() => setConfirmRevoke(true)}>{t("revoke")}</Button>}
      </div>
    </> : <Button type="button" onClick={() => void request("POST")}>{t("create")}</Button>}
    {notice && <p role="status" className="text-sm text-muted-foreground">{t(notice)}</p>}
  </div>;
}
