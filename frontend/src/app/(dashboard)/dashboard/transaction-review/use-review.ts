"use client";

import { useCallback, useEffect, useState } from "react";
import { useAuth } from "@/components/auth-provider";
import { reviewEntries, type ReviewEntry } from "./entries";

export function useReview() {
  const { business, user, role } = useAuth();
  const businessId = business?.id, userId = user?.id;
  const read = useCallback(() => role === "owner" && businessId && userId
    ? reviewEntries(businessId, userId) : [], [businessId, userId, role]);
  // Both consumers are keyed by business and user. A storage event is sent
  // only to other tabs, so read again on return and just before closing.
  const [entries, setEntries] = useState<ReviewEntry[]>(read);
  const refresh = useCallback(() => {
    const current = read();
    setEntries(current);
    return current;
  }, [read]);

  useEffect(() => {
    window.addEventListener("storage", refresh);
    window.addEventListener("pageshow", refresh);
    window.addEventListener("focus", refresh);
    window.addEventListener("online", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.removeEventListener("storage", refresh);
      window.removeEventListener("pageshow", refresh);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("online", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [refresh]);
  return { entries, refresh };
}

// Include undated adjustments conservatively. Their posting period may
// depend on the original record, which isn't always held in the browser.
export function throughMonth(entries: ReviewEntry[], month: string) {
  return entries.filter(row => !row.date || row.date.slice(0, 7) <= month).map(row => row.id).sort();
}
