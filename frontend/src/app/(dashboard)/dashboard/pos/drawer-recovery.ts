"use client";

import { useSyncExternalStore } from "react";
import { z } from "zod";
import { authService } from "@/lib/auth";
import { clearSubmission, readSubmission, retainSubmission } from "@/lib/submission-recovery";
import { isCurrentPosScope } from "./pos-scope";
import type { MinorAmount } from "@/lib/money";
import { money, type Translate } from "./types";

const id = z.string().regex(/^[a-z0-9_-]{1,128}$/i);
const version = z.string().regex(/^[a-f0-9]{64}$/);
const amount = z.union([z.int(), z.string().regex(/^-?\d+$/)]);
const balances = z.array(z.object({ id, account: z.string(), before: amount, after: amount }));
export type CounterBalances = z.infer<typeof balances>;
const sourcePreview = z.object({ sourceVersion: version, counterBalances: balances.optional() });
const shortage = z.object({ available: amount, required: amount, shortage: amount });
export const kinds = ["in", "out", "deposit", "expense"] as const;
export const attempt = z.object({
  sessionId: id, currencyCode: z.string().regex(/^[A-Z]{3}$/), currencyMinorUnit: z.int().min(0).max(6),
  body: z.object({
    requestId: z.uuidv4(), expectedVersion: version,
    kind: z.enum(kinds), amount: z.int().positive(), reason: z.string().min(1).max(500),
    counterAccountId: id.optional(), sourceVersion: version.optional(),
  }),
});
export type Attempt = z.infer<typeof attempt>;
const confirmation = z.object({
  requestId: z.uuidv4(), reviewVersion: version,
  reason: z.string().min(1).max(500), revision: z.int().nonnegative(),
});
export const changeAttempt = attempt.omit({ body: true }).extend({
  movementId: id, kind: z.enum(kinds),
  body: z.discriminatedUnion("action", [
    confirmation.extend({ action: z.literal("cancel") }),
    confirmation.extend({ action: z.literal("correct"), description: z.string().min(1).max(500),
      amount: z.int().positive(), counterAccountId: id.optional() }),
  ]),
});
export type ChangeAttempt = z.infer<typeof changeAttempt>;
export type MovementTerms = {
  amount: MinorAmount; description: string; counterAccountId: string | null; counterName: string | null;
};
type Change = {
  action: ChangeAttempt["body"]["action"]; before: MovementTerms; after: MovementTerms | null;
};
export type ChangePreview = Change & {
  id: string; reviewVersion: string; expectedBefore: MinorAmount; expectedAfter: MinorAmount;
  differenceBefore: MinorAmount | null; differenceAfter: MinorAmount | null;
  counterBalances?: CounterBalances;
};
export type Movement = Omit<Attempt["body"], "expectedVersion" | "sourceVersion" | "counterAccountId" | "amount"> & {
  id: string; sessionId: string; actorName: string; amount: string | number; createdAt: string;
  counterAccountId: string | null; counterName: string | null; revision: number; cancelledAt: string | null;
  original?: MovementTerms;
  history?: (Change & { actorName: string; at: string; reason: string; requestId: string; revision: number })[];
};
const event = "billku:pos-drawer";
function subscribe(update: () => void) {
  window.addEventListener("storage", update);
  window.addEventListener(event, update);
  return () => {
    window.removeEventListener("storage", update);
    window.removeEventListener(event, update);
  };
}

export function useDrawerRecovery(scope: string) {
  const key = "pos-drawer:" + scope;
  const changeKey = "pos-drawer-change:" + scope;
  const raw = useSyncExternalStore(subscribe, () => readSubmission(key), () => null);
  const changeRaw = useSyncExternalStore(subscribe, () => readSubmission(changeKey), () => null);
  try {
    return { key, changeKey, pending: raw === null ? null : attempt.parse(JSON.parse(raw)),
      change: changeRaw === null ? null : changeAttempt.parse(JSON.parse(changeRaw)), corrupt: false };
  } catch { return { key, changeKey, pending: null, change: null, corrupt: true }; }
}

function path(sessionId: string) {
  return "/pos/sessions/" + sessionId + "/drawer";
}

export function drawerRejection(result: { code?: string; message?: unknown }, currency: Parameters<typeof money>[0], t: Translate) {
  if (result.code !== "INSUFFICIENT_SOURCE_CASH") {
    return t(typeof result.message === "string" ? result.message : "Periksa kembali sif dan rekening.",
      "Movement rejected. Check the shift, amount and accounts.");
  }
  const message = t("Saldo kas asal tidak cukup.", "Insufficient cash in the source account.");
  // Supervisors receive the rejection without the owner's balance details.
  const details = shortage.safeParse(result);
  if (!details.success) return message;
  return message + " " + [t("Tersedia", "Available") + " " + money(currency, details.data.available),
    t("Dibutuhkan", "Required") + " " + money(currency, details.data.required),
    t("Kurang", "Shortfall") + " " + money(currency, details.data.shortage)].join(" · ");
}

export async function previewCashSource(item: Attempt, t: Translate) {
  const res = await authService.fetchWithAuth(path(item.sessionId) + "/preview", {
    method: "POST", body: JSON.stringify(item.body), signal: AbortSignal.timeout(20000),
  });
  const result = await res.json();
  if (!res.ok) return { error: drawerRejection(result, item, t) };
  const preview = sourcePreview.parse(result.data);
  if (preview.counterBalances && (preview.counterBalances.length !== 1 ||
      preview.counterBalances[0].id !== item.body.counterAccountId)) throw Error("Invalid source");
  return preview;
}

export async function listMovements(sessionId: string, signal: AbortSignal): Promise<Movement[]> {
  const res = await authService.fetchWithAuth(path(sessionId), { cache: "no-store", signal });
  if (!res.ok) throw Error("Drawer unavailable");
  const rows = (await res.json()).data;
  if (!Array.isArray(rows)) throw Error("Drawer unavailable");
  return rows;
}

export type Action = "new" | "check" | "resume" | "discard";

export function changePath(sessionId: string, movementId: string) {
  return path(sessionId) + "/" + movementId + "/change";
}

function changeMatches({ body }: ChangeAttempt, result: Change) {
  return result.action === body.action && (body.action === "cancel" ? result.after === null :
    String(result.after?.amount) === String(body.amount) && result.after?.description === body.description &&
    result.after.counterAccountId === (body.counterAccountId ?? null));
}

// Reuse the original shift, version and request ID even after a reload or shift close.
export async function postOrCheck(scope: string, key: string, item: Attempt | ChangeAttempt, action: Action, t: Translate) {
  const { sessionId, body } = item;
  const change = "movementId" in item;
  const lock = "pos-drawer:" + scope;
  const validScope = () => change ? authService.getCacheScope() === scope.split(":")[0] : isCurrentPosScope(scope);
  const run = async () => {
    if (!validScope()) throw Error("Session changed");
    let row: Movement | undefined;
    if (action === "check" || action === "discard") {
      const records = await listMovements(sessionId, AbortSignal.timeout(20000));
      if (change) {
        const movement = records.find(entry => entry.id === item.movementId);
        if (!movement || movement.sessionId !== sessionId || movement.kind !== item.kind ||
            (movement.history?.length ?? 0) !== movement.revision) throw Error("History unavailable");
        const entry = movement.history?.find(entry => entry.requestId === body.requestId);
        if (entry && (!changeMatches(item, entry) || entry.reason !== body.reason ||
            entry.revision !== item.body.revision + 1)) throw Error("Unconfirmed");
        if (entry) row = movement;
      } else row = records.find(entry => entry.requestId === body.requestId);
      if (!row && action === "discard" && validScope() && readSubmission(key) === JSON.stringify(item)) {
        clearSubmission(key, item);
        return { discarded: true };
      }
      if (!row) return { missing: true };
    } else {
      const otherKey = change ? lock : "pos-drawer-change:" + scope;
      if (readSubmission(otherKey) !== null || !retainSubmission(key, item, action)) {
        return { error: t("Periksa tab lain dan izin penyimpanan peramban.", "Check other tabs and browser storage permissions.") };
      }
      const response = await authService.fetchWithAuth(change ? changePath(sessionId, item.movementId) : path(sessionId), {
        method: "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(30000),
      });
      const result = await response.json();
      if ([400, 403, 404, 409, 422].includes(response.status)) {
        clearSubmission(key, item);
        return { error: drawerRejection(result, item, t) };
      }
      if (!response.ok) throw Error("Unconfirmed");
      if (change) {
        if (result.data?.id !== item.movementId || result.data.reviewVersion !== item.body.reviewVersion ||
            !changeMatches(item, result.data)) throw Error("Unconfirmed");
      } else row = result.data;
    }
    if (!validScope()) throw Error("Session changed");
    if (!change) {
      // A later correction may have changed the visible amount or account.
      const original = row?.original ?? row;
      if (!row?.id || row.sessionId !== sessionId || row.requestId !== body.requestId || row.kind !== item.body.kind ||
          String(original?.amount) !== String(item.body.amount) || (row.original?.description ?? row.reason) !== body.reason ||
          original?.counterAccountId !== (item.body.counterAccountId ?? null)) throw Error("Unconfirmed");
    }
    clearSubmission(key, item);
    if (change) window.dispatchEvent(new CustomEvent("billku:drawer-updated", { detail: sessionId }));
    return { saved: true };
  };
  try {
    return navigator.locks ? await navigator.locks.request(lock, run) : await run();
  } finally { window.dispatchEvent(new Event(event)); }
}
