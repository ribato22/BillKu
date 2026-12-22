import { z } from "zod";
import { authService } from "@/lib/auth";
import { clearSubmission, readSubmission, retainSubmission } from "@/lib/submission-recovery";
import { bankAction, confirmedAction, type BankAction } from "./bank-action";

const id = z.string().regex(/^[a-z0-9_-]{1,128}$/i);
const version = z.string().regex(/^\d{1,10}\.[a-f0-9]{64}$/);
const confirmation = z.strictObject({
  requestId: z.uuidv4(), expectedVersion: version, reviewVersion: z.string().regex(/^[a-f0-9]{64}$/),
});
const ids = z.array(id).min(1).max(500).refine(list => new Set(list).size === list.length);
export const settlement = z.strictObject({
  entryId: id, date: z.iso.date(), amount: z.int().positive(),
  currencyCode: z.string().regex(/^[A-Z]{3}$/), currencyMinorUnit: z.int().min(0).max(9),
  body: z.union([
    confirmation.extend({ reason: z.string().trim().min(1).max(500) }),
    confirmation.extend({
      transactionIds: ids, fee: z.int().nonnegative(), qrisBatch: z.literal(true).optional(),
      refundIds: ids.optional(), reviewedRefunds: z.literal(true).optional(),
    }).refine(body => body.qrisBatch || (!body.refundIds && body.transactionIds.length <= 20)),
  ]),
});

export type Settlement = z.infer<typeof settlement> | BankAction;
// Preserve the original key and shape for pending POS requests. A single
// slot avoids overwriting a competing bank operation in another tab.
export const settlementKey = (scope: string) => "pos-bank:" + scope;

export function readSettlement(raw: string) {
  try {
    const item = z.union([settlement, bankAction]).parse(JSON.parse(raw));
    return JSON.stringify(item) === raw ? item : null;
  } catch { return null; }
}

function path(item: Settlement) {
  if ("action" in item) return "/bank-reconciliation/" + item.entryId + "/" + item.action;
  return "/bank-reconciliation/" + item.entryId + "/pos" + ("reason" in item.body ? "/unlink" : "");
}

const outcome = z.enum(["saved", "missing", "changed", "deleted"]);

async function currentOwner(key: string) {
  const session = await authService.getMe();
  return session?.role === "owner" && settlementKey(session.business.id + ":" + session.user.id) === key;
}

export async function checkSettlement(key: string, item: Settlement) {
  // These read-only endpoints compare the complete approved request, including
  // up to 500 receipts and refunds, without putting identifiers in the URL.
  if (!await currentOwner(key) || readSubmission(key) !== JSON.stringify(item)) {
    throw Error("Reference changed");
  }
  const res = await authService.fetchWithAuth(path(item) + "/status", {
    method: "POST", body: JSON.stringify(item.body), cache: "no-store", signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw Error("Status unavailable");
  return outcome.parse((await res.json()).data?.status);
}

async function submit(item: Settlement) {
  const res = await authService.fetchWithAuth(path(item), {
    method: "POST", body: JSON.stringify(item.body), signal: AbortSignal.timeout(30000),
  });
  const { data } = await res.clone().json();
  if ([400, 403, 404, 409, 422].includes(res.status)) return res;
  if (!res.ok || data?.id !== item.entryId || data.amount !== item.amount ||
      !version.safeParse(data.version).success ||
      parseInt(data.version, 10) !== parseInt(item.body.expectedVersion, 10) + 1 ||
      ("action" in item ? !confirmedAction(item, data) :
        "reason" in item.body ? data.status !== "unmatched" || data.recordKind !== null || data.recordId !== null :
        data.status !== "matched" || data.recordKind !== "pos" || data.recordId !== item.entryId)) {
    throw Error("Unconfirmed settlement");
  }
  return res;
}

export type SettlementAction = "new" | "check" | "retry" | "discard";
export const settlementEvent = "billku:pos-bank";

export async function recoverSettlement(key: string, item: Settlement, action: SettlementAction) {
  async function run() {
    if (action === "new") {
      if (!await currentOwner(key)) throw Error("Session changed");
      if (!retainSubmission(key, item, "new")) return "blocked" as const;
    } else {
      const status = await checkSettlement(key, item);
      if (!await currentOwner(key) || readSubmission(key) !== JSON.stringify(item)) throw Error("Reference changed");
      if (status === "saved" || action === "discard") {
        clearSubmission(key, item);
        return status === "saved" ? "saved" as const : "discarded" as const;
      }
      if (action !== "retry" || status !== "missing") return status;
    }
    const response = await submit(item);
    // A retry may race a new change in another tab. Keep the reference for
    // a fresh check unless the write succeeded or the first request failed.
    if (await currentOwner(key) && (action === "new" || response.ok)) clearSubmission(key, item);
    if (action === "new" && "action" in item) return response;
    return response.ok ? "saved" as const : response.status === 403 ? "denied" as const : "rejected" as const;
  }
  try {
    return navigator.locks ? await navigator.locks.request(key, run) : await run();
  } finally {
    window.dispatchEvent(new Event(settlementEvent));
  }
}
