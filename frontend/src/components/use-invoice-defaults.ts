"use client";

import { useEffect, useState } from "react";
import { authService } from "@/lib/auth";
import { businessTaxFrom, type BusinessTax } from "@/lib/invoice-tax";
import type { InvoiceCurrency } from "./use-business-currency";

type Profile = BusinessTax & { id: string; defaultCurrency: InvoiceCurrency };
type Defaults = { currency: InvoiceCurrency; taxEnabled: boolean; taxRateBps: number };
const cacheKey = (id: string) => "billku:invoice-defaults:" + id;

/** Only the rate and currency for preparing an invoice are cached. */
export function rememberInvoiceDefaults(data: Profile, businessId: string): Defaults {
  const tax = businessTaxFrom(data, businessId);
  const currency = data.defaultCurrency;
  if (!currency?.code || !Number.isInteger(currency.minorUnit)) throw new Error("Currency unavailable");
  const defaults = { currency: { code: currency.code, minorUnit: currency.minorUnit },
    taxEnabled: tax.defaultTaxEnabled, taxRateBps: tax.defaultTaxRateBps };
  try { localStorage.setItem(cacheKey(businessId), JSON.stringify(defaults)); } catch { /* Storage is optional. */ }
  return defaults;
}

function offlineDefaults(businessId: string): Defaults | null {
  try {
    const cached = JSON.parse(localStorage.getItem(cacheKey(businessId)) ?? "null") as Defaults | null;
    if (cached?.currency?.code && Number.isInteger(cached.currency.minorUnit) && typeof cached.taxEnabled === "boolean" &&
      Number.isInteger(cached.taxRateBps) && cached.taxRateBps >= 0 && cached.taxRateBps <= 10000) return cached;
  } catch { /* A fresh response can restore the cache. */ }
  return null;
}

export function useInvoiceDefaults(businessId: string) {
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ revision: number; data: Defaults | null; offline: boolean } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    const reload = () => setRevision(n => n + 1);
    window.addEventListener("online", reload);
    window.addEventListener("offline", reload);
    async function load() {
      try {
        if (!navigator.onLine) throw new Error("Offline");
        const res = await authService.fetchWithAuth("/business", { signal: controller.signal, cache: "no-store" });
        if (!res.ok) throw new Error("Settings unavailable");
        const { data } = await res.json();
        if (!controller.signal.aborted) setResult({ revision, data: rememberInvoiceDefaults(data, businessId), offline: false });
      } catch {
        if (!controller.signal.aborted) {
          const offline = !navigator.onLine;
          setResult({ revision, data: offline ? offlineDefaults(businessId) : null, offline });
        }
      }
    }
    void load();
    return () => {
      controller.abort();
      window.removeEventListener("online", reload);
      window.removeEventListener("offline", reload);
    };
  }, [businessId, revision]);
  return { result: result?.revision === revision ? result : null, retry: () => setRevision(n => n + 1) };
}
