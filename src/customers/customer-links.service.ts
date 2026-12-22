import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash, randomBytes } from 'node:crypto';
import { receiptAccessSelect, receiptNumber } from '../payments/payment-receipt';
import { PrismaService } from '../prisma/prisma.service';
import { ManageCustomerLinkDto } from './dto';
import { hasLinkAccess, LinkAccess, linkAccessSelect } from './link-access';

type Tx = Prisma.TransactionClient;
const paths = { invoice: '/i/', receipt: '/r/', return: '/retur/', checkout: '/pay/', statement: '/s/', quotation: '/q/' };
type Link = LinkAccess & {
  kind: keyof typeof paths;
  id: string;
  token: string;
  label: string;
  cancelled?: boolean;
  returnStatus?: 'active' | 'corrected' | 'cancelled';
  contentVersion?: number;
  generation?: number;
  archived?: boolean;
};

function fingerprint(parts: unknown[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

// A customer-wide confirmation also becomes stale when another tab publishes a new link.
export async function inventory(tx: Tx, businessId: string, customerId: string, now: Date) {
  const customer = await tx.customer.findFirst({
    where: { id: customerId, businessId },
    select: {
      name: true, deletedAt: true, statementLink: { select: { publicId: true, ...linkAccessSelect } },
      invoices: {
        where: { businessId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: {
          id: true, publicId: true, invoiceNumber: true, status: true, ...linkAccessSelect,
          payments: { select: { id: true, ...receiptAccessSelect } },
          cancelledPayments: { select: { id: true, ...receiptAccessSelect } },
          salesReturns: { where: { businessId }, orderBy: { createdAt: 'desc' },
            select: { id: true, publicId: true, returnNumber: true, reversedAt: true, replacementId: true, ...linkAccessSelect } },
          paymentLinks: { where: { config: { businessId } }, select: { id: true, ...linkAccessSelect } },
        },
      },
    },
  });
  if (!customer) throw new NotFoundException('Pelanggan tidak ditemukan.');
  const rows: Link[] = [];
  const statement = customer.statementLink;
  if (statement) rows.push({
    kind: 'statement', id: customerId, token: statement.publicId, label: customer.name, ...statement,
  });
  for (const invoice of customer.invoices) {
    const label = invoice.invoiceNumber;
    if (invoice.status !== 'draft') {
      rows.push({ kind: 'invoice', id: invoice.id, token: invoice.publicId, label,
        accessRevokedAt: invoice.accessRevokedAt, accessExpiresAt: invoice.accessExpiresAt });
      for (const [payments, cancelled] of [[invoice.payments, false], [invoice.cancelledPayments, true]] as const) {
        for (const payment of payments) rows.push({
          kind: 'receipt', id: payment.id, token: payment.receiptPublicId, cancelled,
          label: receiptNumber(payment.receiptPublicId, payment.originalReceiptNumber),
          accessRevokedAt: payment.accessRevokedAt, accessExpiresAt: payment.accessExpiresAt,
        });
      }
    }
    for (const proof of invoice.salesReturns) rows.push({
      kind: 'return', id: proof.id, token: proof.publicId, label: proof.returnNumber,
      returnStatus: !proof.reversedAt ? 'active' : proof.replacementId ? 'corrected' : 'cancelled',
      accessRevokedAt: proof.accessRevokedAt, accessExpiresAt: proof.accessExpiresAt,
    });
    // A checkout can still show a paid or expired transaction after leaving the active list.
    for (const link of invoice.paymentLinks) rows.push({ kind: 'checkout', ...link, label, token: link.id });
  }
  const quotations = await tx.quotationApprovalLink.findMany({
    where: { sharedCustomerId: customerId, quotation: { businessId } },
    orderBy: [{ createdAt: 'desc' }, { contentVersion: 'desc' }],
    select: {
      publicId: true, quotationId: true, generation: true, contentVersion: true, revokedAt: true, accessExpiresAt: true,
      quotation: { select: { quotationNumber: true, contentVersion: true, customerId: true, nextRevision: { select: { id: true } } } },
    },
  });
  for (const link of quotations) rows.push({
    kind: 'quotation', id: link.quotationId, token: link.publicId, label: link.quotation.quotationNumber,
    generation: link.generation, contentVersion: link.contentVersion,
    archived: link.quotation.contentVersion !== link.contentVersion || !!link.quotation.nextRevision || link.quotation.customerId !== customerId,
    accessRevokedAt: link.revokedAt, accessExpiresAt: link.accessExpiresAt,
  });

  const links = rows.map(link => {
    const state = link.accessRevokedAt ? 'revoked' : hasLinkAccess(link, now) ? 'active' : 'expired';
    const version = fingerprint([businessId, customerId, link.kind, link.id, link.token, link.generation, link.cancelled,
      link.archived, link.accessRevokedAt, link.accessExpiresAt, state, ...(link.returnStatus ? [link.returnStatus] : [])]);
    return {
      kind: link.kind, label: link.label, state, version,
      path: state === 'active' ? paths[link.kind] + encodeURIComponent(link.token) : null,
      expiresAt: link.accessExpiresAt, revokedAt: link.accessRevokedAt, canRotate: !customer.deletedAt && link.kind !== 'checkout' && !link.archived,
      cancelled: !!link.cancelled, returnStatus: link.returnStatus, contentVersion: link.contentVersion ?? null,
    };
  });
  const version = fingerprint([businessId, customerId, links.map(link => link.version).sort()]);
  return { rows, archived: !!customer.deletedAt, view: { version, links } };
}

function stale() {
  return new ConflictException('Tautan berubah. Periksa ulang sebelum melanjutkan.');
}

async function changeOne(tx: Tx, link: Link, dto: ManageCustomerLinkDto, now: Date) {
  const rotate = dto.action === 'rotate';
  const revoke = dto.action === 'revoke';
  if ((rotate && (link.kind === 'checkout' || link.archived)) || (revoke && link.accessRevokedAt) ||
      (dto.action === 'expire' && !hasLinkAccess(link, now))) throw stale();
  const expires = dto.expiresAt == null ? null : new Date(dto.expiresAt);
  if ((dto.action === 'expire' && dto.expiresAt === undefined) || (expires && !(expires > now))) {
    throw new BadRequestException('Pilih waktu kedaluwarsa yang akan datang.');
  }
  const access = revoke ? { accessRevokedAt: now } : { accessRevokedAt: null, accessExpiresAt: expires };
  const token = rotate ? randomBytes(16).toString('hex') : undefined;
  switch (link.kind) {
    case 'statement':
      return tx.customerStatementLink.updateMany({ where: { customerId: link.id, publicId: link.token },
        data: { ...access, publicId: token } });
    case 'invoice':
      return tx.invoice.updateMany({ where: { id: link.id, publicId: link.token }, data: { ...access, publicId: token } });
    case 'return':
      return tx.salesReturn.updateMany({ where: { id: link.id, publicId: link.token }, data: { ...access, publicId: token } });
    case 'checkout':
      return tx.paymentLink.updateMany({ where: { id: link.id }, data: access });
    case 'receipt': {
      const where = { id: link.id, receiptPublicId: link.token };
      const data = { ...access, receiptPublicId: token, originalReceiptNumber: rotate ? link.label : undefined };
      return link.cancelled ? tx.cancelledPayment.updateMany({ where, data }) : tx.payment.updateMany({ where, data });
    }
    case 'quotation':
      return tx.quotationApprovalLink.updateMany({
        where: { publicId: link.token, generation: link.generation },
        data: {
          generation: { increment: 1 }, revokedAt: access.accessRevokedAt, accessExpiresAt: access.accessExpiresAt,
          ...(rotate && { publicId: randomBytes(32).toString('base64url'), createdAt: now, firstOpenedAt: null, lastOpenedAt: null }),
        },
      });
  }
}

// Use bounded writes even for long-running accounts. Neither a payment nor a
// gateway transaction changes state when its public BillKu page is closed.
export async function revokeAll(tx: Tx, businessId: string, customerId: string, now: Date) {
  const data = { accessRevokedAt: now };
  const invoice = { businessId, customerId };
  const issued = { ...invoice, status: { not: 'draft' as const } };
  const receipt = { invoice: issued, accessRevokedAt: null };
  await tx.customerStatementLink.updateMany({ where: { customerId, accessRevokedAt: null }, data });
  await tx.invoice.updateMany({ where: { ...issued, accessRevokedAt: null }, data });
  await tx.payment.updateMany({ where: receipt, data });
  await tx.cancelledPayment.updateMany({ where: receipt, data });
  await tx.salesReturn.updateMany({ where: { businessId, invoice, accessRevokedAt: null }, data });
  await tx.paymentLink.updateMany({ where: { invoice, config: { businessId }, accessRevokedAt: null }, data });
  await tx.quotationApprovalLink.updateMany({
    where: { sharedCustomerId: customerId, quotation: { businessId }, revokedAt: null },
    data: { revokedAt: now, generation: { increment: 1 } },
  });
}

@Injectable()
export class CustomerLinksService {
  constructor(private readonly prisma: PrismaService) {}

  list(businessId: string, customerId: string) {
    return this.prisma.$transaction(async tx => (await inventory(tx, businessId, customerId, new Date())).view);
  }

  manage(businessId: string, customerId: string, userId: string, dto: ManageCustomerLinkDto) {
    return this.prisma.$transaction(async tx => {
      const now = new Date();
      const { rows, view, archived } = await inventory(tx, businessId, customerId, now);
      if (archived && dto.action !== 'revoke' && dto.action !== 'revoke-all') {
        throw new ConflictException('Pulihkan pelanggan sebelum mengaktifkan atau mengubah tautan.');
      }
      let changes: object;
      if (dto.action === 'revoke-all') {
        if (view.version !== dto.expectedVersion) throw stale();
        changes = { count: rows.filter(row => !row.accessRevokedAt).length };
        await revokeAll(tx, businessId, customerId, now);
      } else {
        const link = rows[view.links.findIndex(item => item.version === dto.expectedVersion)];
        if (!link || !['rotate', 'revoke', 'expire'].includes(dto.action)) throw stale();
        if (!(await changeOne(tx, link, dto, now)).count) throw stale();
        // Never persist bearer URLs or checkout IDs in the audit log.
        changes = { kind: link.kind, label: link.label, contentVersion: link.contentVersion, expiresAt: dto.expiresAt };
      }
      await tx.auditLog.create({ data: {
        businessId, userId, resource: 'customer-link', resourceId: customerId, action: dto.action, changes: JSON.stringify(changes),
      } });
      return (await inventory(tx, businessId, customerId, new Date())).view;
    });
  }
}
