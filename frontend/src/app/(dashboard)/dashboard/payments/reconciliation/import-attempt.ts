import { useEffect, useMemo, useSyncExternalStore } from "react";
import { z } from "zod";
import { authService } from "@/lib/auth";
import { readSubmission, retainSubmission } from "@/lib/submission-recovery";

export const importKey = (scope: string) => "bank-import-csv:" + scope;
export const changeKey = (scope: string) => "bank-import:" + scope;
const event = "billku:bank-import";
const id = z.string().regex(/^[a-z0-9_-]{1,128}$/i);
const account = z.string().min(1).max(80);
const review = z.strictObject({ requestId: z.uuidv4(), reviewVersion: z.string().regex(/^[a-f0-9]{64}$/) });
const count = z.int().positive();
const upload = z.strictObject({ kind: z.literal("import"), count, body: review });
const revised = review.extend({ revision: z.int().nonnegative(), reason: z.string().trim().min(1).max(500) });
const change = z.strictObject({
  id, source: account, count, target: account.nullable(),
  body: z.discriminatedUnion("action", [
    revised.extend({ action: z.literal("move"), accountId: id, acceptWarnings: z.literal(true).optional() }),
    revised.extend({ action: z.literal("cancel") }),
  ]),
});
const imported = z.object({ imported: z.int().nonnegative(), duplicates: z.int().nonnegative(),
  excluded: z.int().nonnegative().default(0) });
const status = z.enum(["saved", "missing", "changed", "deleted"]);
export type Imported = z.infer<typeof imported>;
export type UploadBody = z.infer<typeof review> & { csv: string; mapping: object; account: string };
export type ImportChange = z.infer<typeof change>;
export type ImportAttempt = z.infer<typeof upload> | (ImportChange & { kind: "move" | "cancel" });
type Result = { status: z.infer<typeof status>; result?: Imported };
export class ImportRejected extends Error {}
export class StorageUnavailable extends Error {}

function parse(key: string, raw: string): ImportAttempt | null {
  try {
    const stored = JSON.parse(raw);
    if (key.startsWith(importKey(""))) return upload.parse(stored);
    // Earlier tabs stored the same reviewed change without a kind tag.
    const { kind, ...fields } = stored;
    const item = change.parse(fields);
    if ((kind !== undefined && kind !== item.body.action) ||
        (item.body.action === "move") !== (item.target !== null)) return null;
    return { ...item, kind: item.body.action };
  } catch { return null; }
}

export function readImportAttempt(key: string) {
  const raw = readSubmission(key);
  return raw === null ? null : parse(key, raw);
}

function subscribe(update: () => void) {
  window.addEventListener("storage", update);
  window.addEventListener(event, update);
  return () => {
    window.removeEventListener("storage", update);
    window.removeEventListener(event, update);
  };
}

export function useImportAttempt(key: string) {
  const raw = useSyncExternalStore(subscribe, () => readSubmission(key), () => null);
  const pending = useMemo(() => raw === null ? null : { key, raw, item: parse(key, raw) }, [key, raw]);
  useEffect(() => {
    // Preserve a valid tab-only reference across subsequent tab closures.
    if (pending?.item) retainSubmission(key, JSON.parse(pending.raw), "resume");
  }, [key, pending]);
  return pending;
}

async function verify(key: string, item: ImportAttempt, raw: string | null) {
  const current = await authService.getMe();
  const scope = current && current.business.id + ":" + current.user.id;
  if (!scope || current?.role !== "owner" || key !== (item.kind === "import" ? importKey(scope) : changeKey(scope)) ||
      readSubmission(key) !== raw || (raw !== null && JSON.stringify(parse(key, raw)) !== JSON.stringify(item))) {
    throw new StorageUnavailable();
  }
}

export function forgetImport(key: string, raw: string) {
  for (const store of ["localStorage", "sessionStorage"] as const) {
    try {
      if (window[store].getItem(key) === raw) window[store].removeItem(key);
    } catch { /* Never remove a different request or report a successful discard prematurely. */ }
  }
  window.dispatchEvent(new Event(event));
  if (readSubmission(key) === raw) throw new StorageUnavailable();
}

function endpoint(item: ImportAttempt) {
  return "/bank-reconciliation/" + (item.kind === "import" ? "import" : "imports/" + item.id + "/change");
}

function confirmed(item: ImportAttempt, data: unknown): Result {
  if (item.kind !== "import") return { status: "saved" };
  const result = imported.parse(data);
  if (result.imported + result.duplicates !== item.count) throw Error("Unexpected import totals");
  return { status: "saved", result };
}

// A check cannot write or clear the reference. Ringkasan uses this same path.
export async function checkImportAttempt(key: string, item: ImportAttempt): Promise<Result> {
  const raw = readSubmission(key);
  if (raw === null) throw new StorageUnavailable();
  await verify(key, item, raw);
  const response = await authService.fetchWithAuth(endpoint(item) + "/status", {
    method: "POST", body: JSON.stringify(item.body), cache: "no-store", signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw Error("Import status unavailable");
  const data = (await response.json()).data;
  const state = status.parse(data?.status);
  if (item.kind === "import" && state === "deleted") throw Error("Unknown import status");
  await verify(key, item, raw);
  return state === "saved" ? confirmed(item, data.result) : { status: state };
}

export async function runImport(key: string, input: ImportAttempt, action: "new" | "check" | "retry" | "discard", file?: UploadBody) {
  async function run(): Promise<Result | { status: "discarded" }> {
    const item = parse(key, JSON.stringify(input));
    if (!item) throw new StorageUnavailable();
    let raw = readSubmission(key);
    if (action === "new") {
      await verify(key, item, null);
      if (!retainSubmission(key, item, "new")) throw new StorageUnavailable();
      raw = JSON.stringify(item);
    } else {
      if (raw === null) throw new StorageUnavailable();
      const result = await checkImportAttempt(key, item);
      if (result.status === "saved" || action === "discard") {
        forgetImport(key, raw);
        return result.status === "saved" ? result : { status: "discarded" };
      }
      if (action !== "retry" || result.status !== "missing") return result;
    }
    // Only the open tab has the reviewed file. Never persist CSV data or send
    // it to a status endpoint, including on the explicit retry path.
    if (item.kind === "import" && (file?.requestId !== item.body.requestId ||
        file.reviewVersion !== item.body.reviewVersion)) throw new StorageUnavailable();
    await verify(key, item, raw);
    const response = await authService.fetchWithAuth(endpoint(item), {
      method: "POST", body: JSON.stringify(item.kind === "import" ? file : item.body), signal: AbortSignal.timeout(30000),
    });
    const data = await response.json();
    await verify(key, item, raw);
    if (!response.ok) {
      if ([400, 403, 404, 409, 422].includes(response.status)) {
        if (action === "new") forgetImport(key, raw);
        throw new ImportRejected(Array.isArray(data.message) ? data.message.join(" ") : data.message ?? "");
      }
      throw Error("Unknown import result");
    }
    if (item.kind !== "import" && data.data?.id !== item.id) throw Error("Unexpected import change");
    const result = confirmed(item, data.data);
    forgetImport(key, raw);
    return result;
  }
  try {
    return navigator.locks ? await navigator.locks.request(key, run) : await run();
  } finally { window.dispatchEvent(new Event(event)); }
}
