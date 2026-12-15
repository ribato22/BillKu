"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { z } from "zod";
import { useLocale } from "next-intl";
import { useAuth } from "@/components/auth-provider";
import { authService } from "@/lib/auth";

const attempt = z.object({
  idempotencyKey: z.uuidv4(),
  invoiceNumber: z.string(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  digits: z.int().min(0).max(20),
  amount: z.int().positive(),
  date: z.string(),
  method: z.enum(["transfer", "cash", "qris", "other"]),
  cashAccountId: z.string(),
  note: z.string(),
  expectedRemaining: z.int().positive().optional(),
});

export type PaymentAttempt = z.infer<typeof attempt>;
const prefix = (scope: string) => "billku:payment:v2:" + scope + ":";
export const attemptKey = (scope: string, id: string) => prefix(scope) + id;
const legacy = (id: string) => "billku:payment-attempt:" + authService.getCacheScope() + ":" + id;

// Before v2.5 a tab kept only a reference and an account. Resolve those
// references too, without manufacturing a payment from incomplete data.
export function readAttempt(scope: string, id: string) {
  const raw = localStorage.getItem(attemptKey(scope, id));
  if (raw !== null) {
    const fields = attempt.parse(JSON.parse(raw));
    return { key: fields.idempotencyKey, account: fields.cashAccountId, fields };
  }
  const key = sessionStorage.getItem(legacy(id));
  if (key) return { key: z.uuidv4().parse(key), account: sessionStorage.getItem(legacy(id) + ":account") ?? "", fields: null };
  return null;
}

export function saveAttempt(scope: string, id: string, value: PaymentAttempt) {
  const row = attemptKey(scope, id);
  const previous = readAttempt(scope, id);
  if (previous && previous.key !== value.idempotencyKey) return false;
  localStorage.setItem(row, JSON.stringify(attempt.parse(value)));
  return true;
}

export function clearAttempt(scope: string, id: string, key: string) {
  try {
    if (readAttempt(scope, id)?.key === key) localStorage.removeItem(attemptKey(scope, id));
    if (sessionStorage.getItem(legacy(id)) === key) {
      sessionStorage.removeItem(legacy(id));
      sessionStorage.removeItem(legacy(id) + ":account");
    }
  } catch { /* A later read can still resolve the same key. */ }
}

export function PendingPaymentLinks() {
  const { user, business } = useAuth();
  const english = useLocale() === "en";
  const scope = user && business ? user.id + ":" + business.id : "";
  const [entries, setEntries] = useState<{ scope: string; id: string; number: string }[]>([]);
  useEffect(() => {
    if (!scope) return;
    function list() {
      const rows = [];
      try {
        for (const key of Object.keys(localStorage)) {
          if (!key.startsWith(prefix(scope))) continue;
          const id = key.slice(prefix(scope).length);
          const number = readAttempt(scope, id)?.fields?.invoiceNumber;
          if (number) rows.push({ scope, id, number });
        }
      } catch { /* Leave payment history available if storage is blocked. */ }
      setEntries(rows);
    }
    list();
    window.addEventListener("storage", list);
    return () => window.removeEventListener("storage", list);
  }, [scope]);
  return entries.filter(row => row.scope === scope).map(row =>
    <Link key={row.id} href={"/dashboard/payments/new?invoiceId=" + encodeURIComponent(row.id)}
      className="flex min-h-11 items-center border-y border-dashed py-2 text-sm font-semibold text-primary underline wrap-anywhere">
      {english ? "Check unconfirmed payment" : "Periksa pembayaran yang belum terkonfirmasi"} · {row.number}
    </Link>);
}
