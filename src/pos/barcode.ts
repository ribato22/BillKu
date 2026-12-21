import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { documentAmount } from '../payments/payment-receipt';

const fields = {
  id: true, name: true, barcode: true, price: true, unit: true,
  trackStock: true, currentStock: true, lowStockAlert: true,
} as const;

function productView(product: Prisma.ProductGetPayload<{ select: typeof fields }>) {
  return { ...product, price: documentAmount(product.price) };
}

export async function findProducts(tx: Prisma.TransactionClient, businessId: string, query: string) {
  if (typeof query !== 'string' || query.length > 500) throw new BadRequestException('Periksa kata kunci produk.');
  const q = query.trim();
  const scope = { businessId, archivedAt: null };
  // An exact scanner hit must never be pushed off the first page by names
  // containing the same digits. Preserve leading zeros and case.
  const exact = q && await tx.product.findFirst({ where: { ...scope, barcode: q }, select: fields });
  const products = await tx.product.findMany({
    where: { ...scope, ...(exact && { id: { not: exact.id } }),
      ...(q && { OR: [{ name: { contains: q } }, { barcode: { contains: q } }] }) },
    orderBy: [{ name: 'asc' }, { id: 'asc' }], take: exact ? 19 : 20, select: fields,
  });
  if (exact) products.unshift(exact);
  return products.map(productView);
}

export type BarcodeInput = { barcode: string | null; expectedBarcode: string | null };

function normalize(value: unknown) {
  if (value === null) return null;
  if (typeof value !== 'string' || !/^[ -~]{1,64}$/.test(value.trim())) {
    throw new BadRequestException('Gunakan 1–64 karakter ASCII yang dapat dicetak untuk kode batang.');
  }
  return value.trim();
}

export async function assignBarcode(
  tx: Prisma.TransactionClient, businessId: string, userId: string, productId: string, input: BarcodeInput,
) {
  const barcode = normalize(input?.barcode);
  const expected = normalize(input?.expectedBarcode);
  const where = { businessId, id: productId, archivedAt: null };
  const before = await tx.product.findFirst({ where, select: fields });
  if (!before) throw new NotFoundException('Produk tidak tersedia di usaha ini.');
  if (before.barcode === barcode) return productView(before);
  if (before.barcode !== expected) throw new ConflictException('Kode batang berubah. Muat ulang produk sebelum menyimpan.');
  try {
    const product = await tx.product.update({ where, data: { barcode }, select: fields });
    await tx.auditLog.create({ data: {
      businessId, userId, action: 'update', resource: 'product-barcode', resourceId: productId,
      changes: JSON.stringify({ before: before.barcode, after: barcode }),
    } });
    return productView(product);
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw new ConflictException('Kode batang sudah dipakai produk lain. Periksa juga produk yang diarsipkan.');
    }
    throw error;
  }
}
