import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { PaymentsService } from '../payments/payments.service';
import { InvoicesService } from '../invoices/invoices.service';
import { InvoiceNumberingService } from '../invoice-numbering/invoice-numbering.service';
import { DeliveryNotesService } from './delivery-notes.service';

describe('confirmed delivery stock', () => {
  let dir: string, db: PrismaService, deliveries: DeliveryNotesService;
  let businessId: string, userId: string, invoiceId: string, itemId: string, serviceId: string, productId: string;
  beforeAll(async () => {
    dir = mkdtempSync(resolve('node_modules', 'billku-delivery-'));
    const datasourceUrl = 'file:' + join(dir, 'test.db').replace(/\\/g, '/');
    execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: datasourceUrl }, stdio: 'pipe',
    });
    db = new PrismaService({ datasourceUrl });
    deliveries = new DeliveryNotesService(db, new AuditService(db));
    await db.currency.create({ data: { code: 'IDR', name: 'Rupiah', symbol: 'Rp', minorUnit: 0, symbolPosition: 'prefix' } });
  }, 30000);
  beforeEach(async () => {
    const biz = await db.business.create({data: { name: 'Shipping', user: { create: { email: crypto.randomUUID() + '@example.test', passwordHash: 'test' } } }});
    businessId = biz.id; userId = biz.userId;
    const customer = await db.customer.create({ data: { businessId, name: 'Receiver' } });
    const product = await db.product.create({ data: { businessId, name: 'Kain', currentStock: 5, trackStock: true, price: 50000 } });
    productId = product.id;
    const inv = await db.invoice.create({ data: { businessId, customerId: customer.id, invoiceNumber: 'INV-1', publicId: crypto.randomUUID(),
      issueDate: new Date(), dueDate: new Date(), status: 'sent', currencyCode: 'IDR', currencyMinorUnit: 0, total: 150000,
      items: { create: [{ productId, description: 'Kain', qty: 3, unitPrice: 50000, total: 150000 },
        { description: 'Jasa', qty: 0.5, unitPrice: 0, total: 0 }] },
    }, include: { items: true } });
    invoiceId = inv.id;
    itemId = inv.items.find(i => i.productId)!.id;
    serviceId = inv.items.find(i => !i.productId)!.id;
  });
  afterAll(async () => { if (db) await db.$disconnect(); if (dir) rmSync(dir, { recursive: true, force: true }); });
  function create(items: { invoiceItemId?: string; qty: number; description: string }[]) {
    return deliveries.create(businessId, { invoiceId, recipient: 'Receiver', deliveryDate: '2027-01-02', items });
  }
  const stock = async () => (await db.product.findUniqueOrThrow({ where: { id: productId } })).currentStock;
  const first = () => create([{ invoiceItemId: itemId, qty: 2, description: 'Kain' }]);
  const confirm = (id: string) => deliveries.confirm(businessId, id, userId, {});

  it('blocks new handovers and corrections in closed periods but allows a replay', async () => {
    const current = await first();
    const original = await confirm(current.id);
    const pending = await first();
    const before = await stock();
    await db.business.update({ where: { id: businessId }, data: { closedThrough: '2099-12' } });
    await expect(confirm(pending.id)).rejects.toThrow('ditutup');
    await expect(confirm(current.id)).resolves.toMatchObject({ confirmedAt: original.confirmedAt });
    await expect(deliveries.correctItem(businessId, current.id, original.items[0].id, userId, {
      requestId: crypto.randomUUID(), expectedQty: 2, actualQty: 1, reason: 'quantity correction',
    })).rejects.toThrow('ditutup');
    expect(await stock()).toBe(before);
    expect(await db.deliveryNote.findUnique({ where: { id: pending.id } })).toMatchObject({ confirmedAt: null });
  });

  it('deducts on handover once, keeps payments independent and prevents overlapping deliveries', async () => {
    const [a, b] = await Promise.all([first(), first()]);
    expect(a.noteNumber).not.toBe(b.noteNumber);
    const payments = new PaymentsService(db);
    await payments.create(businessId, invoiceId, { amount: 50000, date: '2027-01-02', method: 'cash' });
    expect(await stock()).toBe(5);
    const results = await Promise.allSettled([confirm(a.id), confirm(b.id)]);
    expect(results.map(r => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    const approved = await db.deliveryNote.findFirstOrThrow({ where: { invoiceId, confirmedAt: { not: null } } });
    await Promise.all([confirm(approved.id), confirm(approved.id)]);
    expect(await stock()).toBe(3);
    expect(await db.auditLog.count({ where: { resourceId: approved.id, action: 'confirm' } })).toBe(1);
    await expect(deliveries.remove(businessId, approved.id)).rejects.toThrow('dikonfirmasi');
    const invoices = new InvoicesService(db, new InvoiceNumberingService(db));
    await expect(invoices.update(businessId, invoiceId, { notes: 'Edited' })).rejects.toThrow('draft');
    await expect(invoices.remove(businessId, invoiceId)).rejects.toThrow('draft');
    await payments.create(businessId, invoiceId, { amount: 100000, date: '2027-01-03', method: 'cash' });
    expect(await stock()).toBe(3);
    const remainder = await deliveries.invoiceLines(businessId, invoiceId);
    expect(remainder.items.find(i => i.id === itemId)?.remaining).toBe('1');
    const last = await create([{ invoiceItemId: itemId, qty: 1, description: 'Kain' }, { invoiceItemId: serviceId, qty: 0.5, description: 'Jasa' }]);
    const done = await confirm(last.id);
    expect(done.items.map(i => i.stockDeducted).sort()).toEqual([0, 1]);
    expect(await stock()).toBe(2);
  });

  it('requires an explicit mapping for old text and rolls back a partial update on failure', async () => {
    const legacy = await create([{ qty: 1, description: 'Kain' }, { qty: 1, description: 'Packing' }]);
    await expect(confirm(legacy.id)).rejects.toThrow('Cocokkan');
    await expect(deliveries.confirm(businessId, legacy.id, userId, { matches: legacy.items.map(i => ({ deliveryItemId: i.id, invoiceItemId: 'unknown' })) }))
      .rejects.toThrow('faktur ini');
    expect(await stock()).toBe(5);
    const confirmed = await deliveries.confirm(businessId, legacy.id, userId, {
      matches: legacy.items.map(i => ({ deliveryItemId: i.id, invoiceItemId: i.description === 'Kain' ? itemId : null })),
    });
    expect(confirmed.items.find(i => i.description === 'Packing')?.stockDeducted).toBe(0);
    expect(await stock()).toBe(4);
    const note = await create([{ invoiceItemId: itemId, qty: 1, description: 'Valid' }, { invoiceItemId: itemId, qty: 0.5, description: 'Fraction' }]);
    await expect(confirm(note.id)).rejects.toThrow('satuan bulat');
    expect(await stock()).toBe(4);
    expect((await deliveries.findOne(businessId, note.id)).confirmedAt).toBeNull();
  });

  it('requires available stock and an issued invoice in the owner business', async () => {
    const note = await first();
    await expect(deliveries.confirm('different-business', note.id, userId, {})).rejects.toThrow('tidak ditemukan');
    await db.invoice.update({ where: { id: invoiceId }, data: { status: 'draft' } });
    await expect(confirm(note.id)).rejects.toThrow('Terbitkan');
    await db.invoice.update({ where: { id: invoiceId }, data: { status: 'sent' } });
    await db.product.update({ where: { id: productId }, data: { currentStock: 1 } });
    await expect(confirm(note.id)).rejects.toThrow('tidak mencukupi');
    expect(await stock()).toBe(1);
    expect((await deliveries.findOne(businessId, note.id)).confirmedAt).toBeNull();
    await deliveries.remove(businessId, note.id);
  });

  it('corrects an issued shipment once, reopens the remaining units and preserves the public receipt', async () => {
    const payments = new PaymentsService(db);
    await payments.create(businessId, invoiceId, { amount: 50000, date: '2027-01-02', method: 'cash' });
    const paymentBefore = await db.payment.findFirstOrThrow({ where: { invoiceId } });
    const invoiceBefore = await db.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
    const original = await confirm((await first()).id);
    const row = original.items[0];
    const input = { requestId: crypto.randomUUID(), expectedQty: 2, actualQty: 1, reason: 'Bon penerima mencatat satu unit' };
    const correct = (dto: typeof input) => deliveries.correctItem(businessId, original.id, row.id, userId, dto);
    const [corrected, repeat] = await Promise.all([correct(input), correct(input)]);
    expect(repeat.items[0].corrections).toEqual(corrected.items[0].corrections);
    const correction = corrected.items[0].corrections[0];
    expect(correction).toMatchObject({ actorId: userId, stockRestored: 1, reason: input.reason });
    expect(corrected.items[0].qty.toString()).toBe('2');
    expect(await stock()).toBe(4);
    expect(await db.auditLog.count({ where: { resourceId: original.id, action: 'correct' } })).toBe(1);
    await expect(correct({ ...input, actualQty: 0 })).rejects.toThrow('sudah digunakan');
    await expect(correct({ ...input, requestId: crypto.randomUUID() })).rejects.toThrow('sudah berubah');
    await expect(deliveries.correctItem('other-business', original.id, row.id, userId, input)).rejects.toThrow('tidak ditemukan');
    expect((await deliveries.invoiceLines(businessId, invoiceId)).items.find(i => i.id === itemId)).toMatchObject({ delivered: '1', remaining: '2' });
    const [{ status: a }, { status: b }] = await Promise.allSettled([0, 1].map(() => correct({
      ...input, requestId: crypto.randomUUID(), expectedQty: 1, actualQty: 0, reason: 'Seluruh kiriman ditunda',
    })));
    expect([a, b].sort()).toEqual(['fulfilled', 'rejected']);
    expect(await stock()).toBe(5);
    await confirm((await create([{ invoiceItemId: itemId, qty: 3, description: 'Susulan' }])).id);
    expect(await stock()).toBe(2);
    expect((await deliveries.invoiceLines(businessId, invoiceId)).items.find(i => i.id === itemId)?.remaining).toBe('0');
    expect(await db.payment.findFirstOrThrow({ where: { invoiceId } })).toEqual(paymentBefore);
    expect(await db.invoice.findUniqueOrThrow({ where: { id: invoiceId } })).toEqual(invoiceBefore);
  });

  it('corrects fractional non-stock and text rows while protecting the original stock movement', async () => {
    const note = await create([{ invoiceItemId: itemId, qty: 1, description: 'Kain' },
      { invoiceItemId: serviceId, qty: 0.5, description: 'Jasa' }, { qty: 1, description: 'Keterangan' }]);
    const textId = note.items.find(i => !i.invoiceItemId)!.id;
    const input = { requestId: crypto.randomUUID(), expectedQty: 1, actualQty: 0, reason: 'Salah catat' };
    await expect(deliveries.correctItem(businessId, note.id, textId, userId, input)).rejects.toThrow('belum dikonfirmasi');
    await deliveries.confirm(businessId, note.id, userId, { matches: [{ deliveryItemId: textId, invoiceItemId: null }] });
    await deliveries.correctItem(businessId, note.id, textId, userId, input);
    const service = note.items.find(i => i.invoiceItemId === serviceId)!;
    await deliveries.correctItem(businessId, note.id, service.id, userId, { ...input, requestId: crypto.randomUUID(), expectedQty: 0.5, actualQty: 0.25 });
    expect((await deliveries.invoiceLines(businessId, invoiceId)).items.find(i => i.id === serviceId)?.remaining).toBe('0.25');
    expect(await stock()).toBe(4);
    const goods = note.items.find(i => i.invoiceItemId === itemId)!;
    await expect(deliveries.correctItem(businessId, note.id, goods.id, userId, { ...input, actualQty: 0.5, requestId: crypto.randomUUID() })).rejects.toThrow('satuan bulat');
    await db.product.delete({ where: { id: productId } });
    await expect(deliveries.correctItem(businessId, note.id, goods.id, userId, { ...input, requestId: crypto.randomUUID() })).rejects.toThrow('produk asal');
    expect(await db.deliveryCorrection.count({ where: { deliveryItemId: goods.id } })).toBe(0);
  });
});
