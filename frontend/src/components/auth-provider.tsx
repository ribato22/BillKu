"use client";

import { createContext, useContext, useEffect, useState, useCallback, type ReactNode } from "react";
import { useRouter, usePathname } from "next/navigation";
import { useTranslations } from "next-intl";
import { authService, SESSION_CHANGE_KEY, type User, type Business, type Membership, type SessionIdentity } from "@/lib/auth";

interface AuthContextType {
  isAuthenticated: boolean;
  isLoading: boolean;
  user: User | null;
  business: Business | null;
  role: SessionIdentity["role"] | null;
  memberships: Membership[];
  switchBusiness: (businessId: string) => Promise<void>;
  login: (email: string, password: string) => Promise<void>;
  register: (email: string, password: string, businessName: string) => Promise<void>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

// Routes that don't require authentication
const PUBLIC_ROUTES = ["/login", "/register", "/", "/forgot-password", "/reset-password", "/accept-invite"];

export function AuthProvider({ children }: { children: ReactNode }) {
  const [identity, setIdentity] = useState<SessionIdentity | null>(null);
  const user = identity?.user ?? null;
  const business = identity?.business ?? null;
  const [isLoading, setIsLoading] = useState(true);
  const router = useRouter();
  const pathname = usePathname();
  const t = useTranslations("common");

  const isAuthenticated = !!user;
  const isPublicRoute = PUBLIC_ROUTES.includes(pathname) || /^\/(pay|i|r|retur|s|q)\/[^/]+\/?$/.test(pathname);

  // Check auth on mount
  useEffect(() => {
    let mounted = true;
    const initialMarker = localStorage.getItem(SESSION_CHANGE_KEY);
    function checkOtherTabs(event: StorageEvent | PageTransitionEvent) {
      if (event instanceof StorageEvent && event.key !== null && event.key !== SESSION_CHANGE_KEY) return;
      if (initialMarker !== localStorage.getItem(SESSION_CHANGE_KEY)) window.location.reload();
    }
    window.addEventListener("storage", checkOtherTabs);
    window.addEventListener("pageshow", checkOtherTabs);
    async function checkAuth() {
      try {
        const result = await authService.getMe();
        if (mounted && result) {
          setIdentity(result);
        }
      } catch (error) {
        console.error("Auth check failed:", error);
      } finally {
        if (mounted) setIsLoading(false);
      }
    }

    checkAuth();
    return () => {
      mounted = false;
      window.removeEventListener("storage", checkOtherTabs);
      window.removeEventListener("pageshow", checkOtherTabs);
    };
  }, []);

  useEffect(() => {
    if (!identity?.role || identity.role === "owner") return;
    const recheck = () => {
      if (document.visibilityState === "visible") void authService.checkMembership();
    };
    document.addEventListener("visibilitychange", recheck);
    window.addEventListener("online", recheck);
    const timer = window.setInterval(recheck, 60_000);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", recheck);
      window.removeEventListener("online", recheck);
    };
  }, [identity?.role]);

  // Redirect logic
  useEffect(() => {
    if (isLoading) return;

    if (!isAuthenticated && !isPublicRoute) {
      // Redirect to login if not authenticated and on protected route
      router.push("/login");
    } else if (isAuthenticated && (pathname === "/login" || pathname === "/register")) {
      // Redirect to dashboard if authenticated and on auth pages
      router.replace(identity?.role === "owner" ? "/dashboard" : "/dashboard/invoices");
    }
  }, [isAuthenticated, isLoading, isPublicRoute, pathname, router, identity?.role]);

  const login = useCallback(async (email: string, password: string) => {
    const result = await authService.login({ email, password });
    window.location.replace(result.role === "owner" ? "/dashboard" : "/dashboard/invoices");
  }, []);

  const register = useCallback(async (email: string, password: string, businessName: string) => {
    await authService.register({ email, password, businessName });
    window.location.replace("/dashboard");
  }, []);

  const switchBusiness = useCallback(async (businessId: string) => {
    const result = await authService.switchBusiness(businessId);
    window.location.replace(result.role === "owner" ? "/dashboard" : "/dashboard/invoices");
  }, []);

  const logout = useCallback(async () => {
    setIdentity(null);
    await authService.logout();
    window.location.replace("/login");
  }, []);

  return (
    <AuthContext.Provider
      value={{
        isAuthenticated,
        isLoading,
        user,
        business,
        role: identity?.role ?? null,
        memberships: identity?.memberships ?? [],
        switchBusiness,
        login,
        register,
        logout,
      }}
    >
      {isPublicRoute || (!isLoading && isAuthenticated)
        ? children
        : <p role="status" className="p-6">{t("loading")}</p>}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error("useAuth must be used within an AuthProvider");
  }
  return context;
}
