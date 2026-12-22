import { formatMoney, reportUnits, type MinorAmount } from "@/lib/money";

export const endpoint = "/customer-balances";

export type Change = { action: "correct" | "cancel"; original: Use };

export type Use = {
  id: string;
  kind: "refund" | "apply";
  date: string;
  amount: MinorAmount;
  method: "transfer" | "cash" | null;
  cashAccountId?: string;
  proofNumber: string;
  actorName: string;
  reason: string;
  targetInvoiceId: string | null;
  targetInvoiceNumber: string | null;
  receiptPublicId: string | null;
  receiptNumber: string | null;
  reversal?: {
    action: Change["action"];
    reason: string;
    actorName: string;
    createdAt: string;
    replacementProofNumber: string | null;
  } | null;
};

export type Source = {
  invoiceId: string;
  invoiceNumber: string;
  customerId: string;
  customerName: string;
  currencyCode: string;
  currencyMinorUnit: number;
  available: MinorAmount;
  sourceRemaining?: MinorAmount;
  pendingPosting: boolean;
  earliestDate: string;
  targets: {
    invoiceId: string;
    invoiceNumber: string;
    currencyMinorUnit: number;
    remaining: MinorAmount;
    issueDate: string;
  }[];
  history: Use[];
};

export type Review = {
  cashAccountId?: string;
  accountImpacts?: {
    id: string; account: string; kind: "bank" | "cash"; currencyMinorUnit: number;
    before: MinorAmount; after: MinorAmount; alreadyCounted?: boolean;
  }[];
  availableBefore: MinorAmount;
  availableAfter: MinorAmount;
  sourceRemainingBefore?: MinorAmount;
  sourceRemainingAfter?: MinorAmount;
  targetBefore: MinorAmount | null;
  targetAfter: MinorAmount | null;
  targetMinorUnit: number | null;
  oldTargetBefore?: MinorAmount | null;
  oldTargetAfter?: MinorAmount | null;
  oldTargetCreditBefore?: MinorAmount | null;
  oldTargetCreditAfter?: MinorAmount | null;
  oldTargetInvoiceNumber?: string | null;
  oldTargetMinorUnit?: number | null;
  targetInvoiceNumber: string | null;
  reviewVersion: string;
};

// Changes restore the old application before applying the replacement, possibly
// on an invoice issued with different currency precision. Never round the split.
export function validReview(review: Review, source: Source, amount: number, targetId: string, original?: Use,
  refund?: { cashAccountId?: string; method?: string }, restoringDraft = false) {
  const previous = BigInt(original?.amount ?? 0);
  const next = BigInt(amount);
  if (!review?.reviewVersion) return false;
  if (review.cashAccountId !== undefined && (original?.kind !== "refund" ||
    typeof review.cashAccountId !== "string" || !/^[a-z0-9_-]+$/i.test(review.cashAccountId))) return false;
  if (original?.kind === "refund") {
    const prior = original.cashAccountId;
    const selected = refund?.cashAccountId;
    // Older drafts only retained the source account in the server preview.
    const legacy = restoringDraft && !prior && !selected && !review.accountImpacts;
    if (!legacy) {
      if (review.cashAccountId !== selected || (amount && prior && !selected)) return false;
      const expected = new Set([prior, selected].filter(Boolean));
      const impacts = review.accountImpacts ?? [];
      if (!Array.isArray(impacts) || impacts.length !== expected.size) return false;
      for (const row of impacts) {
        const unit = row.currencyMinorUnit;
        if (!row.id || !expected.delete(row.id) || typeof row.account !== "string" || !row.account.trim() ||
          !["cash", "bank"].includes(row.kind) || !Number.isInteger(unit) || unit < source.currencyMinorUnit || unit > 9 ||
          ![row.before, row.after].every(value => typeof value === "string" ? /^-?\d+$/.test(value) : Number.isSafeInteger(value))) return false;
        if (row.id === selected && (selected !== prior || refund?.method !== original.method) &&
          row.kind !== (refund?.method === "cash" ? "cash" : "bank")) return false;
        if (row.alreadyCounted !== undefined && typeof row.alreadyCounted !== "boolean") return false;
        if (row.alreadyCounted) {
          if (row.kind !== "cash" || BigInt(row.after) !== BigInt(row.before)) return false;
          continue;
        }
        const delta = (row.id === prior ? previous : BigInt(0)) - (row.id === selected ? next : BigInt(0));
        if (BigInt(row.after) - BigInt(row.before) !== reportUnits(String(delta), source.currencyMinorUnit, unit)) return false;
      }
    }
  } else if (review.accountImpacts !== undefined) return false;
  const dueBefore = BigInt(review.sourceRemainingBefore ?? 0);
  const dueAfter = BigInt(review.sourceRemainingAfter ?? 0);
  if (dueAfter < BigInt(0) || dueAfter > dueBefore || (dueAfter > BigInt(0) && next > BigInt(0)) ||
    BigInt(review.availableBefore) + previous - next - (dueBefore - dueAfter) !== BigInt(review.availableAfter)
    || BigInt(review.availableAfter) < BigInt(0)) return false;
  const same = !!targetId && targetId === original?.targetInvoiceId;
  const target = source.targets.find(row => row.invoiceId === targetId);

  function matches(before: MinorAmount | null | undefined, after: MinorAmount | null | undefined,
    unit: number | null | undefined, decrease: bigint, restoring: boolean) {
    if (before == null || after == null || unit == null || !Number.isInteger(unit) || unit < 0 || unit > 9) return false;
    const precision = Math.max(source.currencyMinorUnit, unit);
    // A later overpayment on the original target is reduced before any debt reopens.
    const creditBefore = restoring ? BigInt(review.oldTargetCreditBefore ?? 0) : BigInt(0);
    const creditAfter = restoring ? BigInt(review.oldTargetCreditAfter ?? 0) : BigInt(0);
    if (creditBefore < creditAfter || creditAfter < BigInt(0)) return false;
    const difference = BigInt(before) - BigInt(after) + creditAfter - creditBefore;
    return BigInt(before) >= BigInt(0) && BigInt(after) >= BigInt(0) &&
      reportUnits(difference.toString(), unit, precision) ===
        reportUnits(decrease.toString(), source.currencyMinorUnit, precision);
  }
  if (original?.kind === "apply" && !same && (review.oldTargetInvoiceNumber !== original.targetInvoiceNumber ||
    !matches(review.oldTargetBefore, review.oldTargetAfter, review.oldTargetMinorUnit, -previous, true))) return false;
  if (!targetId) return true;
  return review.targetInvoiceNumber === (same ? original?.targetInvoiceNumber : target?.invoiceNumber)
    && (!target || target.currencyMinorUnit === review.targetMinorUnit)
    && matches(review.targetBefore, review.targetAfter, review.targetMinorUnit, same ? next - previous : next, same);
}

export function groupByCustomer(sources: Source[]) {
  const groups = new Map<string, Source[]>();
  for (const source of sources) {
    const key = source.customerId + "/" + source.currencyCode;
    const rows = groups.get(key);
    if (rows) rows.push(source);
    else groups.set(key, [source]);
  }
  return [...groups.entries()].map(([key, rows]) => {
    const digits = Math.max(...rows.map(row => row.currencyMinorUnit));
    const total = rows.reduce((sum, row) => sum + reportUnits(row.available, row.currencyMinorUnit, digits), BigInt(0));
    return {
      key, rows, name: rows[0].customerName, code: rows[0].currencyCode,
      total: formatMoney(String(total), rows[0].currencyCode, digits), active: total > BigInt(0),
    };
  }).sort((a, b) => Number(b.active) - Number(a.active) || a.name.localeCompare(b.name) || a.code.localeCompare(b.code));
}
