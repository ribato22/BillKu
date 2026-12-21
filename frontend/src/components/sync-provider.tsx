"use client";

import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { liveQuery } from "dexie";
import { useLocale, useTranslations } from "next-intl";
import { toast } from "sonner";
import { authService } from "@/lib/auth";
import { getBusinessDb } from "@/lib/db";
import { refreshProducts } from "@/lib/db/remote-cache";
import { syncService } from "@/lib/db/sync";

interface SyncContextType {
  pendingCount: number;
  isSyncing: boolean;
  isOnline: boolean;
  lastSyncResult: { success: number; failed: number } | null;
  sync: () => Promise<void>;
}

const SyncContext = createContext<SyncContextType | undefined>(undefined);

export function SyncProvider({ children }: { children: React.ReactNode }) {
  const t = useTranslations("products");
  const locale = useLocale();
  const [pendingCount, setPendingCount] = useState(0);
  const [isSyncing, setIsSyncing] = useState(false);
  const [isOnline, setIsOnline] = useState(true);
  const [lastSyncResult, setLastSyncResult] = useState<SyncContextType["lastSyncResult"]>(null);
  const requestSync = useRef<() => Promise<void>>(async () => {});
  const sync = useCallback(() => requestSync.current(), []);

  useEffect(() => {
    const db = getBusinessDb();
    let active = true;
    let running = false;
    let requested = false;
    const canSync = () => active && navigator.onLine && authService.getCacheScope() === db.cacheScope;
    async function drain() {
      if (!canSync()) return;
      requested = true;
      if (running) return;
      running = true;
      setIsSyncing(true);
      try {
        // A reconnect or an edit can arrive after processQueue has read its batch.
        do {
          requested = false;
          const result = await syncService.processQueue();
          if (active && authService.getCacheScope() === db.cacheScope) {
            setLastSyncResult(result);
            if (result.deletedProducts) toast.success(t("deleteSuccess"));
            for (const name of result.blockedProducts) {
              toast.error(t("deleteBlocked", { name: name || t("title") }));
            }
            for (const name of result.blockedTracking) {
              toast.warning(t("trackingBlocked", { name: name || t("title") }));
            }
            for (const name of result.blockedCosts) {
              toast.warning(locale === "id"
                ? `Nilai stok ${name} berubah. Tinjau harga perolehan di Produk.`
                : `The inventory value for ${name} changed. Review the cost in Products.`);
            }
            // Refresh stock and recover products queued by older versions without a snapshot.
            if (result.blockedProducts.length || result.blockedTracking.length || result.blockedCosts.length) await refreshProducts();
          }
        } while (requested && canSync());
      } catch (error) {
        console.error("Sync failed:", error);
      } finally {
        running = false;
        if (active) setIsSyncing(false);
      }
    }
    requestSync.current = drain;
    let pending = 0;
    let lastId = 0;
    const flush = () => { if (pending) void drain(); };
    const subscription = liveQuery(() => db.transaction("r", db.syncQueue, async () => {
      const [newest] = await db.syncQueue.orderBy("id").reverse().limit(1).primaryKeys();
      return { count: await db.syncQueue.count(), newest: newest ?? 0 };
    })).subscribe(({ count, newest }) => {
      pending = count;
      setPendingCount(count);
      // An acknowledgment can remove one row at the same time another is added.
      // A failed request updates its existing row and waits for the next retry.
      if (newest > lastId) {
        lastId = newest;
        flush();
      }
    });
    const updateNetwork = () => {
      setIsOnline(navigator.onLine);
      flush();
    };
    updateNetwork();
    window.addEventListener("online", updateNetwork);
    window.addEventListener("offline", updateNetwork);
    const interval = window.setInterval(flush, 30_000);
    return () => {
      active = false;
      window.clearInterval(interval);
      subscription.unsubscribe();
      window.removeEventListener("online", updateNetwork);
      window.removeEventListener("offline", updateNetwork);
    };
  }, [t, locale]);

  return (
    <SyncContext.Provider value={{ pendingCount, isSyncing, isOnline, lastSyncResult, sync }}>
      {children}
    </SyncContext.Provider>
  );
}

export function useSync() {
  const context = useContext(SyncContext);
  if (!context) throw new Error("useSync must be used within a SyncProvider");
  return context;
}
