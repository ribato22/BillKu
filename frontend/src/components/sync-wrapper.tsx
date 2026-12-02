"use client";

import { type ReactNode } from "react";
import { usePathname } from "next/navigation";
import { useAuth } from "./auth-provider";
import { SyncProvider } from "./sync-provider";

export function SyncWrapper({ children }: { children: ReactNode }) {
  const { business } = useAuth();
  const pathname = usePathname();
  const inDashboard = pathname === "/dashboard" || pathname.startsWith("/dashboard/");
  return business && inDashboard ? <SyncProvider key={business.id}>{children}</SyncProvider> : children;
}
