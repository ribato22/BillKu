import { generateId } from "./id";

export const API_BASE_URL = process.env.NEXT_PUBLIC_API_URL || "/api/v1";

export interface User {
  id: string;
  email: string;
  name?: string;
}

export interface Business {
  id: string;
  name: string;
  defaultCurrencyCode?: string;
}

export type BusinessRole = "owner" | "admin" | "staff" | "cashier" | "supervisor";

export function isRegisterRole(role?: BusinessRole | null) {
  return role === "cashier" || role === "supervisor";
}

export function dashboardHome(role?: BusinessRole | null) {
  return role === "owner" ? "/dashboard" : isRegisterRole(role) ? "/dashboard/pos" : "/dashboard/invoices";
}
export interface Membership extends Business { role: BusinessRole }
export interface SessionIdentity {
  user: User;
  business: Business;
  role: BusinessRole;
  memberships: Membership[];
}

export interface AuthResponse extends SessionIdentity {
  accessToken: string;
}

export interface LoginCredentials {
  email: string;
  password: string;
}

export interface RegisterData extends LoginCredentials {
  businessName: string;
}

// Shared only for invalidation. Never put credentials or cached identities here.
export const SESSION_CHANGE_KEY = "billku-session-change";
const SIGNED_OUT = "signed-out";
let session: AuthResponse | null = null;
let sessionMarker: string | null = null;
let revision = 0;
let leaving = false;
let refreshPromise: Promise<AuthResponse | null> | null = null;

function readMarker() {
  return window.localStorage.getItem(SESSION_CHANGE_KEY);
}

function currentSession() {
  return session && sessionMarker === readMarker() ? session : null;
}

async function authenticate(path: "login" | "register" | "accept-invite", body: LoginCredentials | RegisterData | (LoginCredentials & { token: string })) {
  const requestRevision = ++revision;
  const response = await fetch(`${API_BASE_URL}/auth/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify(body),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(result.message || (path === "login" ? "Login gagal" : "Registrasi gagal"));
  }
  if (requestRevision !== revision) throw new Error("Sesi telah berubah");
  const data: AuthResponse = result.data;
  if (!data?.user?.id || !data.business?.id || !data.accessToken) throw new Error("Sesi tidak valid");

  // The provider opens the dashboard in a fresh document after a successful login.
  // Old async work cannot gain access to a new identity in this document.
  leaveDocument();
  return data;
}

function leaveDocument() {
  ++revision;
  leaving = true;
  session = null;
  window.localStorage.setItem(SESSION_CHANGE_KEY, generateId());
}

function refreshSession(): Promise<AuthResponse | null> {
  if (leaving) return Promise.resolve(null);
  if (refreshPromise) return refreshPromise;
  const marker = readMarker();
  const requestRevision = revision;
  const previous = session;
  if (marker === SIGNED_OUT || (previous && marker !== sessionMarker)) return Promise.resolve(null);

  function expireSession() {
    if (!previous || revision !== requestRevision || marker !== readMarker()) return;
    ++revision;
    leaving = true;
    session = null;
    window.localStorage.setItem(SESSION_CHANGE_KEY, SIGNED_OUT);
    window.location.replace("/login");
  }

  refreshPromise = (async () => {
    try {
      const renewed = await fetch(`${API_BASE_URL}/auth/refresh`, {
        method: "POST", credentials: "include", cache: "no-store",
      });
      if (!renewed.ok) {
        if ([401, 403].includes(renewed.status)) expireSession();
        return null;
      }
      const payload = await renewed.json();
      if (payload.error?.code === "NO_REFRESH_TOKEN") expireSession();
      const token = payload.data?.accessToken;
      if (!token) return null;
      const me = await fetch(`${API_BASE_URL}/auth/me`, {
        headers: { Authorization: `Bearer ${token}` },
        credentials: "include", cache: "no-store",
      });
      if (!me.ok) {
        if ([401, 403].includes(me.status)) expireSession();
        return null;
      }
      const identity = (await me.json()).data;
      if (!identity?.business?.id || !identity.user?.id ||
          revision !== requestRevision || marker !== readMarker()) return null;
      if (previous && (previous.business.id !== identity.business.id || previous.user.id !== identity.user.id || previous.role !== identity.role)) {
        leaveDocument();
        window.location.reload();
        return null;
      }
      sessionMarker = marker;
      if (!Array.isArray(identity.memberships) || !identity.role) return null;
      session = { ...identity, accessToken: token };
      return session;
    } catch {
      return null;
    } finally {
      refreshPromise = null;
    }
  })();
  return refreshPromise;
}

export const authService = {
  getAccessToken(): string | null {
    return currentSession()?.accessToken ?? null;
  },

  getBusinessId(): string | null {
    return currentSession()?.business.id ?? null;
  },

  getBusinessName(): string {
    return currentSession()?.business.name ?? "";
  },

  login(credentials: LoginCredentials): Promise<AuthResponse> {
    return authenticate("login", credentials);
  },

  register(data: RegisterData): Promise<AuthResponse> {
    return authenticate("register", data);
  },

  acceptInvite(token: string, email: string, password: string) {
    return authenticate("accept-invite", { token, email, password });
  },

  async switchBusiness(businessId: string): Promise<AuthResponse> {
    const response = await this.fetchWithAuth("/auth/switch-business", {
      method: "POST", body: JSON.stringify({ businessId }),
    });
    if (!response.ok) throw new Error("Pergantian usaha gagal");
    const { data } = await response.json();
    if (data?.business?.id !== businessId || !data.role || !data.accessToken) throw new Error("Sesi usaha tidak valid");
    leaveDocument();
    return data;
  },

  getCacheScope(): string | null {
    const active = currentSession();
    if (!active) return null;
    return active.role === "owner" ? active.business.id : [active.business.id, active.user.id, active.role].join(":");
  },

  async logout(): Promise<void> {
    ++revision;
    leaving = true;
    session = null;
    // Enforce logout locally even if the network cannot clear the HttpOnly cookie.
    window.localStorage.setItem(SESSION_CHANGE_KEY, SIGNED_OUT);
    try {
      await fetch(`${API_BASE_URL}/auth/logout`, { method: "POST", credentials: "include" });
    } catch {
      // A later explicit login replaces the cookie and the logout marker.
    }
  },

  async getMe(): Promise<SessionIdentity | null> {
    return currentSession() ?? await refreshSession();
  },

  async checkMembership(): Promise<void> {
    if (currentSession() && navigator.onLine) await refreshSession();
  },

  async fetchWithAuth(url: string, options: RequestInit = {}): Promise<Response> {
    const active = currentSession();
    if (!active) throw new Error("Sesi tidak aktif");
    const requestRevision = revision;
    const headers = new Headers(options.headers);
    if (!headers.has("Content-Type") && options.body) headers.set("Content-Type", "application/json");

    const send = (token: string) => {
      headers.set("Authorization", `Bearer ${token}`);
      return fetch(`${API_BASE_URL}${url}`, { ...options, headers, credentials: "include" });
    };
    let response = await send(active.accessToken);
    if ((response.status === 401 || response.status === 403) && revision === requestRevision && currentSession()) {
      const renewed = await refreshSession();
      if (response.status === 401 && renewed && revision === requestRevision && currentSession()) response = await send(renewed.accessToken);
    }
    if (revision !== requestRevision || !currentSession()) throw new Error("Sesi telah berubah");
    return response;
  },
};
