"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { authService } from "@/lib/auth";

type LinkState =
  | { status: "loading" | "error" }
  | { status: "ready"; publicId: string | null };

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
  const [notice, setNotice] = useState<"copied" | "copyManually" | "revoked" | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const endpoint = "/customers/" + encodeURIComponent(customerId) + "/statement-link";

  const request = useCallback(async (method: "GET" | "POST" | "DELETE", signal?: AbortSignal) => {
    setLink({ status: "loading" });
    setNotice(null);
    setConfirmRevoke(false);
    try {
      const response = await authService.fetchWithAuth(endpoint, { method, cache: "no-store", signal });
      if (!response.ok) throw new Error();
      const { data } = await response.json();
      if (data?.publicId !== null && (typeof data?.publicId !== "string" || !data.publicId)) throw new Error();
      if (signal?.aborted) return;
      setLink({ status: "ready", publicId: data.publicId });
      if (method === "DELETE") setNotice("revoked");
    } catch {
      if (!signal?.aborted) setLink({ status: "error" });
    }
  }, [endpoint]);

  useEffect(() => {
    const controller = new AbortController();
    void request("GET", controller.signal);
    return () => controller.abort();
  }, [request]);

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
            <Button type="button" size="sm" variant="destructive" onClick={() => void request("DELETE")}>{t("confirmRevoke")}</Button>
            <Button type="button" size="sm" variant="outline" onClick={() => setConfirmRevoke(false)}>{common("cancel")}</Button>
          </div>
        </div> : <Button type="button" variant="ghost" size="sm" onClick={() => setConfirmRevoke(true)}>{t("revoke")}</Button>}
      </div>
    </> : <Button type="button" onClick={() => void request("POST")}>{t("create")}</Button>}
    {notice && <p role="status" className="text-sm text-muted-foreground">{t(notice)}</p>}
  </div>;
}
