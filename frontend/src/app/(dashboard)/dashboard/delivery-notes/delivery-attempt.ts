import { authService } from "@/lib/auth";
import { readSubmission } from "@/lib/submission-recovery";
import type { DeliveryNote } from "./confirm-delivery";

export interface DeliveryNoteItem {
  description: string; qty: number; unit: string; productId?: string; invoiceItemId?: string;
}

type Existing = { noteId: string; noteNumber: string; invoiceId: string; invoiceNumber: string };
export type DeliveryAttempt =
  | { action: "create"; invoiceNumber: string; body: {
    requestId: string; invoiceId: string; deliveryDate: string; recipient: string; address: string;
    notes: string; items: DeliveryNoteItem[];
  } }
  | Existing & { action: "confirm"; lines: string[];
    body: { matches: { deliveryItemId: string; invoiceItemId: string | null }[] } }
  | Existing & { action: "correct"; itemId: string; description: string; unit: string;
    body: { requestId: string; expectedQty: number; actualQty: number; reason: string } };

export type SaveDelivery = (attempt: DeliveryAttempt) => Promise<void>;

export function readDelivery(storageKey: string): DeliveryAttempt | null {
  try {
    const saved = readSubmission(storageKey);
    if (!saved) return null;
    const value: DeliveryAttempt = JSON.parse(saved);
    const valid = (id: string) => typeof id === "string" && /^[a-z0-9_-]+$/i.test(id);
    if (typeof value.invoiceNumber !== "string") return null;
    if (value.action === "create") {
      const { body } = value;
      return valid(body.invoiceId) && valid(body.requestId) && typeof body.recipient === "string" &&
        typeof body.deliveryDate === "string" && Array.isArray(body.items) && body.items.length &&
        body.items.every(item => typeof item.description === "string" && Number.isFinite(item.qty) && typeof item.unit === "string")
        ? value : null;
    }
    if (!valid(value.invoiceId) || !valid(value.noteId) || typeof value.noteNumber !== "string") return null;
    if (value.action === "confirm" && Array.isArray(value.lines) && value.lines.every(line => typeof line === "string") &&
      Array.isArray(value.body.matches) && value.body.matches.every(row =>
        valid(row.deliveryItemId) && (row.invoiceItemId === null || valid(row.invoiceItemId)))) return value;
    if (value.action === "correct" && valid(value.itemId) && valid(value.body.requestId) &&
      typeof value.description === "string" && typeof value.unit === "string" && typeof value.body.reason === "string" &&
      Number.isFinite(value.body.expectedQty) && Number.isFinite(value.body.actualQty)) return value;
    return null;
  } catch { return null; }
}

const base = "/delivery-notes";
export function postDelivery(attempt: DeliveryAttempt) {
  const path = attempt.action === "create" ? base : base + "/" + encodeURIComponent(attempt.noteId) +
    (attempt.action === "confirm" ? "/confirm" : "/items/" + encodeURIComponent(attempt.itemId) + "/corrections");
  return authService.fetchWithAuth(path, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(attempt.body),
  });
}

// Only the note itself identifies a confirmation. Confirming the same note
// again is safe on the server, but another tab may have chosen different lines.
export function deliveryStatus(attempt: DeliveryAttempt, note: DeliveryNote) {
  if (!note?.id || !note.noteNumber || !note.invoice?.id || !Array.isArray(note.items)) throw new Error();
  if (attempt.action === "create") {
    if (attempt.body.invoiceId !== note.invoice.id) throw new Error();
    return "saved";
  }
  if (attempt.noteId !== note.id || attempt.noteNumber !== note.noteNumber || attempt.invoiceId !== note.invoice.id) throw new Error();
  if (attempt.action === "confirm") {
    if (note.confirmedAt === null) return "missing";
    if (!note.confirmedAt) throw new Error();
    return attempt.body.matches.every(match =>
      note.items.some(line => line.id === match.deliveryItemId && line.invoiceItemId === match.invoiceItemId))
      ? "saved" : "changed";
  }
  const line = note.items.find(row => row.id === attempt.itemId);
  if (!line || !Array.isArray(line.corrections)) throw new Error();
  const correction = line.corrections.find(row => row.id === attempt.body.requestId);
  if (correction) return Number(correction.previousQty) === attempt.body.expectedQty &&
    Number(correction.actualQty) === attempt.body.actualQty && correction.reason === attempt.body.reason ? "saved" : "changed";
  return Number(line.corrections[0]?.actualQty ?? line.qty) === attempt.body.expectedQty ? "missing" : "changed";
}

export async function checkDelivery(attempt: DeliveryAttempt) {
  const path = attempt.action === "create"
    ? base + "/requests/" + encodeURIComponent(attempt.body.requestId) + "?invoiceId=" + encodeURIComponent(attempt.body.invoiceId)
    : base + "/" + encodeURIComponent(attempt.noteId);
  const response = await authService.fetchWithAuth(path, { method: "GET", cache: "no-store" });
  const { data, message } = await response.json();
  if (response.status === 404 && attempt.action !== "create" && message === "Surat jalan tidak ditemukan.") return "deleted";
  if (!response.ok) throw new Error();
  if (attempt.action !== "create") return deliveryStatus(attempt, data);
  if (data?.invoiceId && data.invoiceId !== attempt.body.invoiceId) throw new Error();
  if (data?.status === "saved" || data?.status === "deleted" || data?.status === "missing") return data.status;
  throw new Error();
}
