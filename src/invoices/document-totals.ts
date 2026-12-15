import { BadRequestException } from '@nestjs/common';
import type { DiscountType } from '@prisma/client';

// Apply one discount to the sum of rounded lines, then round tax on that net amount.
export function documentTotals(
  subtotal: number, taxEnabled: boolean, taxRateBps: number,
  discountType?: DiscountType | null, discountValue = 0,
) {
  if (!Number.isSafeInteger(subtotal) || subtotal < 0 ||
      !Number.isInteger(discountValue) || discountValue < 0 || discountValue > 2147483647 ||
      (discountType !== 'percent' && discountType !== 'amount' && (discountType != null || discountValue !== 0)) ||
      (discountType === 'percent' && discountValue > 100) ||
      typeof taxEnabled !== 'boolean' || !Number.isInteger(taxRateBps) || taxRateBps < 0 || taxRateBps > 2147483647) {
    throw new BadRequestException('Invalid subtotal, discount or tax rate');
  }
  const discountAmount = discountType === 'percent'
    ? Number((BigInt(subtotal) * BigInt(discountValue) + 50n) / 100n) : discountValue;
  if (discountAmount > subtotal) throw new BadRequestException('Discount exceeds subtotal');
  const afterDiscount = subtotal - discountAmount;
  const taxAmount = taxEnabled
    ? Number((BigInt(afterDiscount) * BigInt(taxRateBps) + 5000n) / 10000n) : 0;
  const total = afterDiscount + taxAmount;
  if (!Number.isSafeInteger(total)) throw new BadRequestException('Amount exceeds the supported precision');
  return { subtotal, discountAmount, taxAmount, total };
}
