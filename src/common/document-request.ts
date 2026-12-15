import { BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { isUUID } from 'class-validator';
import { createHash } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';

type Kind = 'quotation' | 'recurring';

function keyFor(businessId: string, kind: Kind, clientRequestId: string) {
  if (!isUUID(clientRequestId, '4')) throw new BadRequestException('Referensi penyimpanan tidak valid.');
  return { businessId, kind, clientRequestId: clientRequestId.toLowerCase() };
}

export async function documentAttempt(db: PrismaService, businessId: string, kind: Kind, clientRequestId: string) {
  const key = keyFor(businessId, kind, clientRequestId);
  const row = await db.documentCreateRequest.findUnique({
    where: { businessId_kind_clientRequestId: key },
    select: { quotation: { select: { id: true, businessId: true } }, recurring: { select: { id: true, businessId: true } } },
  });
  if (!row) return { state: 'missing' };
  const document = row[kind];
  return document?.businessId === businessId ? { state: 'recorded', id: document.id } : { state: 'removed' };
}

// The request, audit event and document must all commit together. Hash the submitted
// terms in a stable order, never the current document (which can change later).
export async function createDocumentOnce<T extends { id: string }>(
  db: PrismaService,
  input: { businessId: string; kind: Kind; clientRequestId?: string; payload: unknown[] },
  create: (tx: Prisma.TransactionClient) => Promise<T>,
  lookup: (tx: Prisma.TransactionClient, id: string) => Promise<T | null>,
): Promise<T> {
  const { businessId, kind, clientRequestId } = input;
  if (clientRequestId === undefined) return db.$transaction(create);
  const key = keyFor(businessId, kind, clientRequestId);
  const payloadHash = createHash('sha256').update(JSON.stringify(input.payload)).digest('hex');
  async function previous(tx: Prisma.TransactionClient) {
    const row = await tx.documentCreateRequest.findUnique({ where: { businessId_kind_clientRequestId: key } });
    if (!row) return null;
    if (row.payloadHash !== payloadHash) throw new ConflictException('Referensi ini sudah dipakai untuk dokumen berbeda.');
    const id = kind === 'quotation' ? row.quotationId : row.recurringId;
    const document = id && await lookup(tx, id);
    if (!document) throw new ConflictException('Dokumen dari permintaan ini sudah tidak tersedia.');
    return document;
  }
  try {
    return await db.$transaction(async tx => {
      const found = await previous(tx);
      if (found) return found;
      const document = await create(tx);
      await tx.documentCreateRequest.create({
        data: { ...key, payloadHash, ...(kind === 'quotation' ? { quotationId: document.id } : { recurringId: document.id }) },
      });
      return document;
    });
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') throw error;
    const winner = await previous(db);
    if (winner) return winner;
    throw error;
  }
}
