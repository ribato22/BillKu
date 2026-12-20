"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Loader2, RefreshCw } from "lucide-react";
import { CustomerDocument } from "@/components/customer-document";
import { Button } from "@/components/ui/button";
import { readPublicJson, type PublicReadState } from "@/lib/public-read";

export function usePublicDocument<T>(endpoint: string) {
  const [data, setData] = useState<T | null>(null);
  const [state, setState] = useState<PublicReadState>("loading");
  const [revision, setRevision] = useState(0);
  const reading = useRef<AbortController | null>(null);
  const refresh = useCallback(() => {
    reading.current?.abort();
    setData(null);
    setState("loading");
    setRevision(value => value + 1);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    reading.current = controller;
    const { signal } = controller;
    async function load() {
      const result = await readPublicJson<{ data: T }>(endpoint, signal, () => setState("retrying"));
      if (signal.aborted) return;
      if ("error" in result) setState(result.error);
      else if (result.value?.data) setData(result.value.data);
      else setState("failed");
    }
    void load();
    return () => controller.abort();
  }, [endpoint, revision]);

  return { data, setData, state, setState, refresh };
}

// Keep the reviewed version on screen only while checking an explicit action.
// Returning from another app starts a fresh read and invalidates that action.
export function useVerifiedDocument<T>(endpoint: string, onReset?: () => void) {
  const { data, setData, state, setState, refresh: reload } = usePublicDocument<T>(endpoint);
  const [checking, setChecking] = useState(false);
  const [changed, setChanged] = useState(false);
  const action = useRef<AbortController | null>(null);
  const invalidate = useCallback(() => {
    action.current?.abort();
    action.current = null;
    setChecking(false);
    setChanged(false);
    onReset?.();
  }, [onReset]);
  const refresh = useCallback(() => {
    invalidate();
    reload();
  }, [invalidate, reload]);

  useEffect(() => {
    let frame: number | undefined;
    function resume() {
      if (document.visibilityState !== "visible") {
        if (frame !== undefined) cancelAnimationFrame(frame);
        frame = undefined;
        invalidate();
        return;
      }
      if (frame !== undefined) return;
      refresh();
      frame = requestAnimationFrame(() => { frame = undefined; });
    }
    function restore(event: PageTransitionEvent) {
      if (event.persisted) resume();
    }
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("pageshow", restore);
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      action.current?.abort();
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("pageshow", restore);
    };
  }, [invalidate, refresh]);

  async function verify(): Promise<AbortSignal | null> {
    if (!data || document.visibilityState !== "visible") return null;
    action.current?.abort();
    const controller = new AbortController();
    action.current = controller;
    const { signal } = controller;
    setChecking(true);
    const result = await readPublicJson<{ data: T }>(endpoint, signal);
    if (signal.aborted || document.visibilityState !== "visible") return null;
    setChecking(false);
    if ("error" in result || !result.value?.data) {
      invalidate();
      setData(null);
      setState("error" in result ? result.error : "failed");
      return null;
    }
    if (JSON.stringify(result.value.data) !== JSON.stringify(data)) {
      invalidate();
      setData(result.value.data);
      setChanged(true);
      return null;
    }
    setChanged(false);
    return signal;
  }
  return { data, setData, state, refresh, checking, changed, verify };
}

interface StatusProps {
  state: PublicReadState;
  missing: string;
  missingHint?: string;
  retry: () => void;
}

export function PublicDocumentStatus({ state, missing, missingHint, retry }: StatusProps) {
  const t = useTranslations("publicRead");
  const common = useTranslations("common");
  if (state === "loading" || state === "retrying") {
    return <CustomerDocument>
      <div role="status" className="flex items-center gap-3">
        <Loader2 aria-hidden="true" className="size-5 shrink-0 text-primary motion-safe:animate-spin" />
        <div className="space-y-1">
          <p className="font-medium">{state === "loading" ? common("loading") : t("retrying")}</p>
          {state === "retrying" && <p className="text-sm text-muted-foreground">{t("retryHint")}</p>}
        </div>
      </div>
    </CustomerDocument>;
  }
  const hint = state === "missing" ? missingHint : t(state === "offline" ? "offlineHint" : "failedHint");
  return <CustomerDocument>
    <div role="alert" className="space-y-2">
      <h1 className="bk-title">{state === "missing" ? missing : t(state)}</h1>
      {hint && <p className="text-muted-foreground">{hint}</p>}
    </div>
    {state !== "missing" && <Button type="button" className="min-h-11" onClick={retry}>
      <RefreshCw aria-hidden="true" />{common("tryAgain")}
    </Button>}
  </CustomerDocument>;
}
