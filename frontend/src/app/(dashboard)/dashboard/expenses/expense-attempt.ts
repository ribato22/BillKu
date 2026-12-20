import { z } from "zod";
import { readSubmission } from "@/lib/submission-recovery";

export const expenseAttempt = z.object({
  idempotencyKey: z.uuidv4(), currencyCode: z.string().regex(/^[A-Z]{3}$/), amount: z.int().positive(),
  form: z.object({
    categoryType: z.string(), description: z.string(), amount: z.string(), date: z.string(),
    cashAccountId: z.string().default(""), vendorName: z.string(), notes: z.string(),
  }),
});
export type ExpenseAttempt = z.infer<typeof expenseAttempt>;

export function readAttempt(key: string): ExpenseAttempt | null {
  try {
    const saved = readSubmission(key);
    return saved ? expenseAttempt.parse(JSON.parse(saved)) : null;
  } catch { return null; }
}
