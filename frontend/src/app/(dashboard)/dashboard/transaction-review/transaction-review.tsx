"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, ClipboardList, RefreshCw } from "lucide-react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { useSync } from "@/components/sync-provider";
import { Button } from "@/components/ui/button";
import { useReview } from "./use-review";
import type { ReviewEntry } from "./entries";

type Result = Awaited<ReturnType<ReviewEntry["check"]>> | "failed";

export function TransactionReview() {
  const t = useTranslations("transactionReview");
  const { isOnline } = useSync();
  const { entries, refresh } = useReview();
  const [results, setResults] = useState<Record<string, Result>>({});
  const [busy, setBusy] = useState(false);
  const run = useRef<AbortController | null>(null);
  const section = useRef<HTMLElement>(null);
  const dates = new Intl.DateTimeFormat(useLocale(), { timeZone: "UTC", dateStyle: "medium" });

  useEffect(() => {
    if (location.hash === "#transaction-review") section.current?.focus();
    return () => run.current?.abort();
  }, []);

  async function checkAll() {
    if (run.current || !navigator.onLine) return;
    const controller = new AbortController();
    run.current = controller;
    const queue = refresh().values();
    setBusy(true);
    setResults({});
    async function checkNext() {
      for (const entry of queue) {
        if (controller.signal.aborted) return;
        const result = await entry.check().catch(() => "failed" as const);
        if (controller.signal.aborted) return;
        setResults(current => ({ ...current, [entry.id]: result }));
      }
    }
    try {
      // Bound concurrent status reads even after a long period offline.
      await Promise.all([checkNext(), checkNext(), checkNext()]);
    } finally {
      if (!controller.signal.aborted) {
        run.current = null;
        refresh();
        setBusy(false);
      }
    }
  }

  if (!entries.length) return null;
  return <section id="transaction-review" ref={section} tabIndex={-1} aria-labelledby="review-title"
    className="scroll-mt-20 border-y border-amber-500/50 bg-amber-50/60 px-4 text-sm dark:bg-amber-950/20 sm:px-6 print:hidden">
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-4">
      <div className="min-w-0 flex-1 basis-72">
        <div className="flex items-center gap-2">
          <ClipboardList aria-hidden className="size-5 shrink-0 text-amber-800 dark:text-amber-400" />
          <h2 id="review-title" className="text-base font-semibold">{t("title")}</h2>
          <span className="font-mono tabular-nums text-muted-foreground">{entries.length}</span>
        </div>
        <p className="mt-1 max-w-prose text-muted-foreground">{t("hint")}</p>
        {!isOnline && <p role="status" className="mt-1">{t("offline")}</p>}
      </div>
      <Button variant="outline" className="min-h-11 @max-sm:w-full" disabled={!isOnline || busy} onClick={checkAll}>
        <RefreshCw aria-hidden className={busy ? "motion-safe:animate-spin" : ""} />{t(busy ? "checking" : "check")}
      </Button>
    </div>
    <ul className="max-h-72 divide-y overflow-y-auto border-t" aria-live="polite" aria-busy={busy}>
      {entries.map(entry => {
        const result = results[entry.id];
        return <li key={entry.id}>
          <Link href={entry.href} prefetch={false}
            className="flex min-h-14 items-center justify-between gap-3 rounded-sm py-3 outline-offset-[-2px] hover:bg-secondary/60">
            <div className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-4 gap-y-1 wrap-anywhere">
              <div>
                <div className="font-semibold">{t(entry.kind)}</div>
                {(entry.label || entry.date) && <span className="text-xs tabular-nums text-muted-foreground">
                  {[entry.label, entry.date && dates.format(new Date(entry.date))].filter(Boolean).join(" · ")}
                </span>}
              </div>
              <span className={result === "failed" ? "text-sm text-destructive" : "text-sm font-medium"}>
                {t(result ?? "unknown")}
              </span>
            </div>
            <ArrowUpRight aria-hidden className="size-4 shrink-0" />
          </Link>
        </li>;
      })}
    </ul>
  </section>;
}
