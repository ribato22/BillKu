import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PrismaService } from '../prisma/prisma.service';
import { MidtransAdapter, PaymentAdapterFactory } from './adapters';
import { PaymentGatewayService } from './payment-gateway.service';
import { MidtransRecovery } from './midtrans-recovery';
import { PaymentsService } from '../payments/payments.service';
import { AuditService } from '../audit/audit.service';
import { SalesReturnsService } from '../invoices/sales-returns.service';
import { CreditNotesService } from '../credit-notes/credit-notes.service';
import { InvoicesService } from '../invoices/invoices.service';
import { InvoiceNumberingService } from '../invoice-numbering/invoice-numbering.service';
import { publicInvoiceUrl } from '../invoices/public-invoice-url';
import { readInvoiceMargin } from '../invoices/invoice-margin';

describe('Midtrans invoice checkout', () => {
  let db: PrismaService;
  let service: PaymentGatewayService;
  let directory: string;
  const adapter = new MidtransAdapter();
  const provider = 'MIDTRANS';
  const notification = {
    order_id: 'order-local',
    gross_amount: '125000.00',
    currency: 'IDR',
    transaction_time: '2026-05-01 10:30:00',
    status_code: '200',
    transaction_status: 'settlement',
    signature_key: createHash('sha512').update('order-local200125000.00unit-test').digest('hex'),
  };

  beforeAll(async () => {
    directory = mkdtempSync(resolve('node_modules', 'billku-gateway-'));
    const datasourceUrl = 'file:' + join(directory, 'test.db').replace(/\\/g, '/');
    const env = { ...process.env, DATABASE_URL: datasourceUrl };
    const cli = resolve('node_modules/prisma/build/index.js');
    execFileSync(process.execPath, [cli, 'migrate', 'deploy'], { env, stdio: 'pipe' });
    db = new PrismaService({ datasourceUrl });
    await db.currency.create({
      data: { code: 'IDR', name: 'Rupiah', symbol: 'Rp', minorUnit: 0, symbolPosition: 'prefix' },
    });
    execFileSync(
      process.execPath,
      [cli, 'db', 'execute', '--url', datasourceUrl, '--file', 'tests/legacy-billing.sql'],
      { env, stdio: 'pipe' },
    );
    await db.paymentGatewayConfig.create({
      data: { id: 'config', businessId: 'legacy-business', provider, serverKey: 'unit-test' },
    });
    service = new PaymentGatewayService(db, new PaymentAdapterFactory(adapter));
  }, 30000);

  beforeEach(async () => {
    jest.spyOn(global, 'fetch').mockRejectedValue(new Error('Unexpected provider request in a local test'));
    await db.paymentLink.deleteMany();
    await db.salesReturn.deleteMany();
    await db.creditNote.deleteMany();
    await db.payment.deleteMany({ where: { id: { not: 'legacy-payment' } } });
    await db.customer.update({ where: { id: 'legacy-customer' }, data: { deletedAt: null } });
    await db.invoice.update({ where: { id: 'legacy-invoice' }, data: { status: 'partial', accessRevokedAt: null } });
  });

  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    if (db) await db.$disconnect();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  function existingLink(amount = 125000n) {
    return db.paymentLink.create({
      data: {
        invoiceId: 'legacy-invoice',
        configId: 'config',
        externalId: 'order-local',
        amount,
        expiresAt: new Date(Date.now() + 60000),
        paymentUrl: 'https://app.sandbox.midtrans.com/snap/v4/redirection/local-token',
      },
    });
  }

  it('shares issued invoices and only the checkout which matches the current balance', async () => {
    const invoices = new InvoicesService(db, new InvoiceNumberingService(db));
    const link = await existingLink();
    const invoice = await db.invoice.findUniqueOrThrow({ where: { id: 'legacy-invoice' } });
    const publicView = () => invoices.findByPublicId(invoice.publicId);
    expect(await publicView()).toMatchObject({
      invoiceNumber: invoice.invoiceNumber, status: 'partial', total: 200000, totalPaid: 75000,
      totalCredited: 0, remaining: 125000, paymentLinkId: link.id,
    });
    const visible = await publicView();
    expect(visible.customer).toEqual({ name: 'Legacy Customer' });
    expect(visible).not.toHaveProperty('businessId');
    expect(visible).not.toHaveProperty('payments');
    expect(visible.items[0]).not.toHaveProperty('productId');
    await new PaymentsService(db).create('legacy-business', invoice.id, { date: '2026-12-02', method: 'cash', amount: 25000 });
    expect(await publicView()).toMatchObject({ paymentLinkId: null, totalPaid: 100000, remaining: 100000 });
    expect(await service.getPaymentLinkById(link.id)).toMatchObject({
      status: 'CANCELLED', paymentUrl: null, invoice: { totalPaid: '100000', remaining: '100000', totalCredited: '0' },
    });
    await db.invoice.update({ where: { id: invoice.id }, data: { status: 'draft' } });
    await expect(publicView()).rejects.toMatchObject({ status: 404 });
  });

  it('keeps the issued discount and tax separate from the amount on a partial checkout', async () => {
    const invoices = new InvoicesService(db, new InvoiceNumberingService(db));
    const invoice = await invoices.create('legacy-business', {
      customerId: 'legacy-customer', issueDate: '2026-12-01', dueDate: '2026-12-20',
      discountType: 'percent', discountValue: 10, taxEnabled: true, taxRateBps: 1100,
      items: [{ description: 'Cetak', qty: 2, unitPrice: 50000 }],
    });
    await new PaymentsService(db).create('legacy-business', invoice.id, { date: '2026-12-02', method: 'cash', amount: 30000 });
    const link = await db.paymentLink.create({ data: {
      invoiceId: invoice.id, configId: 'config', amount: 69900, expiresAt: new Date(Date.now() + 60000),
      paymentUrl: 'https://app.sandbox.midtrans.com/snap/v4/redirection/local-token',
    } });
    expect(await service.getPaymentLinkById(link.id)).toMatchObject({
      status: 'ACTIVE', amount: '69900', invoice: {
        subtotal: '100000', discountAmount: '10000', subtotalAfterDiscount: '90000', taxAmount: '9900',
        total: '99900', totalPaid: '30000', remaining: '69900',
      },
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('preserves large historical minor units on shared documents and disables an unsafe legacy provider link', async () => {
    const invoices = new InvoicesService(db, new InvoiceNumberingService(db));
    const payments = new PaymentsService(db);
    const price = 9007199254741001n;
    const invoice = await db.invoice.create({ data: { invoiceNumber: 'LARGE-OLD', publicId: 'old-large-public', status: 'sent',
      businessId: 'legacy-business', customerId: 'legacy-customer', issueDate: new Date(), dueDate: new Date(),
      currencyCode: 'IDR', currencyMinorUnit: 0, subtotal: price * 2n, total: price * 2n,
      items: { create: { description: 'Large line', qty: 2, unitPrice: price, total: price * 2n } } } });
    const prepaid = await db.payment.create({ data: { invoiceId: invoice.id, currencyCode: 'IDR', date: new Date(),
      amount: price, method: 'transfer' } });
    const old = await db.paymentLink.create({ data: { invoiceId: invoice.id, configId: 'config', amount: price,
      expiresAt: new Date(Date.now() + 60000), paymentUrl: 'https://example.test/old-checkout' } });
    expect(await invoices.findByPublicId(invoice.publicId)).toMatchObject({ subtotal: (price * 2n).toString(), totalPaid: price.toString(),
      remaining: price.toString(), paymentLinkId: null, receipts: [{ amount: price.toString() }],
      items: [{ qty: 2, unitPrice: price.toString(), total: (price * 2n).toString() }] });
    expect(await payments.findPublicReceipt(prepaid.receiptPublicId)).toMatchObject({ amount: price.toString(), currentRemaining: price.toString() });
    expect(await payments.findByInvoice('legacy-business', invoice.id)).toMatchObject([{ amountExact: price.toString() }]);
    for (const [businessId, currencyCode] of [['legacy-business', 'USD'], ['other', 'IDR']]) {
      await db.salesReturn.create({ data: {
        businessId, currencyCode, invoiceId: invoice.id, actorId: 'legacy-user', requestId: randomUUID(),
        payloadHash: 'legacy', returnNumber: 'mismatch', publicId: randomUUID(), reason: 'Legacy mismatch',
        total: 100, refundAmount: 100, creditAmount: 0, remainingAfter: price,
      } });
    }
    expect(await service.getPaymentLinkById(old.id)).toMatchObject({
      status: 'CANCELLED', paymentUrl: null, amount: price.toString(),
      invoice: { discountAmount: '0', subtotalAfterDiscount: (price * 2n).toString(), taxAmount: '0',
        refundAmount: '0', netPaid: price.toString() },
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('does not start a new checkout for an archived customer', async () => {
    await db.customer.update({ where: { id: 'legacy-customer' }, data: { deletedAt: new Date() } });
    await expect(service.createPaymentLink('legacy-business', 'legacy-invoice', { provider })).rejects.toMatchObject({ status: 404 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('sets the provider finish callback to the new bill link on the configured frontend origin', async () => {
    jest.replaceProperty(process, 'env', { ...process.env, FRONTEND_URL: 'https://billing.example.test' });
    jest.mocked(fetch).mockResolvedValue(Response.json({
      token: 'simulated', redirect_url: 'https://app.sandbox.midtrans.com/snap/v4/redirection/simulated',
    }));
    const link = await service.createPaymentLink('legacy-business', 'legacy-invoice', { provider });
    const payload = JSON.parse(String(jest.mocked(fetch).mock.calls[0][1]?.body));
    expect(payload.callbacks.finish).toBe('https://billing.example.test/pay/' + link.id + '?return=1');
    expect((await service.getPaymentLinkById(link.id)).status).toBe('ACTIVE');
    expect(publicInvoiceUrl('legacy-public')).toBe('https://billing.example.test/i/legacy-public');
    expect(publicInvoiceUrl('legacy-public', 'http://billing.example.test')).toBeUndefined();
    expect(publicInvoiceUrl('legacy-public', 'https://billing.example.test/extra')).toBeUndefined();
  });

  it('keeps merchant keys write-only and preserves the stored key on blank edits', async () => {
    const business = await db.business.create({
      data: {
        name: 'Gateway settings test',
        user: { create: { email: 'gateway-settings@example.test', passwordHash: 'unused' } },
      },
    });
    await expect(service.createConfig(business.id, { provider, serverKey: '  ' })).rejects.toMatchObject({ status: 400 });
    const config = await service.createConfig(business.id, { provider, serverKey: 'initial-test-key' });
    expect(config).not.toHaveProperty('serverKey');
    expect(await service.getConfigs(business.id)).toEqual([config]);
    const changed = await service.updateConfig(business.id, config.id, { serverKey: '', isActive: false });
    expect(changed).toMatchObject({ isActive: false });
    expect(changed).not.toHaveProperty('serverKey');
    expect(await db.paymentGatewayConfig.findUniqueOrThrow({ where: { id: config.id } }))
      .toMatchObject({ serverKey: 'initial-test-key' });
    await service.updateConfig(business.id, config.id, { serverKey: 'rotated-test-key' });
    expect(await db.paymentGatewayConfig.findUniqueOrThrow({ where: { id: config.id } }))
      .toMatchObject({ serverKey: 'rotated-test-key' });
    expect(await service.deleteConfig(business.id, config.id)).not.toHaveProperty('serverKey');
  });

  it('uses a configured notification signing secret independently of the API Server Key', () => {
    const config = { serverKey: 'unit-test', signatureSecretKey: 'unit-test-signing-secret' };
    const signed = {
      ...notification,
      signature_key: createHash('sha512').update(
        notification.order_id + notification.status_code + notification.gross_amount + config.signatureSecretKey,
      ).digest('hex'),
    };
    expect(adapter.validateWebhook(signed, undefined, config)).toBe(true);
    expect(adapter.validateWebhook(notification, undefined, config)).toBe(false);
    expect(adapter.validateWebhook(notification, undefined, { serverKey: 'unit-test' })).toBe(true);
  });

  it('keeps a distinct signing secret write-only during configuration creation, edits and deletion', async () => {
    const business = await db.business.create({
      data: { name: 'Signing secret test', user: { create: { email: 'gateway-signing@example.test', passwordHash: 'unused' } } },
    });
    const fields = { provider, serverKey: 'unit-test-api-key', signatureSecretKey: 'unit-test-signing-key' } as const;
    const config = await service.createConfig(business.id, fields);
    expect(config).not.toHaveProperty('signatureSecretKey');
    expect((await service.getConfigs(business.id))[0]).not.toHaveProperty('signatureSecretKey');
    const blank = { isActive: false, signatureSecretKey: '' };
    expect(await service.updateConfig(business.id, config.id, blank)).not.toHaveProperty('signatureSecretKey');
    expect(await db.paymentGatewayConfig.findUniqueOrThrow({ where: { id: config.id } }))
      .toMatchObject({ serverKey: fields.serverKey, signatureSecretKey: fields.signatureSecretKey });
    const rotation = { isActive: true, signatureSecretKey: 'unit-test-new-signing-key' };
    await service.updateConfig(business.id, config.id, rotation);
    expect(await db.paymentGatewayConfig.findUniqueOrThrow({ where: { id: config.id } }))
      .toMatchObject({ serverKey: fields.serverKey, signatureSecretKey: rotation.signatureSecretKey });
    expect(await service.deleteConfig(business.id, config.id)).not.toHaveProperty('signatureSecretKey');
  });

  it.each<[boolean, string, string | null]>([
    [true, 'https://pilot.example.test/', 'https://pilot.example.test/api/v1/webhooks/midtrans'],
    [true, '', null],
    [false, 'https://pilot.example.test', null],
  ])('uses the server callback for sandbox=%s with origin "%s"', async (isSandbox, origin, expected) => {
    jest.replaceProperty(process, 'env', { ...process.env, MIDTRANS_SANDBOX_NOTIFICATION_ORIGIN: origin });
    jest.mocked(fetch).mockResolvedValue(Response.json({ token: 'fixture', redirect_url: 'https://example.test/snap' }));
    await adapter.createPaymentLink({
      invoiceId: 'invoice', externalId: 'order', amount: 10000, customerName: 'Fixture',
      description: 'Test', redirectUrl: 'https://customer.example.test/after-payment',
    }, { serverKey: 'fixture', isSandbox });
    const options = jest.mocked(fetch).mock.calls[0][1];
    expect(new Headers(options?.headers).get('X-Override-Notification')).toBe(expected);
    expect(JSON.parse(String(options?.body)).callbacks.finish).toBe('https://customer.example.test/after-payment');
  });

  it.each(['http://pilot.example.test', 'https://pilot.example.test/private', 'https://a.example.test,b.example.test',
    'https://user:pass@pilot.example.test', 'https://pilot.example.test/?query=1', 'invalid'])
    ('rejects invalid sandbox notification origin %s before contacting Midtrans', async (origin) => {
      jest.replaceProperty(process, 'env', { ...process.env, MIDTRANS_SANDBOX_NOTIFICATION_ORIGIN: origin });
      await expect(service.createPaymentLink('legacy-business', 'legacy-invoice', {})).rejects.toMatchObject({ status: 503 });
      expect(fetch).not.toHaveBeenCalled();
    });

  it('charges the remaining IDR balance and reuses the current checkout', async () => {
    const create = jest.spyOn(adapter, 'createPaymentLink').mockImplementation(async (request) => ({
      success: true,
      externalId: request.externalId,
      paymentUrl: 'https://example.test/link',
      expiresAt: new Date(Date.now() + 60000),
    }));
    const link = await service.createPaymentLink('legacy-business', 'legacy-invoice', {});
    expect(link.amount).toBe(125000n);
    expect((await service.createPaymentLink('legacy-business', 'legacy-invoice', {})).id).toBe(link.id);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0].amount).toBe(125000);
  });

  it('revokes BillKu checkout access without dropping a verified settlement or issuing duplicate receipts', async () => {
    const { id } = await existingLink();
    const view = () => service.getPaymentLinkById(id);
    const expired = new Date(Date.now() - 5000);
    await db.paymentLink.update({ where: { id }, data: { accessExpiresAt: expired } });
    await expect(view()).rejects.toMatchObject({ status: 404 });
    expect(await service.getPaymentLink('legacy-business', 'legacy-invoice')).toBeNull();
    await db.paymentLink.update({ where: { id }, data: { accessExpiresAt: null, accessRevokedAt: new Date() } });
    await expect(view()).rejects.toMatchObject({ status: 404 });
    jest.spyOn(global, 'fetch').mockImplementation(async () => Response.json({ ...notification, fraud_status: 'accept', payment_type: 'qris' }));
    await service.processWebhook(provider, notification);
    await service.processWebhook(provider, notification);
    await expect(view()).rejects.toMatchObject({ status: 404 });
    expect(await db.payment.count({ where: { gatewayLinkId: id } })).toBe(1);
    expect(await db.invoice.findUnique({ where: { id: 'legacy-invoice' } })).toMatchObject({ status: 'paid' });
  });

  it('shows only active refunds after corrections and cancellations without changing the checkout receipt or balance', async () => {
    const link = await existingLink();
    jest.mocked(fetch).mockResolvedValueOnce(Response.json({ ...notification, fraud_status: 'accept', payment_type: 'qris' }));
    await service.processWebhook(provider, notification);
    const receipt = await db.payment.findUniqueOrThrow({ where: { gatewayLinkId: link.id } });
    const returns = new SalesReturnsService(db, new AuditService(db));
    const business = 'legacy-business', actor = 'legacy-user';
    const request = async (qty: number) => ({
      expectedVersion: (await returns.list(business, link.invoiceId, actor)).version,
      requestId: randomUUID(), reason: 'Retur barang',
      items: qty ? [{ invoiceItemId: 'legacy-item', qty, restock: false }] : [],
    });
    const refund = async () => returns.create(business, link.invoiceId, actor, {
      ...await request(1), confirmedRefundAmount: 100000, refundMethod: 'cash',
    });
    const check = async (refundAmount: string, netPaid: string) => {
      expect(await service.getPaymentLinkById(link.id)).toMatchObject({
        status: 'PAID', amount: '125000', receiptPublicId: receipt.receiptPublicId,
        invoice: { totalPaid: '200000', remaining: '0', totalCredited: '0', refundAmount, netPaid },
      });
    };
    const first = await refund();
    await db.salesReturn.update({ where: { id: first.id }, data: { accessRevokedAt: new Date() } });
    await check('100000', '100000');
    const second = await refund();
    await check('200000', '0');
    await returns.revise(business, link.invoiceId, second.id, actor, {
      ...await request(0), confirmedRefundDelta: -100000,
    });
    await check('100000', '100000');
    await returns.revise(business, link.invoiceId, first.id, actor, {
      ...await request(2), confirmedRefundDelta: 100000, refundMethod: 'cash',
    });
    await check('200000', '0');
    expect(await new PaymentsService(db).findPublicReceipt(receipt.receiptPublicId)).toMatchObject({
      amount: 125000, remainingAfter: 0, currentRemaining: 0,
    });
  });

  it('posts one receipt for concurrent deliveries and retains the settled link on later delivery', async () => {
    const link = await existingLink();
    expect(await service.getPaymentLinkById(link.id)).toMatchObject({ status: 'ACTIVE', receiptPublicId: null, invoice: { publicId: null } });
    const lookup = jest.spyOn(global, 'fetch').mockImplementation(async () =>
      Response.json({
        ...notification,
        fraud_status: 'accept',
        payment_type: 'qris',
      }),
    );
    await Promise.all([
      service.processWebhook(provider, notification),
      service.processWebhook(provider, notification),
    ]);
    expect(lookup).toHaveBeenCalled();
    expect(await db.payment.count({ where: { invoiceId: 'legacy-invoice' } })).toBe(2);
    const receipt = await db.payment.findUniqueOrThrow({ where: {gatewayLinkId: link.id} });
    const servicePayments = new PaymentsService(db);
    expect(await servicePayments.findPublicReceipt(receipt.receiptPublicId)).toMatchObject({
      amount: 125000, method: 'qris', invoiceTotal: 200000, remainingAfter: 0, currentRemaining: 0,
    });
    expect(await service.getPaymentLinkById(link.id)).toMatchObject({
      status: 'PAID', receiptPublicId: receipt.receiptPublicId, invoice: { publicId: 'legacy-public' },
    });
    await db.payment.update({ where: { id: receipt.id }, data: { accessExpiresAt: new Date(0) } });
    await db.invoice.update({ where: { id: 'legacy-invoice' }, data: { accessRevokedAt: new Date() } });
    expect(await service.getPaymentLinkById(link.id)).toMatchObject({
      status: 'PAID', receiptPublicId: null, invoice: { publicId: null, accessible: false, remaining: '0' },
    });
    const historical = await db.payment.findUniqueOrThrow({ where: { id: 'legacy-payment' } });
    expect(await servicePayments.findPublicReceipt(historical.receiptPublicId)).toMatchObject({
      amount: 75000, remainingAfter: null, currentRemaining: 0,
    });
    await expect(new PaymentsService(db).cancel('legacy-business', 'legacy-invoice', receipt.id,
      {userId:'legacy-owner',email:'owner@example.test'}, {reason:'Payment correction'})).rejects.toMatchObject({status: 400});
    expect(await db.invoice.findUniqueOrThrow({ where: { id: 'legacy-invoice' } })).toMatchObject({
      status: 'paid',
    });
    expect(await db.paymentLink.findUniqueOrThrow({ where: { id: link.id } })).toMatchObject({
      status: 'PAID',
    });
    lookup.mockImplementation(async () =>
      Response.json({ ...notification, transaction_status: 'pending', status_code: '201' }),
    );
    await service.processWebhook(provider, notification);
    expect((await db.paymentLink.findUniqueOrThrow({ where: { id: link.id } })).status).toBe('PAID');
  });

  it('captures draft costs once when a confirmed provider payment issues the invoice', async () => {
    const invoices = new InvoicesService(db, new InvoiceNumberingService(db));
    const product = await db.product.create({ data: {
      businessId: 'legacy-business', name: 'Gateway fixture', price: 125000, unitCost: 75000, unitCostCurrencyCode: 'IDR',
    } });
    const draft = await invoices.create('legacy-business', {
      customerId: 'legacy-customer', issueDate: '2026-12-04', dueDate: '2026-12-04',
      items: [{ productId: product.id, description: 'Fixture', qty: 1, unitPrice: 125000 }],
    });
    await db.paymentLink.create({ data: {
      invoiceId: draft.id, configId: 'config', externalId: 'order-local', amount: 125000,
      expiresAt: new Date(Date.now() + 60000), paymentUrl: 'https://example.test/checkout',
    } });
    jest.mocked(fetch).mockImplementation(async () => Response.json({ ...notification, fraud_status: 'accept', payment_type: 'qris' }));
    await service.processWebhook(provider, notification);
    await db.product.update({ where: { id: product.id }, data: { unitCost: null } });
    await service.processWebhook(provider, notification);
    expect(await readInvoiceMargin(db, draft.id, 'legacy-business', 'legacy-user')).toMatchObject({
      status: 'complete', totalCost: 75000, grossProfit: 50000, marginPercent: 40,
    });
  });

  it('retires an old checkout after a credit and charges the smaller balance without creating cash', async () => {
    const old = await existingLink();
    const notes = new CreditNotesService(db);
    const note = await notes.create('legacy-business', {
      customerId: 'legacy-customer', invoiceId: 'legacy-invoice', issueDate: '2026-12-02',
      items: [{description: 'Koreksi', qty: 1, unitPrice: 25000}],
    });
    await notes.applyToInvoice('legacy-business', note.id, 'legacy-invoice');
    expect(await service.getPaymentLinkById(old.id)).toMatchObject({paymentUrl: null});
    jest.mocked(fetch).mockImplementation(async (url, options) => {
      if (String(url).endsWith('/cancel')) return Response.json({canceled_at: new Date().toISOString()});
      expect(JSON.parse(String(options?.body)).transaction_details.gross_amount).toBe(100000);
      return Response.json({token: 'new-credit', redirect_url: 'https://app.sandbox.midtrans.com/snap/v4/redirection/new-credit'});
    });
    expect(await service.createPaymentLink('legacy-business', 'legacy-invoice', {})).toMatchObject({amount: 100000n});
    expect(await db.payment.count({where: {invoiceId: 'legacy-invoice'}})).toBe(1);
  });

  it('withdraws an outdated checkout at Midtrans before issuing a link for the new balance', async () => {
    const old = await existingLink(200000n);
    const calls: string[] = [];
    jest.mocked(fetch).mockImplementation(async (url, options) => {
      calls.push(String(url));
      if (String(url).endsWith('/cancel')) return Response.json({ canceled_at: new Date().toISOString() });
      expect(JSON.parse(String(options?.body)).transaction_details.gross_amount).toBe(125000);
      return Response.json({
        token: 'fresh',
        redirect_url: 'https://app.sandbox.midtrans.com/snap/v4/redirection/fresh',
      });
    });
    expect(await service.getPaymentLink('legacy-business', 'legacy-invoice')).toBeNull();
    expect(await service.getPaymentLinkById(old.id)).toMatchObject({ paymentUrl: null });
    const replacement = await service.createPaymentLink('legacy-business', 'legacy-invoice', {});
    expect(calls).toEqual([
      'https://app.sandbox.midtrans.com/snap/v1/transactions/local-token/cancel',
      'https://app.sandbox.midtrans.com/snap/v1/transactions',
    ]);
    expect(replacement.amount).toBe(125000n);
    expect((await db.paymentLink.findUniqueOrThrow({ where: { id: old.id } })).status).toBe('CANCELLED');
  });

  it('waits for an in-progress checkout before issuing another one', async () => {
    await existingLink(200000n);
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(
        Response.json({ error_messages: ['Transaction is on progress'] }, { status: 400 }),
      )
      .mockResolvedValueOnce(
        Response.json({ ...notification, gross_amount: '200000.00', transaction_status: 'pending' }),
      );
    await expect(service.createPaymentLink('legacy-business', 'legacy-invoice', {})).rejects.toMatchObject({
      status: 409,
    });
    expect(await db.paymentLink.count()).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('issues a fresh checkout when Midtrans confirms the former active order expired', async () => {
    const old = await existingLink(200000n);
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(
        Response.json({ error_messages: ['Transaction is on progress'] }, { status: 400 }),
      )
      .mockResolvedValueOnce(
        Response.json({ ...notification, gross_amount: '200000.00', transaction_status: 'expire' }),
      )
      .mockResolvedValueOnce(
        Response.json({
          token: 'fresh',
          redirect_url: 'https://app.sandbox.midtrans.com/snap/v4/redirection/fresh',
        }),
      );
    const replacement = await service.createPaymentLink('legacy-business', 'legacy-invoice', {});
    expect(replacement.amount).toBe(125000n);
    expect((await db.paymentLink.findUniqueOrThrow({ where: { id: old.id } })).status).toBe('EXPIRED');
  });

  it('replaces an expired, never-opened checkout when the provider has neither a session nor a transaction', async () => {
    const old = await existingLink();
    await db.paymentLink.update({ where: { id: old.id }, data: { expiresAt: new Date(Date.now() - 60000) } });
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(Response.json({ error_messages: ['token not found'] }, { status: 404 }))
      .mockResolvedValueOnce(
        Response.json({ status_code: '404', status_message: "Transaction doesn't exist" }, { status: 404 }),
      )
      .mockResolvedValueOnce(
        Response.json({
          token: 'fresh',
          redirect_url: 'https://app.sandbox.midtrans.com/snap/v4/redirection/fresh',
        }),
      );
    expect((await service.createPaymentLink('legacy-business', 'legacy-invoice', {})).id).not.toBe(old.id);
    expect((await db.paymentLink.findUniqueOrThrow({ where: { id: old.id } })).status).toBe('EXPIRED');
  });

  it('retires a missing expired checkout whose last payment attempt was declined', async () => {
    const old = await existingLink();
    await db.paymentLink.update({ where: { id: old.id }, data: { expiresAt: new Date(Date.now() - 60000) } });
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(Response.json({ error_messages: ['token not found'] }, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ ...notification, transaction_status: 'deny' }))
      .mockResolvedValueOnce(
        Response.json({
          token: 'fresh',
          redirect_url: 'https://app.sandbox.midtrans.com/snap/v4/redirection/fresh',
        }),
      );
    expect((await service.createPaymentLink('legacy-business', 'legacy-invoice', {})).id).not.toBe(old.id);
    expect((await db.paymentLink.findUniqueOrThrow({ where: { id: old.id } })).status).toBe('EXPIRED');
  });

  it('withdraws an unpublished checkout when the balance changes during its creation', async () => {
    jest.spyOn(adapter, 'createPaymentLink').mockImplementation(async (request) => {
      await db.payment.create({
        data: {
          invoiceId: 'legacy-invoice',
          amount: 25000n,
          currencyCode: 'IDR',
          date: new Date(),
          method: 'cash',
        },
      });
      return {
        success: true,
        externalId: request.externalId,
        expiresAt: new Date(Date.now() + 60000),
        paymentUrl: 'https://app.sandbox.midtrans.com/snap/v4/redirection/unpublished',
      };
    });
    jest.mocked(fetch).mockResolvedValue(Response.json({ canceled_at: new Date().toISOString() }));
    await expect(service.createPaymentLink('legacy-business', 'legacy-invoice', {})).rejects.toMatchObject({
      status: 409,
    });
    expect(await db.paymentLink.count()).toBe(0);
    expect(jest.mocked(fetch).mock.calls[0][0]).toBe(
      'https://app.sandbox.midtrans.com/snap/v1/transactions/unpublished/cancel',
    );
  });

  it.each([
    ['bank_transfer', 'transfer'],
    ['bca_va', 'transfer'],
    ['gopay', 'ewallet'],
    ['credit_card', 'other'],
  ])('allows retries after denials and records the successful %s as %s', async (paymentType, method) => {
    await existingLink();
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(Response.json({ ...notification, transaction_status: 'deny' }))
      .mockResolvedValueOnce(Response.json({ ...notification, payment_type: paymentType }));
    expect(await service.processWebhook(provider, notification)).toMatchObject({ status: 'ACTIVE' });
    expect(await service.processWebhook(provider, notification)).toMatchObject({ status: 'PAID' });
    expect(await db.payment.findFirst({ where: { id: { not: 'legacy-payment' } } })).toMatchObject({
      method,
    });
  });

  it('recovers on wake despite expiry and a manual overlap, then absorbs concurrent and late callbacks', async () => {
    const link = await existingLink();
    await db.paymentLink.update({ where: { id: link.id }, data: { expiresAt: new Date(Date.now() - 3600000) } });
    await new PaymentsService(db).create('legacy-business', link.invoiceId, {
      method: 'transfer', amount: 40000, date: '2026-05-01',
    });
    jest.mocked(fetch).mockImplementation(async () => Response.json(notification));
    const job = new MidtransRecovery(db, service);
    const wake = jest.spyOn(job, 'run');
    job.onApplicationBootstrap();
    expect(wake).toHaveBeenCalledTimes(1);
    await Promise.all([wake.mock.results[0].value, job.run(), new MidtransRecovery(db, service).run()]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(jest.mocked(fetch).mock.calls[0][0])).toContain('sandbox.midtrans.com/v2/order-local/status');
    await Promise.all([service.processWebhook(provider, notification), service.processWebhook(provider, notification)]);
    expect(await db.payment.count({ where: { gatewayLinkId: link.id } })).toBe(1);
    const stored = await service.getPaymentLinkById(link.id);
    expect(stored).toMatchObject({ status: 'PAID', paymentUrl: null, receiptPublicId: expect.any(String) });
    expect(await new PaymentsService(db).findPublicReceipt(stored.receiptPublicId)).toMatchObject({
      amount: 125000, excessAmount: 40000, remainingAfter: 0, currentRemaining: 0,
    });
    await job.run();
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('keeps a bounded wake pass, skips old links and allows a later manual recovery after a provider outage', async () => {
    const link = await existingLink();
    const job = new MidtransRecovery(db, service);
    await db.paymentLink.update({ where: { id: link.id }, data: { expiresAt: new Date(Date.now() - 8 * 86400000) } });
    await job.run();
    expect(fetch).not.toHaveBeenCalled();
    await db.paymentLink.update({ where: { id: link.id }, data: { expiresAt: new Date() } });
    jest.mocked(fetch).mockResolvedValueOnce(Response.json({ status_code: '404' }, { status: 404 }));
    await job.run();
    await job.run();
    expect(fetch).toHaveBeenCalledTimes(1);
    const check = () => service.checkSettlement(link.id, { type: 'customer' });
    expect(await check()).toMatchObject({ status: 'WAIT' });
    expect(await db.payment.count({ where: { gatewayLinkId: link.id } })).toBe(0);
    await db.paymentLink.update({ where: { id: link.id }, data: { lastCheckedAt: new Date(Date.now() - 16000) } });
    jest.mocked(fetch).mockResolvedValueOnce(Response.json(notification));
    expect(await check()).toMatchObject({ status: 'PAID' });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('skips revoked customer URLs, ambiguous references and changed sandbox mode before contacting Midtrans', async () => {
    const link = await existingLink();
    const check = () => service.checkSettlement(link.id, { type: 'customer' });
    await db.paymentLink.update({ where: { id: link.id }, data: { accessExpiresAt: new Date(0) } });
    await expect(check()).rejects.toMatchObject({ status: 404 });
    await db.paymentLink.update({ where: { id: link.id }, data: { accessExpiresAt: null, checkoutSandbox: false } });
    await expect(check()).rejects.toMatchObject({ status: 409 });
    expect(await service.getPaymentLinkById(link.id)).toMatchObject({ status: 'CANCELLED', isSandbox: false, paymentUrl: null });
    expect(await service.getPaymentLink('legacy-business', link.invoiceId)).toBeNull();
    await expect(service.createPaymentLink('legacy-business', link.invoiceId, {})).rejects.toMatchObject({ status: 409 });
    await expect(service.cancelPaymentLink('legacy-business', link.id)).rejects.toMatchObject({ status: 409 });
    await new MidtransRecovery(db, service).run();
    expect((await db.paymentLink.findUniqueOrThrow({ where: { id: link.id } })).lastCheckedAt).toBeInstanceOf(Date);
    await db.paymentLink.update({ where: { id: link.id }, data: { checkoutSandbox: true } });
    await existingLink();
    await expect(check()).rejects.toMatchObject({ status: 409 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('records actual settled funds once when a manual payment overlapped checkout', async () => {
    await existingLink();
    await db.payment.create({
      data: {
        invoiceId: 'legacy-invoice',
        amount: 125000n,
        currencyCode: 'IDR',
        date: new Date(),
        method: 'transfer',
      },
    });
    await db.invoice.update({ where: { id: 'legacy-invoice' }, data: { status: 'paid' } });
    jest.mocked(fetch).mockImplementation(async () => Response.json(notification));
    await service.processWebhook(provider, notification);
    await service.processWebhook(provider, notification);
    const amounts = await db.payment.aggregate({
      where: { invoiceId: 'legacy-invoice' },
      _sum: { amount: true },
    });
    expect(amounts._sum.amount).toBe(325000n);
  });

  it('requires a verified signature before consulting the provider', async () => {
    await existingLink();
    await expect(
      service.processWebhook(provider, { ...notification, signature_key: undefined }),
    ).rejects.toMatchObject({ status: 401 });
    expect(fetch).not.toHaveBeenCalled();
    expect(await db.payment.count()).toBe(1);
  });

  it('keeps checkout open during fraud review and validates the confirmed order amount', async () => {
    const link = await existingLink();
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(
        Response.json({ ...notification, transaction_status: 'capture', fraud_status: 'challenge' }),
      )
      .mockResolvedValueOnce(Response.json({ ...notification, gross_amount: '125000.99' }));
    expect(await service.processWebhook(provider, notification)).toMatchObject({ status: 'ACTIVE' });
    await expect(service.processWebhook(provider, notification)).rejects.toMatchObject({ status: 400 });
    expect(await db.payment.count()).toBe(1);
    expect((await db.paymentLink.findUniqueOrThrow({ where: { id: link.id } })).status).toBe('ACTIVE');
  });
});
