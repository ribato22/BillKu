import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AuditService } from '../audit/audit.service';
import { CreditNotesService } from '../credit-notes/credit-notes.service';
import { DeliveryNotesService } from '../delivery-notes/delivery-notes.service';
import { InvoiceNumberingService } from '../invoice-numbering/invoice-numbering.service';
import { PaymentsService } from '../payments/payments.service';
import { PrismaService } from '../prisma/prisma.service';
import { CreateSalesReturnDto } from './dto/sales-return.dto';
import { captureIssuedCosts } from './invoice-margin';
import { InvoicesService } from './invoices.service';
import { SalesReturnsService } from './sales-returns.service';

describe('sales return settlement', () => {
  let dir: string, db: PrismaService, returns: SalesReturnsService, deliveries: DeliveryNotesService, payments: PaymentsService;
  let b: string, actor: string, invoiceId: string, itemId: string, productId: string;
  beforeAll(async () => {
    dir = mkdtempSync(resolve('node_modules', 'billku-return-'));
    const datasourceUrl = 'file:' + join(dir, 'test.db').replaceAll('\\', '/');
    execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: datasourceUrl }, stdio: 'pipe',
    });
    db = new PrismaService({ datasourceUrl });
    const audit = new AuditService(db);
    returns = new SalesReturnsService(db, audit);
    deliveries = new DeliveryNotesService(db, audit);
    payments = new PaymentsService(db);
    await db.currency.create({ data: { code: 'IDR', name: 'Rupiah', symbol: 'Rp', minorUnit: 0, symbolPosition: 'prefix' } });
  }, 30000);
  afterAll(async () => { if (db) await db.$disconnect(); if (dir) rmSync(dir, { recursive: true, force: true }); });
  beforeEach(async () => {
    const business = await db.business.create({ data: { name: 'Seller', user: { create: {
      email: randomUUID() + '@example.test', passwordHash: 'test' } } } });
    b = business.id;
    actor = business.userId;
    const customer = await db.customer.create({ data: { businessId: b, name: 'Buyer' } });
    const product = await db.product.create({ data: { businessId: b, price: 100, name: 'Goods', trackStock: true,
      currentStock: 3, unitCost: 33, stockValue: '100', unitCostCurrencyCode: 'IDR' } });
    productId = product.id;
    const invoice = await db.invoice.create({ data: { businessId: b, customerId: customer.id, invoiceNumber: 'INV',
      publicId: randomUUID(), issueDate: new Date(), dueDate: new Date(), status: 'sent', currencyCode: 'IDR',
      currencyMinorUnit: 0, subtotal: 300, discountAmount: 10, taxAmount: 32, total: 322,
      items: { create: { productId, description: 'Goods', qty: 3, unitPrice: 100, total: 300 } },
    }, include: { items: true } });
    invoiceId = invoice.id;
    itemId = invoice.items[0].id;
    await db.$transaction(tx => captureIssuedCosts(tx, invoice.id, b, 'draft'));
  });
  const list = () => returns.list(b, invoiceId, actor);
  const stock = () => db.product.findUniqueOrThrow({ where: { id: productId } });
  const pay = (amount: number) => payments.create(b, invoiceId, { method: 'cash', amount, date: new Date().toISOString() });
  const request = async (qty: number, restock: boolean, refund = 0) => ({
    expectedVersion: (await list()).version, items: [{ invoiceItemId: itemId, qty, restock }],
    reason: 'Owner only', requestId: randomUUID(), confirmedRefundAmount: refund, refundMethod: refund ? 'transfer' : undefined,
  });
  const commit = (dto: CreateSalesReturnDto) => returns.create(b, invoiceId, actor, dto);
  const revision = async (qty: number, confirmedRefundDelta: number, restock = true) => ({
    expectedVersion: (await list()).version, requestId: randomUUID(), reason: 'Internal correction',
    items: qty ? [{ invoiceItemId: itemId, qty, restock }] : [],
    confirmedRefundDelta, refundMethod: confirmedRefundDelta > 0 ? 'cash' : undefined,
  });
  const revise = (id: string, dto: Awaited<ReturnType<typeof revision>>) => returns.revise(b, invoiceId, id, actor, dto);
  const deliver = async (qty: number) => {
    const note = await deliveries.create(b, { invoiceId, recipient: 'Buyer', deliveryDate: '2026-01-01',
      items: [{ invoiceItemId: itemId, description: 'Goods', qty }] });
    return deliveries.confirm(b, note.id, actor, {});
  };

  it('recovery checks resolve lost return, correction and cancellation replies without reposting anything', async () => {
    await pay(200);
    await deliver(3);
    const lookup = (key: string, revisionId?: string) => returns.findRequest(b, invoiceId, actor, key, revisionId);
    const snapshot = async () => [await list(), await stock(), await db.stockMovement.count({ where: { businessId: b } }),
      await db.creditNote.findMany({ where: { invoiceId }, orderBy: { id: 'asc' } })];
    const dto = await request(2, true, 93);
    expect(await lookup(dto.requestId)).toEqual({ status: 'missing', invoiceId });
    const first = await commit(dto);
    await db.salesReturn.update({ where: { id: first.id }, data: { accessRevokedAt: new Date() } });
    const before = await snapshot();
    expect(await lookup(dto.requestId.toUpperCase())).toEqual({ status: 'saved', invoiceId, returnNumber: first.returnNumber });
    await expect(returns.publicProof(first.publicId!)).rejects.toThrow('tidak tersedia');
    expect(await snapshot()).toEqual(before);

    const change = await revision(1, -93);
    expect(await lookup(change.requestId, first.id)).toEqual({ status: 'missing', invoiceId });
    await revise(first.id, change);
    const second = (await list()).history.find(row => row.status === 'active')!;
    const afterCorrection = await snapshot();
    expect(await lookup(change.requestId, first.id)).toEqual({ status: 'saved', invoiceId, returnNumber: second.returnNumber });
    expect(await lookup(change.requestId)).toEqual({ status: 'missing', invoiceId });
    expect(await lookup(dto.requestId)).toEqual({ status: 'changed', invoiceId });
    await expect(lookup(change.requestId, second.id)).rejects.toThrow('Referensi');
    expect(await snapshot()).toEqual(afterCorrection);

    const cancel = await revision(0, 0);
    await revise(second.id, cancel);
    const afterCancellation = await snapshot();
    expect(await lookup(change.requestId, first.id)).toEqual({ status: 'changed', invoiceId });
    expect(await lookup(randomUUID(), second.id)).toEqual({ status: 'changed', invoiceId });
    for (let i = 0; i < 2; i++) {
      expect(await lookup(cancel.requestId, second.id)).toEqual({ status: 'saved', invoiceId, returnNumber: second.returnNumber });
    }
    expect(await snapshot()).toEqual(afterCancellation);
  });

  it('recovery checks require the correct business, owner, invoice and revision target', async () => {
    const dto = await request(1, false);
    const saved = await commit(dto);
    await expect(returns.findRequest('other', invoiceId, actor, dto.requestId)).rejects.toThrow('Faktur');
    await expect(returns.findRequest(b, invoiceId, 'other', dto.requestId)).rejects.toThrow('Faktur');
    await expect(returns.findRequest(b, 'other', actor, dto.requestId)).rejects.toThrow('Faktur');
    await expect(returns.findRequest(b, invoiceId, actor, randomUUID(), '')).rejects.toThrow('retur');
    await expect(returns.findRequest(b, invoiceId, actor, randomUUID(), 'other')).rejects.toThrow('Retur');
    await db.salesReturn.update({ where: { id: saved.id }, data: { actorId: 'other' } });
    await expect(returns.findRequest(b, invoiceId, actor, dto.requestId)).rejects.toThrow('Referensi');
  });

  const ownerViews = async () => {
    const invoices = new InvoicesService(db, new InvoiceNumberingService(db));
    const [detail, page] = await Promise.all([invoices.findOne(b, invoiceId), invoices.findAll(b)]);
    return [detail, page.data[0]];
  };

  it('keeps owner list and detail in sync after refund correction and cancellation without reopening the invoice', async () => {
    await pay(322);
    const saved = await commit(await request(1, false, 107));
    await db.salesReturn.update({ where: { id: saved.id }, data: { accessRevokedAt: new Date() } });
    for (const invoice of await ownerViews()) {
      expect(invoice).toMatchObject({ status: 'paid', remaining: 0, totalPaid: 322, refundAmount: 107, netPaid: 215,
        payments: [{ amount: 322 }] });
      expect(invoice).not.toHaveProperty('salesReturns');
    }
    await revise(saved.id, await revision(2, 108, false));
    for (const invoice of await ownerViews()) {
      expect(invoice).toMatchObject({ status: 'paid', remaining: 0, totalPaid: 322, refundAmount: 215, netPaid: 107 });
    }
    const replacement = await db.salesReturn.findFirstOrThrow({ where: { invoiceId, reversedAt: null } });
    await revise(replacement.id, await revision(0, -215, false));
    for (const invoice of await ownerViews()) {
      expect(invoice).toMatchObject({ status: 'paid', remaining: 0, totalPaid: 322 });
      expect(invoice).not.toHaveProperty('refundAmount');
      expect(invoice).not.toHaveProperty('netPaid');
    }
  });

  it('deducts only matching cash refunds, excluding credits, foreign businesses and other currencies', async () => {
    await pay(200);
    const first = await commit(await request(2, false, 93));
    const second = await commit(await request(1, false, 107));
    for (const invoice of await ownerViews()) {
      expect(invoice).toMatchObject({ totalCredited: 122, totalPaid: 200, refundAmount: 200, netPaid: 0, remaining: 0 });
    }
    await db.salesReturn.update({ where: { id: second.id }, data: { currencyCode: 'USD' } });
    for (const invoice of await ownerViews()) expect(invoice).toMatchObject({ refundAmount: 93, netPaid: 107 });
    await db.salesReturn.update({ where: { id: first.id }, data: { businessId: 'other' } });
    for (const invoice of await ownerViews()) expect(invoice).not.toHaveProperty('refundAmount');
  });

  it('returns only delivered free goods, with no refund, credit or duplicate stock', async () => {
    await db.invoice.update({ where: { id: invoiceId }, data: {
      status: 'paid', discountType: 'percent', discountValue: 100, discountAmount: 300, taxAmount: 0, total: 0,
    } });
    expect(await list()).toMatchObject({ freeInvoice: true, items: [{ availableQty: 0 }] });
    await expect(commit(await request(1, false))).rejects.toThrow('Jumlah');
    const note = await deliver(2);
    expect(await list()).toMatchObject({ items: [{ availableQty: 2, restockableQty: 2 }] });
    await expect(commit(await request(3, false))).rejects.toThrow('Jumlah');
    await expect(commit(await request(1, true, 1))).rejects.toThrow('Konfirmasikan');
    const input = await request(2, true);
    const saved = await commit(input);
    expect(await commit(input)).toEqual(saved);
    expect(await returns.publicProof(saved.publicId!)).toMatchObject({
      freeInvoice: true, total: 0, creditAmount: 0, refundAmount: 0, remainingAfter: 0, status: 'active',
    });
    expect((await stock()).currentStock).toBe(3);
    const correction = await revision(1, 0, false);
    await revise(saved.id, correction);
    const replacement = (await list()).history.find(row => row.status === 'active')!;
    expect((await stock()).currentStock).toBe(1);
    await revise(replacement.id, await revision(0, 0));
    await deliveries.correctItem(b, note.id, note.items[0].id, actor, {
      requestId: randomUUID(), expectedQty: 2, actualQty: 1, reason: 'One unit was never delivered',
    });
    expect(await list()).toMatchObject({ items: [{ availableQty: 1, restockableQty: 1 }] });
    await expect(commit(await request(2, true))).rejects.toThrow('Jumlah');
    expect((await stock()).currentStock).toBe(2);
    expect(await db.creditNote.count({ where: { invoiceId } })).toBe(0);
    expect(await db.payment.count({ where: { invoiceId } })).toBe(0);
    expect(await db.invoice.findUnique({ where: { id: invoiceId } })).toMatchObject({ status: 'paid', total: 0n });
  });

  it('checks only the extra physical cash on refund revisions and rolls back stock on a shortfall', async () => {
    const { id: cashAccountId } = await db.openingBalance.create({ data: {
      businessId: b, kind: 'cash', account: 'Laci', accountKey: 'laci', currencyCode: 'IDR', currencyMinorUnit: 0,
      amount: 215, date: new Date('2020-01-01'),
    } });
    await pay(322);
    await deliver(3);
    await expect(commit({ ...await request(3, true, 322), cashAccountId })).rejects.toMatchObject({ status: 409 });
    expect((await stock()).currentStock).toBe(0);
    expect((await list()).history).toHaveLength(0);
    const input = { ...await request(1, true, 107), cashAccountId };
    const first = await commit(input);
    const tooMuch = { ...await revision(3, 215), cashAccountId };
    await expect(revise(first.id, tooMuch)).rejects.toMatchObject({ status: 409 });
    expect((await stock()).currentStock).toBe(1);
    expect((await list()).history).toMatchObject([{ id: first.id, status: 'active' }]);
    const increase = { ...await revision(2, 108), cashAccountId };
    const moved = await revise(first.id, increase);
    expect(await revise(first.id, increase)).toEqual(moved);
    expect((await stock()).currentStock).toBe(2);
    const replacement = (await list()).history.find(row => row.status === 'active')!;
    expect(replacement.refundAmount).toBe(215);
    await revise(replacement.id, await revision(0, -215));
    expect((await stock()).currentStock).toBe(0);
  });

  it('attaches accounts only to new refund outflows and keeps them off public proofs', async () => {
    const account = (accountKey: string) => db.openingBalance.create({ data: {
      businessId: b, kind: 'bank', account: accountKey, accountKey, currencyCode: 'IDR', currencyMinorUnit: 0,
      amount: 10000, date: new Date('2020-01-01'),
    } });
    const first = await account('utama'), second = await account('cadangan');
    await expect(commit({ ...await request(1, false), cashAccountId: first.id })).rejects.toThrow('Konfirmasikan');
    await pay(322);
    const input = { ...await request(1, false, 107), cashAccountId: first.id };
    await expect(commit({ ...input, cashAccountId: 'missing' })).rejects.toThrow('rekening');
    const saved = await commit(input);
    expect(await commit(input)).toEqual(saved);
    await expect(commit({ ...input, cashAccountId: second.id })).rejects.toThrow('digunakan');
    expect(JSON.stringify(await returns.publicProof(saved.publicId!))).not.toContain(first.id);
    const stale = await revision(2, 108, false);
    await db.salesReturn.update({ where: { id: saved.id }, data: { cashAccountId: second.id } });
    await expect(revise(saved.id, stale)).rejects.toThrow('berubah');
    expect(await commit(input)).toEqual(saved);
    await db.salesReturn.update({ where: { id: saved.id }, data: { cashAccountId: first.id } });
    const increase = { ...await revision(2, 108, false), cashAccountId: second.id };
    const missing = { ...increase, cashAccountId: 'missing' };
    await expect(revise(saved.id, missing)).rejects.toThrow('rekening');
    await revise(saved.id, increase);
    const duplicate = { ...increase, cashAccountId: first.id };
    await expect(revise(saved.id, duplicate)).rejects.toThrow('digunakan');
    const replacement = await db.salesReturn.findFirstOrThrow({ where: { invoiceId, reversedAt: null } });
    expect(replacement).toMatchObject({ refundAmount: 215n, cashAccountId: second.id });
    const decrease = await revision(1, -108, false);
    const invalid = { ...decrease, cashAccountId: first.id };
    await expect(revise(replacement.id, invalid)).rejects.toThrow('selisih');
    await revise(replacement.id, decrease);
    const reduced = await db.salesReturn.findFirstOrThrow({ where: { invoiceId, reversedAt: null } });
    expect(reduced).toMatchObject({ refundAmount: 107n, cashAccountId: null });
    const cancel = await revision(0, -107, false);
    const match = await db.bankStatementEntry.create({ data: {
      businessId: b, account: first.account, accountKey: first.accountKey, date: reduced.createdAt,
      currencyCode: 'IDR', currencyMinorUnit: 0, amount: 107, description: 'Retur', reference: 'RT-1',
      direction: 'outgoing', recordKind: 'customerRefund', recordId: saved.id,
    } });
    await expect(revise(reduced.id, cancel)).rejects.toThrow('pencocokan');
    await db.bankStatementEntry.update({ where: { id: match.id }, data: { recordId: null, recordKind: null } });
    await revise(reduced.id, cancel);
    expect(await db.salesReturn.findUnique({ where: { id: saved.id } })).toMatchObject({ cashAccountId: first.id });
    expect(await db.salesReturn.count({ where: { invoiceId, reversedAt: null } })).toBe(0);
  });

  it('allocates rounded totals, credit and cash exactly once across three partial returns', async () => {
    const shipment = await deliver(3);
    const payment = await pay(200);
    const first = await request(1, true);
    expect(await returns.preview(b, invoiceId, actor, first)).toMatchObject({ creditAmount: 107, refundAmount: 0, remainingAfter: 15 });
    const [saved, duplicate] = await Promise.all([commit(first), commit(first)]);
    expect(saved).toEqual(duplicate);
    await expect(commit({ ...first, reason: 'Different' })).rejects.toThrow('digunakan');
    await expect(commit({ ...first, requestId: randomUUID() })).rejects.toThrow('berubah');
    const mixed = await request(1, true, 93);
    await expect(commit({ ...mixed, confirmedRefundAmount: 92 })).rejects.toThrow('Konfirmasikan');
    await expect(commit({ ...mixed, refundMethod: undefined })).rejects.toThrow('Konfirmasikan');
    expect(await commit(mixed)).toMatchObject({ total: 108, creditAmount: 15, refundAmount: 93, remainingAfter: 0 });
    await expect(deliveries.correctItem(b, shipment.id, shipment.items[0].id, actor, { requestId: randomUUID(),
      expectedQty: 3, actualQty: 1, reason: 'Untrue correction' })).rejects.toThrow('diretur');
    expect(await commit(await request(1, true, 107))).toMatchObject({ creditAmount: 0, refundAmount: 107 });
    expect(await commit(first)).toEqual(saved);
    await expect(commit(await request(1, false))).rejects.toThrow('melebihi');
    expect(await stock()).toMatchObject({ currentStock: 3, stockValue: '100' });
    expect(await db.stockMovement.count({ where: { businessId: b, kind: 'return' } })).toBe(3);
    const costs = await db.salesReturnItem.findMany({ where: { invoiceItemId: itemId }, orderBy: { id: 'asc' } });
    expect(costs.map(row => row.costAmount)).toEqual(['33', '34', '33']);
    const credits = await db.creditNote.findMany({ where: { invoiceId } });
    expect(credits).toHaveLength(2);
    await expect(new CreditNotesService(db).update(b, credits[0].id, { status: 'cancelled' })).rejects.toThrow('retur');
    await expect(payments.cancel(b, invoiceId, payment.id, { userId: actor, email: 'owner@example.test' }, null)).rejects.toThrow('pengembalian');
    expect(await db.auditLog.count({ where: { businessId: b, resource: 'sales-return' } })).toBe(3);
  });

  it('keeps damaged goods out of stock, blocks overdelivery and counts corrected stock only once', async () => {
    const shipment = await deliver(3);
    await commit(await request(1, true));
    await deliveries.correctItem(b, shipment.id, shipment.items[0].id, actor,
      { requestId: randomUUID(), expectedQty: 3, actualQty: 2, reason: 'Recount' });
    expect(await list()).toMatchObject({ items: [{ availableQty: 2, restockableQty: 1 }] });
    await expect(commit(await request(2, true))).rejects.toThrow('melebihi');
    await commit(await request(2, false));
    expect(await stock()).toMatchObject({ currentStock: 2, stockValue: '67' });
    expect((await deliveries.invoiceLines(b, invoiceId)).items[0].remaining).toBe('0');
    await expect(deliver(1)).rejects.toThrow('melebihi');
    expect((await list()).remaining).toBe(0);
  });

  it('blocks stale prices and foreign access, omits private data and respects independent link lifetimes', async () => {
    const stale = await request(1, false);
    await pay(322);
    await expect(commit(stale)).rejects.toThrow('berubah');
    await expect(returns.list(b, invoiceId, 'staff')).rejects.toThrow('ditemukan');
    await expect(returns.list('other', invoiceId, actor)).rejects.toThrow('ditemukan');
    await expect(commit(await request(1, true, 107))).rejects.toThrow('melebihi');
    const saved = await commit(await request(3, false, 322));
    const id = saved.publicId!;
    const proof = await returns.publicProof(id);
    expect(proof).toMatchObject({ refundAmount: 322, invoiceNumber: 'INV', customerName: 'Buyer' });
    expect(JSON.stringify(proof)).not.toMatch(/Owner only|costAmount|actorId|requestId|stockProductId|invoiceItemId|payloadHash/);
    await db.invoice.update({ where: { id: invoiceId }, data: { accessRevokedAt: new Date() } });
    expect((await returns.publicProof(id)).invoicePublicId).toBeNull();
    await db.salesReturn.update({ where: { publicId: id }, data: { accessExpiresAt: new Date(0) } });
    await expect(returns.publicProof(id)).rejects.toThrow('tersedia');
    expect((await list()).history[0].publicId).toBeNull();
  });

  it('rejects malformed fields and duplicate lines, and rolls back all records if restocking fails', async () => {
    await deliver(1);
    const dto = await request(1, true);
    const invalid = plainToInstance(CreateSalesReturnDto, { ...dto, items: [{ ...dto.items[0], restock: 'false' }] },
      { enableImplicitConversion: true });
    expect((await validate(invalid)).length).toBeGreaterThan(0);
    await expect(commit({ ...dto, items: [...dto.items, ...dto.items] })).rejects.toThrow('duplikasi');
    await expect(commit(await request(0.5, false))).rejects.toThrow('bulat');
    await db.product.update({ where: { id: productId }, data: { currentStock: 2147483647 } });
    await expect(commit(dto)).rejects.toThrow('kapasitas');
    expect((await list()).history).toHaveLength(0);
    expect(await db.creditNote.count({ where: { invoiceId } })).toBe(0);
  });

  it('splits one return across two deliveries and blocks overlapping submissions', async () => {
    await deliver(2);
    await deliver(1);
    const dto = await request(3, true);
    const attempts = await Promise.allSettled([commit(dto), commit({ ...dto, requestId: randomUUID() })]);
    expect(attempts.map(r => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((await list()).history[0].items).toHaveLength(2);
    expect(await stock()).toMatchObject({ currentStock: 3, stockValue: '100' });
  });

  it('replaces a mixed credit and refund once, then cancels the replacement with both receipts kept', async () => {
    await deliver(3);
    const payment = await pay(200);
    const first = await commit(await request(2, true, 93));
    const change = await revision(1, -93);
    const preview = await returns.previewRevision(b, invoiceId, first.id, actor, change);
    expect(preview).toMatchObject({ refundDelta: -93, creditAmount: 107, remainingAfter: 15, stockDelta: -1 });
    expect(await stock()).toMatchObject({ currentStock: 2, stockValue: '67' });
    await expect(revise(first.id, { ...change, confirmedRefundDelta: 93 })).rejects.toThrow('selisih');
    await expect(revise(first.id, { ...change, reason: ' ' })).rejects.toThrow('alasan');
    await expect(returns.revise(b, invoiceId, first.id, 'stranger', change)).rejects.toThrow('ditemukan');
    const [saved, replay] = await Promise.all([revise(first.id, change), revise(first.id, change)]);
    expect(replay).toEqual(saved);
    expect(saved.status).toBe('corrected');
    await expect(revise(first.id, { ...change, reason: 'Different' })).rejects.toThrow('digunakan');
    await expect(revise(first.id, { ...change, requestId: randomUUID() })).rejects.toThrow('berubah');
    const updated = await list();
    expect(updated).toMatchObject({ remaining: 15, items: [{ availableQty: 2, restockableQty: 2 }] });
    expect(await stock()).toMatchObject({ currentStock: 1, stockValue: '33' });
    expect(await db.creditNote.count({ where: { invoiceId, status: 'applied' } })).toBe(1);
    const second = updated.history.find(row => row.status === 'active')!;
    const old = await returns.publicProof(first.publicId!);
    expect(old).toMatchObject({ status: 'corrected', replacementNumber: second.returnNumber });
    expect(JSON.stringify(old)).not.toContain(second.publicId);
    expect(JSON.stringify(old)).not.toContain(change.reason);
    const cancel = await revision(0, 0);
    expect((await revise(second.id, cancel)).status).toBe('cancelled');
    expect((await returns.publicProof(second.publicId!)).status).toBe('cancelled');
    expect((await list()).remaining).toBe(122);
    expect(await stock()).toMatchObject({ currentStock: 0, stockValue: '0' });
    expect(await db.creditNote.count({ where: { invoiceId, status: 'applied' } })).toBe(0);
    expect((await revise(second.id, cancel)).status).toBe('cancelled');
    expect(await db.stockMovement.count({ where: { businessId: b, kind: 'return_correction' } })).toBe(2);
    await payments.cancel(b, invoiceId, payment.id, { userId: actor, email: 'owner@example.test' }, null);
    expect((await list()).remaining).toBe(322);
  });

  it('preserves rounding when an earlier return is cancelled and the remainder is returned again', async () => {
    await deliver(3);
    await pay(322);
    const first = await commit(await request(1, true, 107));
    await commit(await request(1, true, 108));
    await revise(first.id, await revision(0, -107));
    const final = await commit(await request(2, true, 214));
    expect(final.refundAmount).toBe(214);
    const active = await db.salesReturnItem.findMany({ where: { invoiceItemId: itemId, salesReturn: { reversedAt: null } } });
    expect(active.reduce((n, row) => n + BigInt(row.costAmount!), 0n)).toBe(100n);
    expect(await stock()).toMatchObject({ currentStock: 3, stockValue: '100' });
  });

  it('requires the extra refund and rolls back a reversal if returned stock has already been sold', async () => {
    await deliver(3);
    await pay(322);
    const first = await commit(await request(1, true, 107));
    const more = await revision(2, 108);
    await expect(revise(first.id, { ...more, refundMethod: undefined })).rejects.toThrow('selisih');
    await revise(first.id, more);
    const second = (await list()).history.find(row => row.status === 'active')!;
    expect(second.refundAmount).toBe(215);
    await db.product.update({ where: { id: productId }, data: { currentStock: 1, stockValue: '33' } });
    await expect(revise(second.id, await revision(0, -215))).rejects.toThrow('Stok');
    expect((await returns.publicProof(second.publicId!)).status).toBe('active');
    expect((await list()).items[0].availableQty).toBe(1);
    expect(await stock()).toMatchObject({ currentStock: 1, stockValue: '33' });
    await revise(second.id, await revision(1, -108));
    expect((await stock()).currentStock).toBe(0);
  });
});
