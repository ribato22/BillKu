import { BadRequestException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

type Line = { productId?: string | null };

// A stored document may keep its products after archival. Only trust prior
// lines read from the same business, never an "include archived" client flag.
export async function checkDocumentProducts(tx: Prisma.TransactionClient, businessId: string,
  lines: Line[], previous: Line[] = []) {
  const ids = [...new Set(lines.flatMap(line => line.productId ? [line.productId] : []))];
  if (!ids.length) return;
  const retained = new Set(previous.map(line => line.productId));
  const products = await tx.product.findMany({
    where: { businessId, id: { in: ids } }, select: { id: true, archivedAt: true },
  });
  if (products.length !== ids.length) throw new BadRequestException('Product not found');
  if (products.some(product => product.archivedAt && !retained.has(product.id))) {
    throw new BadRequestException('Produk diarsipkan. Pulihkan produk atau pilih produk aktif.');
  }
}
