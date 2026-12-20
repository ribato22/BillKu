import { authService } from "@/lib/auth";
import { readSubmission } from "@/lib/submission-recovery";

export const closingEndpoint = "/reports/monthly-close";
export type ClosingReference = { action: "close" | "reopen"; month: string; requestId: string; reason?: string };

// A status check needs only this reference. Never reconstruct a write from
// browser storage. Older tabs may still have the complete original body.
export function readClosing(key: string): ClosingReference | null {
  try {
    const ref = JSON.parse(readSubmission(key) ?? "null");
    if (!ref || typeof ref.requestId !== "string" ||
        !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(ref.requestId) ||
        (ref.action !== "close" && ref.action !== "reopen") ||
        (ref.reason !== undefined && (typeof ref.reason !== "string" || ref.reason.length > 300)) ||
        typeof ref.month !== "string" || !/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(ref.month)) return null;
    return ref;
  } catch { return null; }
}

export async function checkClosing(ref: ClosingReference): Promise<"saved" | "missing"> {
  const response = await authService.fetchWithAuth(closingEndpoint + "/requests/" + encodeURIComponent(ref.requestId),
    { method: "GET", cache: "no-store" });
  if (!response.ok) throw new Error("Closing status unavailable");
  const data = (await response.json())?.data;
  if (data?.status === "missing") return "missing";
  if (data?.status === "saved" && typeof data.id === "string" && data.id &&
      data.month === ref.month && data.action === ref.action) return "saved";
  throw new Error("Unexpected closing result");
}
