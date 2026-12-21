"use client";

import { useSyncExternalStore } from "react";
import { z } from "zod";
import { authService } from "@/lib/auth";
import { clearSubmission, readSubmission, retainSubmission } from "@/lib/submission-recovery";
import { isCurrentPosScope } from "./pos-scope";
import type { Translate } from "./types";

const id = z.string().regex(/^[a-z0-9_-]{1,128}$/i);
export const kinds = ["in", "out", "deposit", "expense"] as const;
export const attempt = z.object({
  sessionId: id, currencyCode: z.string().regex(/^[A-Z]{3}$/), currencyMinorUnit: z.int().min(0).max(6),
  body: z.object({
    requestId: z.uuidv4(), expectedVersion: z.string().regex(/^[a-f0-9]{64}$/),
    kind: z.enum(kinds), amount: z.int().positive(), reason: z.string().min(1).max(500),
    counterAccountId: id.optional(),
  }),
});
export type Attempt = z.infer<typeof attempt>;
export type Movement = Omit<Attempt["body"], "expectedVersion" | "counterAccountId" | "amount"> & {
  id: string; sessionId: string; actorName: string; amount: string | number; createdAt: string;
  counterAccountId: string | null; counterName: string | null;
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
  const raw = useSyncExternalStore(subscribe, () => readSubmission(key), () => null);
  try {
    return { key, pending: raw === null ? null : attempt.parse(JSON.parse(raw)), corrupt: false };
  } catch { return { key, pending: null, corrupt: true }; }
}

function path(sessionId: string) {
  return "/pos/sessions/" + sessionId + "/drawer";
}

export async function listMovements(sessionId: string, signal: AbortSignal): Promise<Movement[]> {
  const res = await authService.fetchWithAuth(path(sessionId), { cache: "no-store", signal });
  if (!res.ok) throw Error("Drawer unavailable");
  const rows = (await res.json()).data;
  if (!Array.isArray(rows)) throw Error("Drawer unavailable");
  return rows;
}

export type Action = "new" | "check" | "resume" | "discard";

// Reuse the original shift, version and request ID even after a reload or shift close.
export async function postOrCheck(scope: string, key: string, item: Attempt, action: Action, t: Translate) {
  const { sessionId, body } = item;
  const run = async () => {
    if (!isCurrentPosScope(scope)) throw Error("Session changed");
    let row: Movement | undefined;
    if (action === "check" || action === "discard") {
      const records = await listMovements(sessionId, AbortSignal.timeout(20000));
      row = records.find(entry => entry.requestId === body.requestId);
      if (!row && action === "discard" && isCurrentPosScope(scope) && readSubmission(key) === JSON.stringify(item)) {
        clearSubmission(key, item);
        return { discarded: true };
      }
      if (!row) return { missing: true };
    } else {
      if (!retainSubmission(key, item, action)) {
        return { error: t("Periksa tab lain dan izin penyimpanan peramban.", "Check other tabs and browser storage permissions.") };
      }
      const response = await authService.fetchWithAuth(path(sessionId), {
        method: "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(30000),
      });
      const result = await response.json();
      if ([400, 403, 404, 409, 422].includes(response.status)) {
        clearSubmission(key, item);
        return { error: t(typeof result.message === "string" ? result.message : "Periksa kembali sif dan rekening.",
          "Movement rejected. Check the shift, amount and accounts.") };
      }
      if (!response.ok) throw Error("Unconfirmed");
      row = result.data;
    }
    if (!isCurrentPosScope(scope) || !row?.id || row.sessionId !== sessionId || row.requestId !== body.requestId ||
      row.kind !== body.kind || String(row.amount) !== String(body.amount) || row.reason !== body.reason ||
      row.counterAccountId !== (body.counterAccountId ?? null)) throw Error("Unconfirmed");
    clearSubmission(key, item);
    return { saved: true };
  };
  try {
    return navigator.locks ? await navigator.locks.request(key, run) : await run();
  } finally { window.dispatchEvent(new Event(event)); }
}
