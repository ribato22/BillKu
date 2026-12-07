import { Prisma } from '@prisma/client';

// A JSON quantity and an integer unit price can have up to 33 significant digits together.
const LineDecimal = Prisma.Decimal.clone({ precision: 40 });

/** Round a line once, in the currency's smallest unit, before summing the document. */
export function lineAmount(qty: number | string | Prisma.Decimal, unitPrice: number | bigint): bigint {
  const extended = new LineDecimal(qty).times(unitPrice.toString());
  return BigInt(extended.toFixed(0, Prisma.Decimal.ROUND_HALF_UP));
}
