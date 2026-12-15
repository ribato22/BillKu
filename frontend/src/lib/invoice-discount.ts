import { z } from "zod";
import { taxInMinorUnits } from "./invoice-tax";
import { toMinorUnits } from "./money";

export const discountInputSchema = z.object({ type: z.enum(["percent", "amount"]), value: z.string() });
export type DiscountInput = z.infer<typeof discountInputSchema>;
export const emptyDiscount: DiscountInput = { type: "percent", value: "" };

export function discountFromStored(type: string | null | undefined, value: number | undefined, digits: number): DiscountInput {
  if (!value || (type !== "percent" && type !== "amount")) return emptyDiscount;
  if (type === "percent") return { type, value: String(value) };
  const amount = String(value).padStart(digits + 1, "0");
  const fraction = digits ? amount.slice(-digits).replace(/0+$/, "") : "";
  const whole = digits ? amount.slice(0, -digits) : amount;
  return { type: "amount", value: fraction ? whole + "." + fraction : whole };
}

// The API stores whole percentages or an integer in the document's minor units.
export function invoiceDiscount(input: DiscountInput, subtotal: number, digits: number) {
  if (!Number.isSafeInteger(subtotal) || subtotal < 0) return null;
  const discountType = input.type;
  const text = input.value.trim().replace(",", ".");
  const discountValue = text ? toMinorUnits(text, discountType === "percent" ? 0 : digits) : 0;
  if (!Number.isSafeInteger(discountValue) || discountValue > (discountType === "percent" ? 100 : 2147483647)) return null;
  const discountAmount = discountType === "percent" ? taxInMinorUnits(subtotal, discountValue * 100) : discountValue;
  return discountAmount <= subtotal ? { discountType, discountValue, discountAmount } : null;
}
