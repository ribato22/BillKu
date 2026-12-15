import { useRef, useState } from "react";
import { z } from "zod";
import { generateId } from "@/lib/id";
import { discountInputSchema } from "@/lib/invoice-discount";
import { jakartaDay } from "@/lib/jakarta-date";

const draftSchema = z.object({
  clientRequestId: z.uuidv4(),
  unconfirmed: z.boolean(),
  customer: z.object({ id: z.string(), name: z.string() }).nullable(),
  issueDate: z.string(),
  dueDate: z.string(),
  notes: z.string().max(4000),
  overrideRate: z.string().nullable(),
  discount: discountInputSchema.optional(),
  defaults: z.object({
    currency: z.object({ code: z.string().regex(/^[A-Z]{3}$/), minorUnit: z.int().min(0).max(20) }),
    taxEnabled: z.boolean(),
    taxRateBps: z.int().min(0).max(10000),
  }).nullable(),
  items: z.array(z.object({
    tempId: z.string(), productId: z.string(), description: z.string(),
    qty: z.string(), unitPrice: z.int().nonnegative(),
  })),
});

type Draft = z.infer<typeof draftSchema>;
type Status = "empty" | "restored" | "saved" | "unavailable" | "changed";

function blankDraft(): Draft {
  const now = Date.now();
  return {
    clientRequestId: generateId(), unconfirmed: false, customer: null,
    issueDate: jakartaDay.format(now), dueDate: jakartaDay.format(now + 30 * 86_400_000),
    notes: "", overrideRate: null, defaults: null, items: [],
  };
}

function readDraft(key: string): { draft: Draft; raw: string | null; status: Status } {
  let raw = null;
  try {
    raw = localStorage.getItem(key);
    if (raw !== null) return { draft: draftSchema.parse(JSON.parse(raw)), raw, status: "restored" };
    return { draft: blankDraft(), raw, status: "empty" };
  } catch {
    return { draft: blankDraft(), raw, status: "unavailable" };
  }
}

// The authenticated form mounts on the client, keyed by both user and business.
// Save on the input event so even a navigation immediately after typing is safe.
export function useLocalDraft(key: string) {
  const [state, setState] = useState(() => readDraft(key));
  const previous = useRef(state.raw);

  function write(draft: Draft | null) {
    const raw = draft && JSON.stringify(draft);
    try {
      // A stale tab must not overwrite or clear a newer entry.
      if (localStorage.getItem(key) !== previous.current) {
        setState(current => ({ ...current, status: "changed" }));
        return false;
      }
      if (raw === null) localStorage.removeItem(key);
      else localStorage.setItem(key, raw);
      previous.current = raw;
      setState({ draft: draft ?? blankDraft(), raw, status: draft ? "saved" : "empty" });
    } catch {
      if (draft?.unconfirmed) {
        // Avoid sending an attempt that cannot be identified after a reload.
        setState(current => ({ ...current, status: "unavailable" }));
        return false;
      }
      setState({ draft: draft ?? blankDraft(), raw, status: "unavailable" });
    }
    return true;
  }

  return { ...state, write };
}
