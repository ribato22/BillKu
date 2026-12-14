import { formatMoney, reportUnits, type MinorAmount } from "@/lib/money";

export const endpoint = "/customer-balances";

export type Use = {
  id: string;
  kind: "refund" | "apply";
  date: string;
  amount: MinorAmount;
  method: "transfer" | "cash" | null;
  proofNumber: string;
  actorName: string;
  reason: string;
  targetInvoiceId: string | null;
  targetInvoiceNumber: string | null;
  receiptPublicId: string | null;
  receiptNumber: string | null;
};

export type Source = {
  invoiceId: string;
  invoiceNumber: string;
  customerId: string;
  customerName: string;
  currencyCode: string;
  currencyMinorUnit: number;
  available: MinorAmount;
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
  availableBefore: MinorAmount;
  availableAfter: MinorAmount;
  targetBefore: MinorAmount | null;
  targetAfter: MinorAmount | null;
  targetMinorUnit: number | null;
  targetAmount: MinorAmount | null;
  targetInvoiceNumber: string | null;
  reviewVersion: string;
};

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
