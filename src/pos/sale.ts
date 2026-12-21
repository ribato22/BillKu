import { BadRequestException } from '@nestjs/common';
import { POSPaymentMethod, Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { documentAmount } from '../payments/payment-receipt';

export type SaleInput = {
  requestId: string;
  customerName?: string;
  paymentMethod?: string;
  taxPercent?: number;
  discount?: number;
  cashReceived?: number;
  cashAccountId?: string | null;
  items: { productId?: string | null; productName: string; qty?: number; unitPrice: number; discount?: number }[];
};

export function minorAmount(value: number) {
  if (!Number.isSafeInteger(value) || value < 0) throw new BadRequestException('Nominal kasir tidak valid.');
  return BigInt(value);
}

export function prepareSale(sessionId: string, dto: SaleInput, legacyReplay = false) {
  if (!Array.isArray(dto.items) || !dto.items.length || dto.items.length > 100) {
    throw new BadRequestException('Isi referensi transaksi dan 1 sampai 100 baris penjualan.');
  }
  const items = dto.items.map(item => {
    const { productId = null, productName, qty = 1 } = item ?? {};
    if (!Number.isInteger(qty) || qty < 1 || qty > 2147483647 ||
        (productId !== null && (typeof productId !== 'string' || !productId.trim())) ||
        typeof productName !== 'string' || !productName.trim() || productName.length > 500) {
      throw new BadRequestException('Periksa nama dan jumlah barang yang dijual.');
    }
    const unitPrice = minorAmount(item.unitPrice);
    const discount = minorAmount(item.discount ?? 0);
    const amount = BigInt(qty) * unitPrice - discount;
    if (amount < 0n) throw new BadRequestException('Diskon melebihi harga barang.');
    return { productId, productName: productName.trim(), qty, unitPrice, discount, amount };
  });
  const taxPercent = dto.taxPercent ?? 0;
  const paymentMethod = dto.paymentMethod ?? 'cash';
  if (!Number.isInteger(taxPercent) || taxPercent < 0 || taxPercent > 100 ||
      !Object.values(POSPaymentMethod).includes(paymentMethod as POSPaymentMethod) ||
      (dto.customerName != null && (typeof dto.customerName !== 'string' || dto.customerName.length > 200))) {
    throw new BadRequestException('Periksa pelanggan, metode pembayaran, dan tarif pajak.');
  }
  const subtotal = items.reduce((sum, item) => sum + item.amount, 0n);
  const discount = minorAmount(dto.discount ?? 0);
  if (!legacyReplay && discount > subtotal) throw new BadRequestException('Diskon melebihi subtotal.');
  // Legacy receipt requests were signed with truncated pre-discount tax.
  // Never use that calculation for a new posting.
  const taxAmount = legacyReplay ? subtotal * BigInt(taxPercent) / 100n
    : ((subtotal - discount) * BigInt(taxPercent) + 50n) / 100n;
  const total = subtotal + taxAmount - discount;
  const cashReceived = dto.cashReceived == null ? null : minorAmount(dto.cashReceived);
  const { cashAccountId } = dto;
  if (cashAccountId != null && (typeof cashAccountId !== 'string' || !cashAccountId.trim() || cashAccountId.length > 128)) {
    throw new BadRequestException('Pilih kas atau rekening yang valid.');
  }
  if (total < 0n || subtotal > 9223372036854775807n || total > 9223372036854775807n ||
      (cashReceived !== null && cashReceived < total)) {
    throw new BadRequestException('Periksa jumlah pembayaran dan diskon transaksi.');
  }
  const data = {
    sessionId, customerName: dto.customerName?.trim() || null, paymentMethod: paymentMethod as POSPaymentMethod,
    subtotal, discount, taxAmount, total, cashReceived, changeAmount: cashReceived === null ? null : cashReceived - total,
    ...(cashAccountId != null && { cashAccountId }),
  };
  const payloadHash = createHash('sha256').update(JSON.stringify({ data, items, taxPercent },
    (_, value) => typeof value === 'bigint' ? value.toString() : value)).digest('hex');
  return { data, items, payloadHash };
}

export function saleView(sale: Prisma.POSTransactionGetPayload<{ include: { items: true } }> &
    { returns?: { total: bigint }[] }) {
  const { returns = [], ...ticket } = sale;
  return {
    ...ticket,
    hasReturns: returns.length > 0,
    refundedTotal: documentAmount(returns.reduce((sum, refund) => sum + refund.total, 0n)),
    subtotal: documentAmount(sale.subtotal),
    taxAmount: documentAmount(sale.taxAmount),
    discount: documentAmount(sale.discount),
    total: documentAmount(sale.total),
    cashReceived: sale.cashReceived === null ? null : documentAmount(sale.cashReceived),
    changeAmount: sale.changeAmount === null ? null : documentAmount(sale.changeAmount),
    items: sale.items.map(({ costAmount, ...line }) => ({
      ...line, unitPrice: documentAmount(line.unitPrice), discount: documentAmount(line.discount), amount: documentAmount(line.amount),
    })),
  };
}
