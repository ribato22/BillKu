export function minorUnits(currencyCode: string): number {
  return currencyCode === "IDR" ? 0 : new Intl.NumberFormat("en", {
    style: "currency", currency: currencyCode,
  }).resolvedOptions().maximumFractionDigits ?? 2;
}

export type MinorAmount = number | string;

// Reports use at least the precision of each document. Only scale up when adding
// amounts, leaving the document's original minor units intact for payments.
export function reportUnits(amount: MinorAmount, documentDigits: number, reportDigits: number): bigint {
  return BigInt(amount) * BigInt(10) ** BigInt(reportDigits - documentDigits);
}

// The API accepts decimal quantities and rounds each line to a whole minor unit.
export function lineTotal(quantity: number, unitPrice: number): number {
  if (!Number.isFinite(quantity) || quantity < 0 || !Number.isSafeInteger(unitPrice) || unitPrice < 0) return NaN;
  const [mantissa, exponent = "0"] = String(quantity).split("e");
  const [whole, fraction = ""] = mantissa.split(".");
  const scale = fraction.length - Number(exponent);
  const product = BigInt(whole + fraction) * BigInt(unitPrice);
  const factor = BigInt(10) ** BigInt(Math.abs(scale));
  const rounded = scale > 0 ? (product + factor / BigInt(2)) / factor : product * factor;
  const amount = Number(rounded);
  return Number.isSafeInteger(amount) ? amount : NaN;
}

export function formatMoney(amount: MinorAmount, currencyCode = "IDR", digits = minorUnits(currencyCode)): string {
  const formatter = new Intl.NumberFormat("id-ID", {
    style: "currency", currency: currencyCode, minimumFractionDigits: digits, maximumFractionDigits: digits,
  });
  if (typeof amount === "string" ? /^-?\d+$/.test(amount) : Number.isSafeInteger(amount)) {
    return formatMinor(amount, digits, formatter);
  }
  return formatter.format(Number(amount) / 10 ** digits);
}

export function formatMinor(amount: number | string, digits: number, formatter: Intl.NumberFormat) {
  // Keep the smallest currency unit exact, including amounts outside JavaScript's safe integer range.
  const value = String(amount);
  const absolute = value.replace(/^-/, "").padStart(digits + 1, "0");
  const whole = BigInt(digits ? absolute.slice(0, -digits) : absolute);
  const signedWhole = value.startsWith("-") ? (whole === BigInt(0) ? -0 : -whole) : whole;
  return formatter.formatToParts(signedWhole).map(part =>
    part.type === "fraction" ? absolute.slice(-digits) : part.value
  ).join("");
}

export function exactMinorUnits(value: string, digits: number): string | null {
  if (!/^\d+(\.\d+)?$/.test(value) || (value.split(".")[1]?.length ?? 0) > digits) return null;
  const [whole, fraction = ""] = value.split(".");
  return (whole + fraction.padEnd(digits, "0")).replace(/^0+(?=\d)/, "");
}

export function toMinorUnits(value: string, digits: number): number {
  const result = Number(exactMinorUnits(value, digits) ?? NaN);
  return Number.isSafeInteger(result) ? result : NaN;
}
