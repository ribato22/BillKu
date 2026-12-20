import { BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { isUUID } from 'class-validator';
import { createHash } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';

type Resource = 'credit-note' | 'delivery-note';
type Tx = Prisma.TransactionClient;

function auditId(businessId: string, resource: Resource, key: string) {
  if (!isUUID(key, '4')) throw new BadRequestException('Referensi penyimpanan tidak valid.');
  return 'create:' + resource + ':' + businessId + ':' + key.toLowerCase();
}

// Audit rows outlive deletable drafts. Always resolve the original ID, never a
// newly issued document with a reused number.
export async function auditedDocumentRequest(
  tx: Tx, businessId: string, resource: Resource, key: string, invoiceId?: string, payloadHash?: string,
) {
  const prior = await tx.auditLog.findUnique({
    where: { id: auditId(businessId, resource, key), businessId, resource, action: 'create' },
    select: { resourceId: true, changes: true },
  });
  if (!prior) return null;
  const changes = prior.changes && JSON.parse(prior.changes);
  if ((invoiceId !== undefined && changes?.invoiceId !== invoiceId) ||
      (payloadHash !== undefined && changes?.payloadHash !== payloadHash)) {
    throw new ConflictException('Referensi ini sudah dipakai untuk dokumen berbeda.');
  }
  return prior.resourceId;
}

export async function createAuditedDocumentOnce<T extends { id: string }>(
  db: PrismaService,
  input: {
    businessId: string; userId?: string; resource: Resource; invoiceId?: string; requestId?: string;
    payload: unknown[]; changes?: Record<string, unknown>;
  },
  lookup: (tx: Tx, id: string) => Promise<T | null>,
  create: (tx: Tx) => Promise<T>,
): Promise<T> {
  const { businessId, userId, resource, invoiceId, requestId } = input;
  if (requestId === undefined && !userId) return db.$transaction(create);
  const id = requestId === undefined ? undefined : auditId(businessId, resource, requestId);
  const payloadHash = id && createHash('sha256').update(JSON.stringify([invoiceId, ...input.payload])).digest('hex');
  async function replay(tx: Tx) {
    if (!requestId) return null;
    const savedId = await auditedDocumentRequest(tx, businessId, resource, requestId, invoiceId, payloadHash);
    if (!savedId) return null;
    const saved = await lookup(tx, savedId);
    if (!saved) throw new ConflictException('Dokumen dari permintaan ini sudah tidak tersedia.');
    return saved;
  }
  try {
    return await db.$transaction(async tx => {
      const saved = await replay(tx);
      if (saved) return saved;
      const document = await create(tx);
      const actor = userId ?? (await tx.business.findUniqueOrThrow({ where: { id: businessId }, select: { userId: true } })).userId;
      await tx.auditLog.create({ data: {
        id, businessId, userId: actor, action: 'create', resource, resourceId: document.id,
        changes: JSON.stringify({ ...input.changes, invoiceId, payloadHash }),
      } });
      return document;
    });
  } catch (error) {
    if (!id || !(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') throw error;
    const winner = await replay(db);
    if (!winner) throw error;
    return winner;
  }
}
