"use client";

import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { liveQuery } from "dexie";
import { getBusinessDb } from "@/lib/db";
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
  const [pendingCount, setPendingCount] = useState(0);
  const [isSyncing, setIsSyncing] = useState(false);
  const [isOnline, setIsOnline] = useState(true);
  const [lastSyncResult, setLastSyncResult] = useState<SyncContextType["lastSyncResult"]>(null);
  const running = useRef(false);

  const sync = useCallback(async () => {
    if (!navigator.onLine || running.current) return;
    running.current = true;
    setIsSyncing(true);
    try {
      setLastSyncResult(await syncService.processQueue());
    } catch (error) {
      console.error("Sync failed:", error);
    } finally {
      running.current = false;
      setIsSyncing(false);
    }
  }, []);

  useEffect(() => {
    const db = getBusinessDb();
    let pending = 0;
    const flush = () => { if (pending) void sync(); };
    const subscription = liveQuery(() => db.syncQueue.count()).subscribe(count => {
      const added = count > pending;
      pending = count;
      setPendingCount(count);
      if (added) flush();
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
      window.clearInterval(interval);
      subscription.unsubscribe();
      window.removeEventListener("online", updateNetwork);
      window.removeEventListener("offline", updateNetwork);
    };
  }, [sync]);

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
