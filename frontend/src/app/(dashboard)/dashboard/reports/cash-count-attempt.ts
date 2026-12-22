import { z } from "zod";
import { readSubmission } from "@/lib/submission-recovery";

const id = z.string().regex(/^[a-z0-9_-]{1,128}$/i);
const amount = z.union([z.int(), z.string().regex(/^-?\d+$/)]);
const action = z.enum(["count", "correct", "cancel"]);
const balances = z.object({
  account: z.string(), currencyCode: z.string().regex(/^[A-Z]{3}$/), currencyMinorUnit: z.int().min(0).max(9),
  book: amount, expected: amount,
});
const outcome = z.object({ after: amount, delta: amount });
const version = z.string().regex(/^[a-f0-9]{64}$/);
export const cashPosition = balances.extend({
  id, lastShift: z.object({ closedAt: z.string(), closingCash: amount }).nullish(), canChange: z.boolean(),
  history: z.array(outcome.extend({
    id, action, actual: amount, before: amount, reason: z.string(), actorName: z.string(), createdAt: z.string(),
  })),
});
export const countPreview = balances.extend({ id, ...outcome.shape, expectedAfter: amount, reviewVersion: version });

// Only retain this review. Past counts and the transaction list stay on the server.
export const countAttempt = balances.extend({
  accountId: id, date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), ...outcome.shape, expectedAfter: amount,
  body: z.object({
    action, actual: z.int().nonnegative().optional(), priorId: id.optional(), requestId: z.uuidv4(),
    reason: z.string().min(1).max(500), reviewVersion: version,
  }).refine(body => (body.action === "count") === !body.priorId && (body.action === "cancel") === (body.actual == null)),
});
export type CountAttempt = z.infer<typeof countAttempt>;
export type CashPosition = z.infer<typeof cashPosition>;

export function cashCountPath(accountId: string) {
  return "/reports/cash-counts/" + encodeURIComponent(accountId);
}

export function readCashCount(key: string): CountAttempt | null {
  try {
    const retained = countAttempt.parse(JSON.parse(readSubmission(key) ?? "null"));
    return key.endsWith(":" + retained.currencyCode) ? retained : null;
  } catch { return null; }
}
