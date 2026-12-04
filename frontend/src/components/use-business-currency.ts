"use client";

import { useEffect, useState } from "react";
import { useAuth } from "./auth-provider";
import { authService } from "@/lib/auth";
import { minorUnits } from "@/lib/money";

export interface InvoiceCurrency { code: string; minorUnit: number }

export function useBusinessCurrency(revision = 0) {
  const { business } = useAuth();
  const [result, setResult] = useState<{ businessId: string; currency: InvoiceCurrency } | null>(null);
  useEffect(() => {
    if (!business) return;
    const { id, defaultCurrencyCode } = business;
    let active = true;
    async function load() {
      const response = await authService.fetchWithAuth("/business");
      if (!response.ok) throw new Error("Currency unavailable");
      const { data } = await response.json();
      if (active && data.id === id && data.defaultCurrency) {
        setResult({ businessId: data.id, currency: data.defaultCurrency });
      }
    }
    load().catch(() => {
      if (active && !navigator.onLine && defaultCurrencyCode) {
        setResult({ businessId: id, currency: { code: defaultCurrencyCode, minorUnit: minorUnits(defaultCurrencyCode) } });
      }
    });
    return () => { active = false; };
  }, [business, revision]);
  if (result && result.businessId === business?.id) return result.currency;
  return null;
}
