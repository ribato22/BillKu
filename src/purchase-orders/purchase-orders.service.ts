import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { Prisma, PurchaseOrderStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { jakartaDateKey } from '../common/jakarta-calendar';
import { documentAmount } from '../payments/payment-receipt';
import { currencyScale } from '../reports/report-currency';
import {
  CorrectPurchaseReturnDto, PreviewReturnCorrectionDto,
  CorrectPurchaseReceiptDto, CorrectReturnSettlementDto, CorrectSupplierPaymentDto, CreatePurchaseOrderDto, PurchaseOrderItemDto,
  PurchaseReturnDto, ReceivePurchaseDto, SettlePurchaseReturnDto, SupplierPaymentDto, UpdatePurchaseOrderDto,
} from './dto';
import { assertStockExpectation, correctPurchase, receivePurchase } from './purchase-receipts';
import { pendingReturn, recordPurchaseReturn, returnVersion, settlePurchaseReturn, settlementState } from './purchase-returns';
import { correctSettlement } from './settlement-correction';
import { correctReturn, correctionState, previewReturnCorrection } from './return-correction';
import { findPurchaseRequest, PurchaseRequestScope } from './purchase-request';
import { legacyPayment } from './supplier-history';
import { applyReceiptAmount, correctInstallment, paymentHistory, purchaseDay, recordInstallment, supplierPayments } from './supplier-payments';

const listFields = {
  items: { orderBy: { id: 'asc' } },
  payments: { select: { amount: true, kind: true } },
  returns: { select: { mode: true, qty: true, refundAmount: true, settledAt: true,
    settlements: { select: { qty: true, amount: true } } } },
  _count: { select: { receipts: true } },
} satisfies Prisma.PurchaseOrderInclude;

const detailFields = {
  ...listFields,
  payments: supplierPayments,
  returns: {
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { ...listFields.returns.select, id: true, receiptItemId: true, total: true, creditAmount: true,
      reason: true, createdAt: true, actorName: true, settlementActorName: true, refundMethod: true, sourceSettlementId: true,
      correction: { select: { previousQty: true, actualQty: true, previousCreditAmount: true, previousRefundAmount: true,
        previousTotal: true, replacementId: true, reason: true, actorName: true, createdAt: true } },
      settlements: { orderBy: [{ date: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
        select: { id: true, requestId: true, qty: true, amount: true, date: true, refundMethod: true, actorName: true,
          corrections: { orderBy: { revision: 'desc' }, select: { id: true, previousQty: true, actualQty: true,
            previousAmount: true, actualAmount: true, reason: true, date: true, actorName: true } } } } },
  },
  items: {
    ...listFields.items,
    include: { product: { select: {
      id: true, businessId: true, name: true, unit: true, price: true, trackStock: true,
      currentStock: true, unitCost: true, unitCostCurrencyCode: true, stockValue: true,
    } } },
  },
  receipts: {
    orderBy: { createdAt: 'desc' },
    include: { items: { orderBy: { id: 'asc' }, include: {
      corrections: { orderBy: { actualQty: 'asc' } },
    } } },
  },
} satisfies Prisma.PurchaseOrderInclude;

function orderSummary({ _count, returns, payments, ...order }: Prisma.PurchaseOrderGetPayload<{ include: typeof listFields }>) {
  const remaining = order.receivedAmount - order.paidAmount;
  const pending = returns.filter(row => !row.settledAt).map(pendingReturn);
  const refunds = pending.reduce((sum, row) => sum + row.remainingRefundAmount, 0n);
  return {
    ...order, subtotal: documentAmount(order.subtotal), taxAmount: documentAmount(order.taxAmount), total: documentAmount(order.total),
    receivedAmount: documentAmount(order.receivedAmount), paidAmount: documentAmount(order.paidAmount),
    legacyPaymentAmount: documentAmount(legacyPayment({ paidAmount: order.paidAmount, payments, returns })),
    netPaidAmount: documentAmount(order.paidAmount + refunds), pendingRefundAmount: documentAmount(refunds),
    pendingReplacementQty: pending.reduce((sum, row) => sum + row.remainingReplacementQty, 0),
    remainingAmount: documentAmount(remaining),
    overdue: remaining > 0n && !!order.dueDate && jakartaDateKey(order.dueDate) < jakartaDateKey(new Date(Date.now())),
    partial: order.status !== 'received' && order.items.some(item => item.receivedQty > 0),
    legacyReceived: order.status === 'received' && !_count.receipts,
    items: order.items.map(item => ({
      ...item, remainingQty: item.qty - item.receivedQty,
      unitPrice: documentAmount(item.unitPrice), amount: documentAmount(item.amount),
    })),
  };
}

async function orderDetail(tx: Prisma.TransactionClient, businessId: string, id: string) {
  const order = await tx.purchaseOrder.findFirst({ where: { id, businessId }, include: detailFields });
  if (!order) throw new NotFoundException('Pesanan pembelian tidak ditemukan.');
  const { receipts, payments, ...base } = order;
  const summary = orderSummary({ ...base, payments });
  const items = summary.items.map((item, index) => {
    const product = order.items[index].product;
    return {
      ...item,
      product: product?.businessId === businessId ? {
        ...product, price: documentAmount(product.price), unitCost: product.unitCost === null ? null : documentAmount(product.unitCost),
      } : null,
    };
  });
  const descriptions = new Map(items.map(item => [item.id, item.description]));
  const lines = new Map(receipts.flatMap(receipt => receipt.items).map(line => [line.id, line]));
  const quantities = new Map<number, number>();
  const replacementReturns = new Map<string, number>();
  const replacements = new Map(order.returns.flatMap(r => r.settlements).map(part => [part.id, part.qty]));
  const voided = new Map<number | string, number>();
  for (const row of order.returns) {
    const origin = row.sourceSettlementId ?? row.receiptItemId;
    if (!row.qty) voided.set(origin, (voided.get(origin) ?? 0) + 1);
    if (row.sourceSettlementId) {
      replacementReturns.set(row.sourceSettlementId, (replacementReturns.get(row.sourceSettlementId) ?? 0) + row.qty);
    } else {
      quantities.set(row.receiptItemId, (quantities.get(row.receiptItemId) ?? 0) + row.qty);
    }
  }
  const refundAccounts = new Map(payments.filter(p => p.kind === 'supplier_refund').map(p => [p.requestId, p.cashAccountId]));
  const returns = order.returns.map(row => {
    const line = lines.get(row.receiptItemId)!;
    const pending = pendingReturn(row);
    const settlements = row.settlements.map(({ requestId, ...part }) => {
      const returnedQty = replacementReturns.get(part.id) ?? 0;
      return { ...part, cashAccountId: refundAccounts.get(requestId) ?? null,
        amount: documentAmount(part.amount), returnedQty, returnableQty: part.qty - returnedQty,
        cancelled: !part.qty && !part.amount, returnVersion: returnVersion(order, line, returnedQty, part.id, part.corrections.length, voided.get(part.id)),
        corrections: part.corrections.map(change => ({
          ...change, previousAmount: documentAmount(change.previousAmount), actualAmount: documentAmount(change.actualAmount),
        })) };
    });
    const max = row.sourceSettlementId
      ? (replacements.get(row.sourceSettlementId) ?? 0) - (replacementReturns.get(row.sourceSettlementId) ?? 0)
      : line.actualQty - (quantities.get(line.id) ?? 0);
    const change = row.correction;
    return { ...row, receiptItemId: String(row.receiptItemId), itemId: line.itemId, description: descriptions.get(line.itemId),
      ...correctionState(order, row, max + row.qty, !!line.stockProductId),
      correction: change && { ...change, previousTotal: documentAmount(change.previousTotal),
        previousCreditAmount: documentAmount(change.previousCreditAmount), previousRefundAmount: documentAmount(change.previousRefundAmount) },
      ...settlementState(row, pending), settlements,
      remainingRefundAmount: documentAmount(pending.remainingRefundAmount), remainingReplacementQty: pending.remainingReplacementQty,
      total: documentAmount(row.total), refundAmount: documentAmount(row.refundAmount), creditAmount: documentAmount(row.creditAmount),
      status: row.settledAt ? 'settled' : 'pending' };
  });
  const history = receipts.map(receipt => ({
    id: receipt.id, createdAt: receipt.createdAt, actorName: receipt.actorName, billable: receipt.billable,
    items: receipt.items.map(line => {
      const returnedQty = quantities.get(line.id) ?? 0;
      return {
        id: String(line.id), itemId: line.itemId, description: descriptions.get(line.itemId), qty: line.qty,
        actualQty: line.actualQty, stockDelta: line.stockProductId ? line.qty : 0,
        returnedQty, returnableQty: receipt.billable ? line.actualQty - returnedQty : 0,
        returnVersion: returnVersion(order, line, returnedQty, undefined, 0, voided.get(line.id)),
        corrections: line.corrections.map(correction => ({
          ...correction, stockDelta: line.stockProductId ? correction.actualQty - correction.previousQty : 0,
        })),
      };
    }),
  }));
  return { ...summary, items, history, payments: paymentHistory(payments), returns };
}

function orderItems(lines: PurchaseOrderItemDto[]) {
  if (!lines.length || lines.length > 100) throw new BadRequestException('Isi 1 sampai 100 baris pesanan.');
  const items = lines.map(({ productId, description, qty, unitPrice }) => {
    if (!description.trim() || !Number.isInteger(qty) || qty < 1 || qty > 2147483647 ||
        !Number.isSafeInteger(unitPrice) || unitPrice < 0) {
      throw new BadRequestException('Periksa nama, jumlah dan harga beli barang.');
    }
    return { productId: productId ?? null, description: description.trim(), qty,
      unitPrice: BigInt(unitPrice), amount: BigInt(unitPrice) * BigInt(qty) };
  });
  const subtotal = items.reduce((sum, item) => sum + item.amount, 0n);
  if (subtotal > 9223372036854775807n) throw new BadRequestException('Total pesanan terlalu besar.');
  return { items, subtotal };
}

async function validateCatalog(tx: Prisma.TransactionClient, businessId: string, lines: PurchaseOrderItemDto[]) {
  const ids = lines.flatMap(item => item.productId == null ? [] : [item.productId]);
  const products = await tx.product.findMany({
    where: { businessId, archivedAt: null, id: { in: ids } }, select: { id: true, trackStock: true },
  });
  const catalog = new Map(products.map(product => [product.id, product]));
  for (const line of lines) {
    assertStockExpectation(line.expectedStockProductId, line.productId ? catalog.get(line.productId) : null);
  }
  if (catalog.size !== ids.length) throw new BadRequestException('Periksa produk yang tidak tersedia atau dipilih dua kali.');
}

@Injectable()
export class PurchaseOrdersService {
  constructor(private prisma: PrismaService) {}

  findRequest(businessId: string, kind: string, key: string, scope: PurchaseRequestScope) {
    return findPurchaseRequest(this.prisma, businessId, kind, key.toLowerCase(), scope);
  }

  async findAll(businessId: string, query: { status?: string; page?: number; limit?: number } = {}) {
    const { status, page = 1, limit = 20 } = query;
    if ((status && !Object.values(PurchaseOrderStatus).includes(status as PurchaseOrderStatus)) ||
        !Number.isSafeInteger(page) || !Number.isSafeInteger(limit) || page < 1 || limit < 1 || limit > 100 ||
        (page - 1) * limit > 2147483647) {
      throw new BadRequestException('Filter pesanan tidak valid.');
    }
    const where = { businessId, status: (status || undefined) as PurchaseOrderStatus | undefined };
    const [orders, total] = await this.prisma.$transaction([
      this.prisma.purchaseOrder.findMany({
        where, include: listFields, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: (page - 1) * limit, take: limit,
      }),
      this.prisma.purchaseOrder.count({ where }),
    ]);
    return { data: orders.map(orderSummary), pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
  }

  findOne(businessId: string, id: string) {
    return orderDetail(this.prisma, businessId, id);
  }

  async payables(businessId: string) {
    const orders = await this.prisma.purchaseOrder.findMany({
      where: { businessId, OR: [
        { receivedAmount: { gt: this.prisma.purchaseOrder.fields.paidAmount } },
        { returns: { some: { settledAt: null } } },
      ] },
      orderBy: [{ currencyCode: 'asc' }, { dueDate: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }],
      include: listFields,
    });
    const groups = new Map<string, {
      currencyCode: string; currencyMinorUnit: number; remaining: bigint; overdue: bigint; orders: ReturnType<typeof orderSummary>[];
      pendingRefunds: bigint; pendingReplacementQty: number;
    }>();
    const digits = new Map<string, number>();
    for (const order of orders) {
      digits.set(order.currencyCode, Math.max(digits.get(order.currencyCode) ?? 0, order.currencyMinorUnit));
    }
    for (const order of orders) {
      const { currencyCode, currencyMinorUnit } = order;
      const groupDigits = digits.get(currencyCode)!;
      const scale = currencyScale(currencyMinorUnit, groupDigits);
      const group = groups.get(currencyCode) ?? {
        currencyCode, currencyMinorUnit: groupDigits, remaining: 0n, overdue: 0n, orders: [] as ReturnType<typeof orderSummary>[],
        pendingRefunds: 0n, pendingReplacementQty: 0,
      };
      const summary = orderSummary(order);
      group.orders.push(summary);
      group.remaining += (order.receivedAmount - order.paidAmount) * scale;
      group.pendingRefunds += BigInt(summary.pendingRefundAmount) * scale;
      group.pendingReplacementQty += summary.pendingReplacementQty;
      if (summary.overdue) group.overdue += (order.receivedAmount - order.paidAmount) * scale;
      groups.set(currencyCode, group);
    }
    return [...groups.values()].map(({ remaining, overdue, pendingRefunds, ...group }) => ({
      ...group, remainingAmount: documentAmount(remaining), overdueAmount: documentAmount(overdue),
      pendingRefundAmount: documentAmount(pendingRefunds),
    }));
  }

  async create(businessId: string, dto: CreatePurchaseOrderDto) {
    const vendorName = dto.vendorName.trim();
    const orderDate = new Date(dto.orderDate);
    const expectedDate = dto.expectedDate ? new Date(dto.expectedDate) : null;
    const paymentTerms = dto.paymentTerms ?? 'credit';
    const dueDate = dto.dueDate == null ? null : purchaseDay(dto.dueDate);
    if (!vendorName || !Number.isFinite(orderDate.getTime()) ||
        (expectedDate && (!Number.isFinite(expectedDate.getTime()) || jakartaDateKey(expectedDate) < jakartaDateKey(orderDate)))) {
      throw new BadRequestException('Periksa nama pemasok dan tanggal pesanan.');
    }
    if (!['credit', 'cash'].includes(paymentTerms) ||
        (dueDate && (paymentTerms === 'cash' || jakartaDateKey(dueDate) < jakartaDateKey(orderDate)))) {
      throw new BadRequestException('Jatuh tempo hanya untuk pembelian tempo dan tidak boleh mendahului tanggal pesanan.');
    }
    const { items, subtotal } = orderItems(dto.items);
    const request = dto.requestId && 'purchase:' + businessId + ':' + dto.requestId.toLowerCase();
    const payloadHash = request && createHash('sha256').update(JSON.stringify([
      vendorName, dto.vendorEmail, dto.vendorPhone, dto.notes, orderDate, expectedDate, dto.currencyCode,
      items.map(item => [item.productId, item.description, item.qty, String(item.unitPrice)]),
      // Keep the old hash for retries of requests created before payment terms existed.
      ...(paymentTerms === 'credit' && !dueDate ? [] : [paymentTerms, dueDate]),
    ])).digest('hex');

    return this.prisma.$transaction(async tx => {
      if (request) {
        const prior = await tx.auditLog.findUnique({ where: { id: request } });
        if (prior) {
          if (prior.businessId !== businessId || JSON.parse(prior.changes || '{}').payloadHash !== payloadHash) {
            throw new ConflictException('Referensi ini sudah digunakan untuk pesanan lain.');
          }
          return orderDetail(tx, businessId, prior.resourceId);
        }
      }
      const business = await tx.business.findUniqueOrThrow({
        where: { id: businessId }, select: { userId: true, defaultCurrency: { select: { code: true, minorUnit: true } } },
      });
      if (dto.currencyCode !== undefined && dto.currencyCode !== business.defaultCurrency.code) {
        throw new ConflictException('Mata uang usaha berubah. Muat ulang pesanan.');
      }
      await validateCatalog(tx, businessId, dto.items);
      const prefix = 'PO-' + jakartaDateKey(new Date()).slice(0, 7).replace('-', '') + '-';
      const [last] = await tx.$queryRaw<{ seq: bigint }[]>`SELECT COALESCE(MAX(CAST(substr(order_number, ${prefix.length + 1}) AS INTEGER)), 0) AS seq
        FROM purchase_orders WHERE business_id = ${businessId} AND order_number LIKE ${prefix + '%'}`;
      const orderNumber = prefix + (last.seq + 1n).toString().padStart(4, '0');
      const order = await tx.purchaseOrder.create({ data: {
        businessId, vendorName, vendorEmail: dto.vendorEmail, vendorPhone: dto.vendorPhone, orderNumber,
        orderDate, expectedDate, paymentTerms, dueDate, notes: dto.notes, currencyCode: business.defaultCurrency.code,
        currencyMinorUnit: business.defaultCurrency.minorUnit, subtotal, total: subtotal, items: { create: items },
      } });
      await tx.auditLog.create({ data: {
        id: request || undefined, businessId, userId: business.userId, resource: 'purchase-order', resourceId: order.id,
        action: 'create', changes: JSON.stringify({ orderNumber, payloadHash }),
      } });
      return orderDetail(tx, businessId, order.id);
    });
  }

  async update(businessId: string, id: string, dto: UpdatePurchaseOrderDto) {
    return this.prisma.$transaction(async tx => {
      const order = await tx.purchaseOrder.findFirst({ where: { id, businessId }, include: { _count: listFields._count } });
      if (!order) throw new NotFoundException('Pesanan pembelian tidak ditemukan.');
      const { status, ...edits } = dto;
      const statusOnly = Object.values(edits).every(value => value === undefined);
      if (status !== undefined && status !== 'sent' && status !== 'cancelled') {
        throw new ConflictException('Status barang diterima hanya dapat dicatat lewat penerimaan.');
      }
      if (statusOnly && status === order.status) return orderDetail(tx, businessId, id);
      const cancelSent = order.status === 'sent' && statusOnly && status === 'cancelled';
      if (order._count.receipts || (order.status !== 'draft' && !cancelSent)) {
        throw new ConflictException('Pesanan ini sudah terkunci.');
      }
      if (dto.vendorName !== undefined && !dto.vendorName?.trim()) throw new BadRequestException('Isi nama pemasok.');
      const data: Prisma.PurchaseOrderUpdateInput = {
        vendorName: dto.vendorName?.trim(), vendorEmail: dto.vendorEmail, vendorPhone: dto.vendorPhone,
        notes: dto.notes, status: dto.status,
      };
      if (dto.items) {
        await validateCatalog(tx, businessId, dto.items);
        const { items, subtotal } = orderItems(dto.items);
        data.items = { deleteMany: {}, create: items };
        data.subtotal = subtotal;
        data.total = subtotal + order.taxAmount;
      }
      await tx.purchaseOrder.update({ where: { id }, data });
      return orderDetail(tx, businessId, id);
    });
  }

  async remove(businessId: string, id: string) {
    const result = await this.prisma.purchaseOrder.deleteMany({ where: { id, businessId, status: 'draft', receipts: { none: {} } } });
    if (!result.count) {
      if (!await this.prisma.purchaseOrder.count({ where: { id, businessId } })) throw new NotFoundException('Pesanan pembelian tidak ditemukan.');
      throw new ConflictException('Hanya draf tanpa penerimaan yang dapat dihapus.');
    }
    return { message: 'Purchase Order deleted' };
  }

  async receiveStock(businessId: string, id: string, dto: ReceivePurchaseDto = {}) {
    return this.prisma.$transaction(async tx => {
      const change = await receivePurchase(tx, businessId, id, dto);
      await applyReceiptAmount(tx, change);
      return orderDetail(tx, businessId, id);
    });
  }

  async correctReceipt(businessId: string, id: string, receiptItemId: number, dto: CorrectPurchaseReceiptDto) {
    return this.prisma.$transaction(async tx => {
      const change = await correctPurchase(tx, businessId, id, receiptItemId, dto);
      await applyReceiptAmount(tx, change);
      return orderDetail(tx, businessId, id);
    });
  }

  async paySupplier(businessId: string, id: string, dto: SupplierPaymentDto) {
    return this.prisma.$transaction(async tx => {
      await recordInstallment(tx, businessId, id, dto);
      return orderDetail(tx, businessId, id);
    });
  }

  async correctSupplierPayment(businessId: string, id: string, paymentId: string, dto: CorrectSupplierPaymentDto) {
    return this.prisma.$transaction(async tx => {
      await correctInstallment(tx, businessId, id, paymentId, dto);
      return orderDetail(tx, businessId, id);
    });
  }

  async returnPurchase(businessId: string, id: string, receiptItemId: number, dto: PurchaseReturnDto) {
    return this.prisma.$transaction(async tx => {
      await recordPurchaseReturn(tx, businessId, id, receiptItemId, dto);
      return orderDetail(tx, businessId, id);
    });
  }

  async previewReturnCorrection(businessId: string, id: string, returnId: string, dto: PreviewReturnCorrectionDto) {
    return this.prisma.$transaction(tx => previewReturnCorrection(tx, businessId, id, returnId, dto));
  }

  async correctReturn(businessId: string, id: string, returnId: string, dto: CorrectPurchaseReturnDto) {
    return this.prisma.$transaction(async tx => {
      await correctReturn(tx, businessId, id, returnId, dto);
      return orderDetail(tx, businessId, id);
    });
  }

  async settleReturn(businessId: string, id: string, returnId: string, dto: SettlePurchaseReturnDto) {
    return this.prisma.$transaction(async tx => {
      await settlePurchaseReturn(tx, businessId, id, returnId, dto);
      return orderDetail(tx, businessId, id);
    });
  }

  async correctReturnSettlement(businessId: string, id: string, returnId: string, settlementId: string, dto: CorrectReturnSettlementDto) {
    return this.prisma.$transaction(async tx => {
      await correctSettlement(tx, businessId, id, returnId, settlementId, dto);
      return orderDetail(tx, businessId, id);
    });
  }
}
