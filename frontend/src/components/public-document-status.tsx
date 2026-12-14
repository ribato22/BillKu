"use client";

import { useCallback, useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { Loader2, RefreshCw } from "lucide-react";
import { CustomerDocument } from "@/components/customer-document";
import { Button } from "@/components/ui/button";
import { readPublicJson, type PublicReadState } from "@/lib/public-read";

export function usePublicDocument<T>(endpoint: string) {
  const [data, setData] = useState<T | null>(null);
  const [state, setState] = useState<PublicReadState>("loading");
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => {
    setData(null);
    setState("loading");
    setRevision(value => value + 1);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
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

  return { data, setData, state, refresh };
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
      <h1 className="text-xl font-semibold">{state === "missing" ? missing : t(state)}</h1>
      {hint && <p className="text-muted-foreground">{hint}</p>}
    </div>
    {state !== "missing" && <Button type="button" className="min-h-11" onClick={retry}>
      <RefreshCw aria-hidden="true" />{common("tryAgain")}
    </Button>}
  </CustomerDocument>;
}
