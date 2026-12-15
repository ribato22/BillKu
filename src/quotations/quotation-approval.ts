import { ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomBytes } from 'node:crypto';
import { jakartaDateKey } from '../common/jakarta-calendar';
import { hasLinkAccess } from '../customers/link-access';
import { PrismaService } from '../prisma/prisma.service';
import type { QuotationExport } from './quotations.service';

function snapshotOf(quote: QuotationExport) {
  return {
    quotationNumber: quote.quotationNumber, businessName: quote.business.name, customerName: quote.customer.name,
    issueDate: jakartaDateKey(quote.issueDate), validUntil: jakartaDateKey(quote.validUntil),
    currencyCode: quote.currencyCode, currencyMinorUnit: quote.currency.minorUnit, notes: quote.notes,
    items: quote.items.map(item => ({
      description: item.description, qty: item.qty.toString(), unitPrice: item.unitPrice.toString(), total: item.total.toString(),
    })),
    ...(quote.discountAmount > 0n || quote.taxAmount > 0n ? {
      subtotal: quote.subtotal.toString(), discountAmount: quote.discountAmount.toString(),
      taxAmount: quote.taxAmount.toString(), taxRateBps: quote.taxEnabled ? quote.taxRateBps : 0,
    } : {}),
    total: quote.total.toString(),
  };
}

export async function publishSnapshot(db: Prisma.TransactionClient, quote: QuotationExport) {
  const decision = quote.status === 'accepted' || quote.convertedWithApproval ? 'accepted'
    : quote.status === 'rejected' ? 'rejected' : null;
  const link = await db.quotationApprovalLink.upsert({
    where: { quotationId_contentVersion: { quotationId: quote.id, contentVersion: quote.contentVersion } },
    update: {}, create: {
      publicId: randomBytes(32).toString('base64url'), quotationId: quote.id, contentVersion: quote.contentVersion,
      sharedCustomerId: quote.customerId,
      snapshot: JSON.stringify(snapshotOf(quote)), decision, decidedAt: decision === 'accepted' ? quote.acceptedAt : null,
    }, select: { publicId: true, revokedAt: true, accessExpiresAt: true },
  });
  if (link.revokedAt) throw new ConflictException('Tautan telah dicabut. Buat tautan baru sebelum membagikan penawaran.');
  if (!hasLinkAccess({ accessRevokedAt: null, accessExpiresAt: link.accessExpiresAt })) {
    throw new ConflictException('Tautan kedaluwarsa. Buat tautan baru sebelum membagikan penawaran.');
  }
  return { publicId: link.publicId };
}

const quotationState = {
  select: { status: true, contentVersion: true, acceptedAt: true, nextRevision: { select: { id: true } } },
} as const;

async function loadLink(db: Prisma.TransactionClient, publicId: string, now: Date) {
  if (!/^[\w-]{43}$/.test(publicId)) throw new NotFoundException('Tautan penawaran tidak ditemukan.');
  const link = await db.quotationApprovalLink.findUnique({
    where: { publicId }, include: { quotation: quotationState },
  });
  if (!link || !hasLinkAccess({ accessRevokedAt: link.revokedAt, accessExpiresAt: link.accessExpiresAt }, now)) {
    throw new NotFoundException('Tautan penawaran tidak ditemukan.');
  }
  return link;
}

function publicView(link: Awaited<ReturnType<typeof loadLink>>, now: Date) {
  const snapshot = JSON.parse(link.snapshot) as ReturnType<typeof snapshotOf>;
  const current = link.quotation;
  const archived = current.contentVersion !== link.contentVersion || !!current.nextRevision;
  const decision = link.decision ?? (!archived && (current.status === 'accepted' || current.status === 'rejected')
    ? current.status : null);
  const state = archived ? 'archived' : decision ?? (current.status === 'converted' ? 'converted'
    : jakartaDateKey(now) > snapshot.validUntil ? 'expired' : 'open');
  return { ...snapshot, state, decision, decidedAt: link.decidedAt ?? (!archived && decision === 'accepted' ? current.acceptedAt : null) };
}

export async function readPublicQuotation(db: PrismaService, publicId: string, now = new Date()) {
  return publicView(await loadLink(db, publicId, now), now);
}

// Reading a URL (e.g. a messaging app preview) does not count as opening the document.
export async function recordQuotationOpen(db: PrismaService, publicId: string, now = new Date()) {
  return db.$transaction(async tx => {
    const link = await loadLink(tx, publicId, now);
    await tx.quotationApprovalLink.update({
      where: { publicId },
      data: {
        firstOpenedAt: link.firstOpenedAt && link.firstOpenedAt < now ? link.firstOpenedAt : now,
        lastOpenedAt: link.lastOpenedAt && link.lastOpenedAt > now ? link.lastOpenedAt : now,
      },
    });
  });
}

export async function listQuotationLinks(db: PrismaService, businessId: string, id: string, now = new Date()) {
  const quote = await db.quotation.findFirst({
    where: { id, businessId },
    select: {
      approvalLinks: { include: { quotation: quotationState }, orderBy: { contentVersion: 'desc' } },
    },
  });
  if (!quote) throw new NotFoundException('Penawaran tidak ditemukan.');
  return quote.approvalLinks.map(link => {
    const view = publicView(link, now);
    return {
      contentVersion: link.contentVersion, generation: link.generation, createdAt: link.createdAt,
      revokedAt: link.revokedAt, accessExpiresAt: link.accessExpiresAt, firstOpenedAt: link.firstOpenedAt, lastOpenedAt: link.lastOpenedAt,
      decision: view.decision, decisionSource: link.decisionSource, decidedAt: view.decidedAt,
      archived: view.state === 'archived', state: link.revokedAt ? 'revoked'
        : link.accessExpiresAt && link.accessExpiresAt <= now ? 'expired' : view.state,
    };
  });
}

export async function decidePublicQuotation(db: PrismaService, publicId: string, decision: 'accepted' | 'rejected', now = new Date()) {
  return db.$transaction(async tx => {
    const link = await loadLink(tx, publicId, now);
    const view = publicView(link, now);
    if (link.decision === decision) return view;
    if (view.state !== 'open') throw new ConflictException('Penawaran ini sudah ditutup. Muat ulang untuk melihat statusnya.');
    const updated = await tx.quotation.updateMany({
      where: { id: link.quotationId, contentVersion: link.contentVersion, status: { in: ['draft', 'sent'] }, nextRevision: null, convertedInvoiceId: null },
      data: { status: decision, acceptedAt: decision === 'accepted' ? now : null },
    });
    if (updated.count !== 1) throw new ConflictException('Versi penawaran telah berubah.');
    await tx.quotationApprovalLink.update({ where: { publicId }, data: { decision, decidedAt: now, decisionSource: 'customer_link' } });
    return publicView(await loadLink(tx, publicId, now), now);
  });
}
