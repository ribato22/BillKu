"use client";

import { useEffect, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { authService } from "@/lib/auth";
import { formatMinor } from "@/lib/money";

export const base = "/bank-reconciliation";
export const pageSize = 20;

interface Currency {
  currencyCode: string;
  currencyMinorUnit: number;
}

export interface BankAllocation {
  invoiceId: string;
  invoiceNumber: string;
  amount: number;
  excess?: number;
  receiptNumber: string;
  receiptPublicId: string | null;
}

export interface AllocationEffect {
  invoiceNumber: string;
  previousAmount: number;
  amount: number;
  excess?: number;
  previousExcess?: number;
  receiptEffect: "keep" | "create" | "replace" | "cancel";
}

export interface BankEntry extends Currency {
  id: string;
  date: string;
  account: string;
  reference: string;
  description: string;
  amount: number;
  direction: "incoming" | "outgoing";
  status: "unmatched" | "matched" | "reversed";
  version: string;
  createdPayment: boolean;
  paymentDate?: string | null;
  invoiceId: string | null;
  invoiceNumber: string | null;
  receiptPublicId: string | null;
  recordKind: BankRecord["kind"] | "receipts" | "pos" | null;
  recordId: string | null;
  recordLabel: string | null;
  allocations?: BankAllocation[];
}

export interface BankRecord extends Currency {
  beforeOpening?: boolean;
  id: string;
  kind: "expense" | "supplierPayment" | "supplierRefund" | "customerRefund" | "posRefund" | "internalIn" | "internalOut";
  date: string;
  label: string;
  amount: number | string;
}

export interface SourceWarning {
  version: string;
  records: {
    kind: "internalIn" | "supplierRefund" | "pos"; date: string; label: string;
    possibleFee?: { amount: number; debit: number; currencyMinorUnit: number };
  }[];
}

export interface Candidate extends Currency {
  beforeOpening?: boolean;
  kind: "invoice" | "payment";
  id: string;
  paymentId: string | null;
  paymentDate?: string;
  nearbyVersion?: string;
  sourceWarning?: SourceWarning;
  receiptNumber?: string | null;
  invoiceNumber: string;
  customerName: string;
  remaining: number | string;
  excess?: number;
  reviewVersion?: string;
  reason: "recorded" | "reference" | "amount" | "manual";
}

// The API sends WIB calendar days as YYYY-MM-DD. Use UTC for both dates
// so the browser's timezone and daylight saving cannot shift a day.
export function BankDate({ date, statementDate, payment }: { date: string; statementDate?: string; payment?: boolean }) {
  const t = useTranslations("bankReconciliation");
  const locale = useLocale();
  const days = statementDate ? Math.abs(Date.parse(date) - Date.parse(statementDate)) / 86_400_000 : 0;
  return <span className="block tabular-nums">
    {t(statementDate ? payment ? "paymentDate" : "recordDate" : "statementDate")} ·{" "}
    <time dateTime={date}>{new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" }).format(new Date(date))} WIB</time>
    {days > 0 && <span className="font-medium text-amber-800 dark:text-amber-300"> · {t("daysApart", { days })}</span>}
  </span>;
}

export function money(value: number | string, unit: Currency, locale: string) {
  const digits = unit.currencyMinorUnit;
  return formatMinor(value, digits, new Intl.NumberFormat(locale, {
    style: "currency", currency: unit.currencyCode, minimumFractionDigits: digits, maximumFractionDigits: digits,
  }));
}

type Result<T> = { key: string; data: T[]; total: number; unmatched?: number; current?: T[]; error?: boolean };

export function useLedgerPage<T>(path: string, revision: number) {
  const key = revision + ":" + path;
  const [result, setResult] = useState<Result<T> | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    async function read() {
      try {
        const response = await authService.fetchWithAuth(path, { signal: controller.signal, cache: "no-store" });
        if (!response.ok) throw new Error();
        const { data, meta } = await response.json();
        if (!controller.signal.aborted) setResult({ key, data, total: meta.total, unmatched: meta.unmatched, current: meta.current });
      } catch {
        if (!controller.signal.aborted) setResult({ key, data: [], total: 0, error: true });
      }
    }
    void read();
    return () => controller.abort();
  }, [key, path]);
  return result?.key === key ? result : null;
}

export function Pagination({ total, page, onPage }: { total: number; page: number; onPage: (value: number) => void }) {
  const t = useTranslations("bankReconciliation");
  const common = useTranslations("common");
  const pages = Math.ceil(total / pageSize);
  if (pages <= 1) return null;
  return <div className="flex flex-wrap items-center justify-end gap-2">
    <span className="mr-auto text-sm text-muted-foreground">{t("page", { page, pages })}</span>
    <Button type="button" variant="outline" size="sm" disabled={page === 1} onClick={() => onPage(page - 1)}>{common("previous")}</Button>
    <Button type="button" variant="outline" size="sm" disabled={page >= pages} onClick={() => onPage(page + 1)}>{common("next")}</Button>
  </div>;
}
