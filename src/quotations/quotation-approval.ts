import { ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomBytes } from 'node:crypto';
import { jakartaDateKey } from '../common/jakarta-calendar';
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
    total: quote.total.toString(),
  };
}

export async function publishSnapshot(db: Prisma.TransactionClient, quote: QuotationExport) {
  const decision = quote.status === 'accepted' || quote.convertedWithApproval ? 'accepted'
    : quote.status === 'rejected' ? 'rejected' : null;
  return db.quotationApprovalLink.upsert({
    where: { quotationId_contentVersion: { quotationId: quote.id, contentVersion: quote.contentVersion } },
    update: {}, create: {
      publicId: randomBytes(32).toString('base64url'), quotationId: quote.id, contentVersion: quote.contentVersion,
      snapshot: JSON.stringify(snapshotOf(quote)), decision, decidedAt: decision === 'accepted' ? quote.acceptedAt : null,
    }, select: { publicId: true },
  });
}

async function loadLink(db: Prisma.TransactionClient, publicId: string) {
  if (!/^[\w-]{43}$/.test(publicId)) throw new NotFoundException('Tautan penawaran tidak ditemukan.');
  const link = await db.quotationApprovalLink.findUnique({
    where: { publicId }, include: {
      quotation: { select: { status: true, contentVersion: true, acceptedAt: true, nextRevision: { select: { id: true } } } },
    },
  });
  if (!link) throw new NotFoundException('Tautan penawaran tidak ditemukan.');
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
  return publicView(await loadLink(db, publicId), now);
}

export async function decidePublicQuotation(db: PrismaService, publicId: string, decision: 'accepted' | 'rejected', now = new Date()) {
  return db.$transaction(async tx => {
    const link = await loadLink(tx, publicId);
    const view = publicView(link, now);
    if (link.decision === decision) return view;
    if (view.state !== 'open') throw new ConflictException('Penawaran ini sudah ditutup. Muat ulang untuk melihat statusnya.');
    const updated = await tx.quotation.updateMany({
      where: { id: link.quotationId, contentVersion: link.contentVersion, status: { in: ['draft', 'sent'] }, nextRevision: null, convertedInvoiceId: null },
      data: { status: decision, acceptedAt: decision === 'accepted' ? now : null },
    });
    if (updated.count !== 1) throw new ConflictException('Versi penawaran telah berubah.');
    await tx.quotationApprovalLink.update({ where: { publicId }, data: { decision, decidedAt: now, decisionSource: 'customer_link' } });
    return publicView(await loadLink(tx, publicId), now);
  });
}
