import { authService } from "@/lib/auth";

// The key includes the business and user. Keep older tab-only attempts readable
// until the original submission is resolved or explicitly discarded.
export function readSubmission(key: string): string | null {
  try { return localStorage.getItem(key) ?? sessionStorage.getItem(key); }
  catch { return null; }
}

export function retainSubmission(key: string, value: object, mode: "new" | "resume") {
  const encoded = JSON.stringify(value);
  try {
    const shared = localStorage.getItem(key);
    const saved = shared ?? sessionStorage.getItem(key);
    // A different tab may have resolved or discarded the draft since the
    // status check. Never recreate a missing draft from stale component state.
    if (mode === "resume" ? saved !== encoded : saved !== null) return false;
    if (shared === null) {
      localStorage.setItem(key, encoded);
      if (saved === encoded) sessionStorage.removeItem(key);
    }
    return true;
  } catch { return false; }
}

export function clearSubmission(key: string, value: object) {
  const encoded = JSON.stringify(value);
  for (const store of ["localStorage", "sessionStorage"] as const) {
    try {
      // Never clear a different submission started in a second tab.
      if (window[store].getItem(key) === encoded) window[store].removeItem(key);
    } catch { /* A later status check can confirm a retained reference. */ }
  }
}

export async function checkSubmission(path: string) {
  const res = await authService.fetchWithAuth(path, { method: "GET", cache: "no-store" });
  if (!res.ok) throw new Error("Status unavailable");
  const data = (await res.json())?.data;
  const status: unknown = data?.status;
  if (status === "saved" || status === "deleted" || status === "missing") {
    const orderId: string | null = typeof data.orderId === "string" ? data.orderId : null;
    return { status, orderId } as const;
  }
  throw new Error("Unknown submission status");
}
