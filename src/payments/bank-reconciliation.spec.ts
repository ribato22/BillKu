import { INestApplication, ServiceUnavailableException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { InvoiceStatus } from '@prisma/client';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { JwtStrategy } from '../auth/jwt.strategy';
import { getJwtSecret } from '../auth/session-token';
import { PrismaModule } from '../prisma/prisma.module';
import { PrismaService } from '../prisma/prisma.service';
import { PaymentsModule } from './payments.module';
import { PaymentsService } from './payments.service';
import { InvoicesModule } from '../invoices/invoices.module';
import { ExpensesModule } from '../expenses/expenses.module';
import { PdfModule } from '../pdf/pdf.module';
import { PurchaseOrdersService } from '../purchase-orders/purchase-orders.service';
import { cashBook } from '../reports/cash-book';

describe('bank reconciliation over HTTP', () => {
  let app: INestApplication;
  let db: PrismaService;
  let directory: string;
  let origin: string;
  let businessId: string;
  let otherBusinessId: string;
  let owner: string;
  let otherOwner: string;
  let staff: string;
  let admin: string;
  const jwt = new JwtService({ secret: getJwtSecret() });
  const date = new Date('2026-12-02');

  beforeAll(async () => {
    directory = mkdtempSync(resolve('node_modules', 'billku-bank-'));
    const datasourceUrl = 'file:' + join(directory, 'test.db').replace(/\\/g, '/');
    execFileSync(process.execPath, [resolve('node_modules/prisma/build/index.js'), 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: datasourceUrl }, stdio: 'pipe',
    });
    db = new PrismaService({ datasourceUrl });
    await db.currency.createMany({ data: [
      { code: 'IDR', name: 'Rupiah', symbol: 'Rp', minorUnit: 0, symbolPosition: 'prefix' },
      { code: 'USD', name: 'Dollar', symbol: '$', minorUnit: 2, symbolPosition: 'prefix' },
    ] });
    async function shop(name: string) {
      const business = await db.business.create({ data: { name,
        user: { create: { email: name + '@example.test', passwordHash: 'fixture' } } } });
      return { id: business.id, token: jwt.sign({ sub: business.userId, businessId: business.id, sessionVersion: 0, type: 'access' }) };
    }
    const merchant = await shop('Merchant');
    const second = await shop('Second');
    businessId = merchant.id; owner = merchant.token;
    otherBusinessId = second.id; otherOwner = second.token;
    async function member(role: 'admin' | 'staff') {
      const record = await db.businessMember.create({ data: { business: { connect: { id: businessId } },
        role, acceptedAt: date, user: { create: { email: role + '@example.test', passwordHash: 'fixture' } } } });
      return jwt.sign({ sub: record.userId, businessId, membershipId: record.id, type: 'access', sessionVersion: 0 });
    }
    staff = await member('staff'); admin = await member('admin');
    const module = await Test.createTestingModule({ imports: [PrismaModule, PaymentsModule, PdfModule, InvoicesModule, ExpensesModule],
      providers: [JwtStrategy] }).overrideProvider(PrismaService).useValue(db).compile();
    app = module.createNestApplication();
    await app.listen(0, '127.0.0.1');
    origin = await app.getUrl();
  }, 30000);

  afterAll(async () => {
    if (app) await app.close();
    if (db) await db.$disconnect();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  const base = '/bank-reconciliation';
  const header = 'date,reference,description,amount,currency';
  const account = 'BCA-OPS';
  async function call(path = '', method = 'GET', data?: object, bearer = owner) {
    const res = await fetch(origin + base + path, { method, headers: {
      'Content-Type': 'application/json', ...(bearer && { Authorization: 'Bearer ' + bearer }),
    }, body: data ? JSON.stringify(data) : undefined });
    return { status: res.status, body: await res.json() };
  }
  const importRows = (rows: string[], alias = account) => call('/import','POST',{account:alias,csv:[header,...rows].join('\r\n')});
  async function getRow(reference: string) {
    const {body} = await call('?pageSize=100');
    return body.data.find((r: {reference:string}) => r.reference === reference);
  }
  async function invoice(number: string,total: bigint,status: InvoiceStatus = 'sent',currencyCode='IDR',shop=businessId) {
    const buyer = await db.customer.create({data:{businessId:shop,name:'Buyer '+number}});
    return db.invoice.create({data:{businessId:shop,customerId:buyer.id,invoiceNumber:number,publicId:'public-'+number,
      issueDate:date,dueDate:date,currencyCode,currencyMinorUnit:currencyCode==='IDR'?0:2,subtotal:total,total,status}});
  }
  it('imports atomically, distinguishes accounts, validates precision and denies staff access',async()=>{
    const row='2026-12-02,REF-1,"transfer, ""A""",120.35,USD';
    expect((await call('', 'GET', undefined, '')).status).toBe(401);
    for(const member of [staff,admin]) expect((await call('/import','POST',{account,csv:header+'\n'+row},member)).status).toBe(403);
    expect((await importRows([row,row])).body.data).toEqual({imported:1,duplicates:1});
    expect((await importRows([row], ' bca-ops ')).body.data).toEqual({imported:0,duplicates:1});
    expect((await importRows([row],'BRI')).status).toBe(409);
    const other = { account: 'BRI', csv: [header, row].join('\r\n') };
    const check = (await call('/preview', 'POST', other)).body.data;
    expect(check.warnings).toEqual([{ reference: 'REF-1', account }]);
    expect((await call('/import', 'POST', { ...other, reviewVersion: check.reviewVersion, acceptWarnings: true })).body.data.imported).toBe(1);
    expect(await getRow('REF-1')).toMatchObject({status:'unmatched',description:'transfer, "A"',amount:12035,currencyMinorUnit:2});
    expect((await importRows([row.replace('REF-1','NEW'),row.replace('120.35','120.34')])).status).toBe(409);
    expect(await getRow('NEW')).toBeUndefined();
    for(const invalid of [row.replace('120.35','-2'),row.replace('120.35','0.001'),row.replace('120.35','0'),row.replace('120.35','9007199254740992'),row.replace('12-02','02-30'),row.replace('USD','XYZ'),row.replace('REF-1',''),row.replace('""A"""','no end')]) {
      expect((await importRows([invalid])).status).toBe(400);
    }
    const id=(await getRow('REF-1')).id;
    expect((await call('/'+id+'/candidates','GET',undefined,otherOwner)).status).toBe(404);
    expect((await call('','GET',undefined,otherOwner)).body.data).toEqual([]);
    expect(await db.payment.count()).toBe(0);
  });
  it('previews mapped bank exports and never turns debit or unreferenced rows into payments', async () => {
    const csv = 'Tanggal;Keterangan;Kredit;Debet;Nomor referensi\n02/03/2026;Uang masuk;250.000,00;;\n03/03/2026;Pembelian;;10.000,00;OUT-1\n04/03/2026;Transfer;12.500,00;;BANK-1\n05/03/2026;Lain;1,00;;';
    const info = await call('/columns', 'POST', { csv });
    expect(info.body.data.mapping).toMatchObject({ mode: 'split', columns: { credit: 'Kredit', debit: 'Debet', reference: 'Nomor referensi' } });
    const mapping = { ...info.body.data.mapping, dateFormat: 'dmy', numberFormat: 'id' };
    const body = { account: 'Mapped A', csv, mapping };
    const beforePayments = await db.payment.count();
    expect((await call('/preview','POST',body,staff)).status).toBe(403);
    const preview = (await call('/preview','POST',body)).body.data;
    expect(preview).toMatchObject({ ready: 1, excluded: 3, rows: [
      {date:'2026-03-02',amount:250000,status:'noReference',referenceEditable:true},
      {amount:10000,status:'outgoing',referenceEditable:false},
      {amount:12500,status:'new'},
      {amount:1,status:'noReference'},
    ] });
    expect(await db.bankStatementEntry.count({where:{account:body.account}})).toBe(0);
    const explicit = {...body, references:{'2':'MARCH-002'}};
    expect((await call('/preview','POST',explicit)).body.data).toMatchObject({ready:2,excluded:2});
    expect((await call('/import','POST',explicit)).body.data).toEqual({imported:2,duplicates:0,excluded:2});
    expect((await call('/import','POST',explicit)).body.data).toEqual({imported:0,duplicates:2,excluded:2});
    expect(await db.bankStatementEntry.count({where:{account:body.account,invoiceId:null,paymentId:null}})).toBe(2);
    expect(await db.payment.count()).toBe(beforePayments);
    for (const references of [{'2':'BANK-1'}, {'2':'SAME','5':'SAME'}, {'3':'outgoing'}, {'4':'replace'}]) {
      expect((await call('/import','POST',{...body,references})).status).toBe(400);
    }
    expect((await call('/import','POST',{...explicit,csv:csv.replace('250.000','500.000')})).status).toBe(409);
    expect((await call('/preview','POST',{...body,csv:csv.replace('02/03','31/02')})).status).toBe(400);
    expect((await call('/preview','POST',{...body,csv:csv.replace('12.500,00','12.50,00')})).status).toBe(400);
    expect((await call('/preview','POST',{...body,csv:csv.replace('Pembelian;;','Pembelian;1;')})).status).toBe(400);
  });

  it('reads explicit US dates, decimals, signed debits and direction markers', async () => {
    const csv = 'When;Memo;ID;Value;DC\n12/31/2026;a;C1;1,234.56;CR\n12/31/2026;b;D1;-123.10;DB\n12/31/2026;c;D2;3.45;DEBIT';
    const mapping = {mode:'signed',dateFormat:'mdy',numberFormat:'en',defaultCurrency:'USD',
      columns:{date:'When',description:'Memo',reference:'ID',amount:'Value',direction:'DC'}};
    const input = {account:'Mapped B',csv,mapping};
    expect((await call('/preview','POST',input)).body.data).toMatchObject({ready:1,excluded:2,rows:[
      {date:'2026-12-31',amount:123456,currencyCode:'USD',status:'new'},{amount:12310,status:'outgoing'},{amount:345,status:'outgoing'},
    ]});
    expect((await call('/preview','POST',{...input,csv:csv.replace(';CR',';OTHER')})).status).toBe(400);
  });

  it('books exactly one installment, updates the receipt and leaves reversed matches closed',async()=>{
    const inv = await invoice('INV-21',1000000n);
    const exact=await invoice('INV-1',400000n);
    const other=await invoice('INV-OTHER',400000n,'sent','IDR',otherBusinessId);
    const foreign=await invoice('INV-USD',400000n,'sent','USD');
    const draft=await invoice('INV-DRAFT',400000n,'draft');
    await importRows(['2026-12-02,REF-IN,Transfer INV-21,400000,IDR']);
    const row=await getRow('REF-IN');
    const path='/'+row.id;
    const {data}= (await call(path+'/candidates')).body;
    expect(data.map((r:{id:string,reason:string})=>[r.id,r.reason])).toEqual([[inv.id,'reference'],[exact.id,'amount']]);
    for(const wrong of [other.id,foreign.id,draft.id]) expect((await call(path+'/confirm','POST',{invoiceId:wrong})).status).toBeGreaterThanOrEqual(400);
    const responses=await Promise.all([1,2,3].map(()=>call(path+'/confirm','POST',{invoiceId:inv.id})));
    expect(responses.map(r=>r.status)).toEqual([201,201,201]);
    const matched=responses[0].body.data;
    expect(matched).toMatchObject({status:'matched',invoiceId:inv.id,invoiceNumber:'INV-21'});
    expect(new Set(responses.map(r=>r.body.data.receiptPublicId)).size).toBe(1);
    expect((await call(path+'/confirm','POST',{invoiceId:exact.id})).status).toBe(409);
    const payments=await db.payment.findMany({where:{invoiceId:inv.id}});
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({amount:400000n,method:'transfer',receiptRemainingAfter:600000n,note:null});
    const receipt=await fetch(origin+'/receipts/public/'+matched.receiptPublicId);
    expect((await receipt.json()).data).toMatchObject({amount:400000,currentRemaining:600000});
    expect((await fetch(origin+'/invoices/'+inv.id+'/payments/'+payments[0].id,{method:'DELETE',headers:{Authorization:'Bearer '+owner}})).status).toBe(200);
    expect(await getRow('REF-IN')).toMatchObject({status:'reversed',receiptPublicId:null});
    expect((await call(path+'/confirm','POST',{invoiceId:inv.id})).status).toBe(409);
    const cancelled = await fetch(origin+'/receipts/public/'+matched.receiptPublicId);
    expect(cancelled.status).toBe(200);
    expect((await cancelled.json()).data).toMatchObject({status:'cancelled',currentRemaining:1000000});
  });

  it('lets only the owner cancel a manual receipt with a reason and keeps internal details in the owner history', async () => {
    const inv = await invoice('CANCELLED-PARTIAL', 100000n, 'partial');
    const payment = await db.payment.create({ data: {
      invoiceId: inv.id, currencyCode: 'IDR', date, amount: 25000n, method: 'cash', note: 'Private payment note',
    } });
    const cancel = (token: string, body: object) => fetch(origin + '/invoices/' + inv.id + '/payments/' + payment.id + '/cancel', {
      method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    async function historyRow(token: string, query = '') {
      const response = await fetch(origin + '/payments' + query, { headers: { Authorization: 'Bearer ' + token } });
      expect(response.status).toBe(200);
      const { data } = await response.json() as { data: Array<{ id: string; cancelledAt?: string }> };
      return data.find(row => row.id === payment.id);
    }
    for (const token of [staff, admin]) expect((await cancel(token, { reason: 'correction' })).status).toBe(403);
    expect((await cancel(otherOwner, { reason: 'correction' })).status).toBe(404);
    for (const invalid of [{}, { reason: null }, { reason: '  ' }, { reason: 'a'.repeat(501) }, { reason: 42 }]) {
      expect((await cancel(owner, invalid)).status).toBe(400);
    }
    const responses = await Promise.all([1, 2].map(() => cancel(owner, { reason: '  Duplicate receipt  ' })));
    expect(responses.map(r => r.status)).toEqual([200, 200]);
    expect((await cancel(owner, { reason: 'A later request' })).status).toBe(200);
    expect(await db.auditLog.count({ where: { resourceId: payment.id, action: 'cancel' } })).toBe(1);
    expect(await historyRow(owner)).toBeUndefined();
    expect(await historyRow(otherOwner, '?includeCancelled=true')).toBeUndefined();
    const history = await historyRow(owner, '?includeCancelled=true');
    expect(history).toMatchObject({
      status: 'cancelled', amount: 25000, cancellationReason: 'Duplicate receipt', cancelledBy: expect.stringMatching(/@example\.test$/i),
      cancelledAt: expect.any(String), receiptPublicId: payment.receiptPublicId, invoice: { customer: { name: 'Buyer CANCELLED-PARTIAL' } },
    });
    const publicReceipt = await fetch(origin + '/receipts/public/' + payment.receiptPublicId);
    expect(publicReceipt.headers.get('cache-control')).toContain('no-store');
    const { data: notice } = await publicReceipt.json();
    expect(notice).toMatchObject({ status: 'cancelled', currentRemaining: 100000, cancelledAt: history?.cancelledAt });
    for (const key of ['amount','method','cancelledBy','cancelledByUserId','cancellationReason','note']) expect(notice).not.toHaveProperty(key);
    expect((await fetch(origin + '/receipts/public/' + 'a'.repeat(32))).status).toBe(404);
  });
  it('settles equal installments at two banks in either order without duplicating receipts', async () => {
    const inv = await invoice('TWO-BANKS', 200000n, 'partial');
    const bank = async (account: string) => db.openingBalance.create({ data: {
      businessId, currencyCode: 'IDR', currencyMinorUnit: 0, account, accountKey: account.toLowerCase(),
      kind: 'bank', amount: 0, date,
    } });
    const first = await bank('Mandiri One'), second = await bank('Mandiri Two');
    const paid = await db.payment.create({ data: { invoiceId: inv.id, date, amount: 100000, currencyCode: 'IDR',
      cashAccountId: first.id, method: 'transfer' } });
    await importRows(['2026-12-02,TWO-1,TWO-BANKS,100000,IDR'], first.account);
    await importRows(['2026-12-02,TWO-2,TWO-BANKS,100000,IDR'], second.account);
    const a = '/' + (await getRow('TWO-1')).id, b = '/' + (await getRow('TWO-2')).id;
    const candidates = async (path: string) => (await call(path + '/candidates?q=TWO-BANKS')).body.data;
    expect(await candidates(a)).toMatchObject([{ paymentId: paid.id, kind: 'payment' }]);
    expect(await candidates(b)).toMatchObject([{ paymentId: null, kind: 'invoice' }]);
    const input = { invoiceId: inv.id };
    expect((await call(a + '/confirm', 'POST', input)).status).toBe(409);
    expect((await call(b + '/confirm', 'POST', { ...input, paymentId: paid.id })).status).toBe(409);
    for (let i = 0; i < 2; i++) {
      expect((await call(b + '/confirm', 'POST', input)).body.data.createdPayment).toBe(true);
    }
    expect((await call(a + '/confirm', 'POST', { ...input, paymentId: paid.id })).body.data.receiptPublicId).toBe(paid.receiptPublicId);
    expect(await db.payment.count({ where: { invoiceId: inv.id } })).toBe(2);
    expect((await db.invoice.findUniqueOrThrow({ where: { id: inv.id } })).status).toBe('paid');
  });

  it('links existing transfers on paid invoices once, and rechecks changed balances',async()=>{
    const paid=await invoice('BANK-PAID',8500n,'paid','USD');
    const existing=await db.payment.create({data:{invoiceId:paid.id,currencyCode:'USD',date,amount:8500n,method:'transfer'}});
    await importRows(['2026-12-02,LINK-1,Deposit,85,USD','2026-12-02,LINK-2,Deposit,85,USD']);
    const first='/'+(await getRow('LINK-1')).id;
    const second='/'+(await getRow('LINK-2')).id;
    expect((await call(first+'/candidates?q=BANK-PAID')).body.data).toMatchObject([{kind:'payment',id:paid.id,paymentId:existing.id,reason:'recorded'}]);
    expect((await call(first+'/confirm','POST',{invoiceId:paid.id})).status).toBe(409);
    const dto={invoiceId:paid.id,paymentId:existing.id};
    expect((await call(first+'/confirm','POST',dto)).body.data.receiptPublicId).toBe(existing.receiptPublicId);
    expect((await call(first+'/confirm','POST',dto)).status).toBe(201);
    expect((await call(second+'/confirm','POST',dto)).status).toBe(409);
    expect(await db.payment.count({where:{invoiceId:paid.id}})).toBe(1);
    const changing=await invoice('BANK-CHANGE',10000n,'sent','USD');
    expect((await call(second+'/candidates?q=CHANGE')).body.data[0].id).toBe(changing.id);
    await db.creditNote.create({data:{businessId,customerId:changing.customerId,invoiceId:changing.id,creditNoteNumber:'CN-CHANGE',
      issueDate:date,currencyCode:'USD',total:3000n,appliedAmount:3000n,status:'applied'}});
    expect((await call(second+'/confirm','POST',{invoiceId:changing.id})).status).toBe(409);
    expect(await getRow('LINK-2')).toMatchObject({status:'unmatched'});
  });

  it('counts pending lines across pages for just the current owner and handles historical currency units', async () => {
    const pending = async () => (await call('?status=unmatched&pageSize=1')).body;
    const before = await pending();
    expect(before.meta.unmatched).toEqual(before.meta.total);
    const otherLine = header + '\n2026-12-02,OTHER-SHOP,Transfer,15.00,USD';
    expect((await call('/import', 'POST', { account, csv: otherLine }, otherOwner)).status).toBe(201);
    expect((await pending()).meta.unmatched).toBe(before.meta.unmatched);
    await importRows(['2026-12-02,WHOLE,Transfer,15.00,USD', '2026-12-02,CENTS,Transfer,15.05,USD']);
    const inv = await invoice('BANK-OLD', 150n, 'sent', 'USD');
    await db.invoice.update({ where: { id: inv.id }, data: { currencyMinorUnit: 0 } });
    const path = '/' + (await getRow('WHOLE')).id;
    const newCount = before.meta.unmatched + 2;
    expect((await pending()).meta).toMatchObject({ total: newCount, unmatched: newCount });
    expect((await call(path + '/confirm', 'POST', { invoiceId: inv.id })).status).toBe(201);
    expect((await pending()).meta).toMatchObject({ total: newCount - 1, unmatched: newCount - 1 });
    expect((await db.payment.findFirstOrThrow({ where: { invoiceId: inv.id } })).amount).toBe(15n);
    expect((await call('/' + (await getRow('CENTS')).id + '/candidates?q=BANK-OLD')).body.data).toEqual([]);
  });

  async function bankEntry(reference: string, invoiceId: string, paymentId?: string, amount = 400) {
    await importRows([`2026-12-02,${reference},Original reference,${amount},IDR`]);
    const imported = await getRow(reference);
    const result = await call('/' + imported.id + '/confirm', 'POST', { invoiceId, paymentId });
    expect(result.status).toBe(201);
    return { path: '/' + imported.id, matched: result.body.data, imported };
  }

  async function review(path: string, input: object) {
    const result = await call(path + '/correction/preview', 'POST', input);
    expect(result.status).toBe(201);
    return { view: result.body.data, request: { ...input, reason: 'Alokasi bank salah', reviewVersion: result.body.data.reviewVersion } };
  }

  async function receipt(publicId: string | null) {
    expect(publicId).toEqual(expect.any(String));
    const response = await fetch(origin + '/receipts/public/' + publicId);
    expect(response.status).toBe(200);
    return (await response.json()).data;
  }

  it('shows only the authenticated owner the matching history of one entry, including after unlink', async () => {
    const first = await invoice('HISTORY-FROM', 400n, 'paid');
    const second = await invoice('HISTORY-TO', 400n, 'paid');
    const transfer = (invoiceId: string) => db.payment.create({ data: { invoiceId, date, method: 'transfer', amount: 400n, currencyCode: 'IDR' } });
    const a = await transfer(first.id);
    const b = await transfer(second.id);
    await importRows(['2026-12-02,HISTORY-ROW,Transfer,400,IDR']);
    const row = await getRow('HISTORY-ROW');
    const path = '/' + row.id;
    const history = path + '/history';
    expect((await call(history)).body).toEqual({ data: [], meta: { page: 1, pageSize: 10, total: 0 } });
    const matched = (await call(path + '/confirm', 'POST', { invoiceId: first.id, paymentId: a.id })).body.data;
    const relink = await review(path, { expectedVersion: matched.version, mode: 'relink', invoiceId: second.id, paymentId: b.id });
    const linked = (await call(path + '/correction', 'POST', relink.request)).body.data;
    const unlink = await review(path, { expectedVersion: linked.version, mode: 'unlink' });
    const request = { ...unlink.request, reason: 'Reason for releasing this match' };
    for (let i = 0; i < 2; i++) expect((await call(path + '/correction', 'POST', request)).body.data.status).toBe('unmatched');
    const entryBefore = await db.bankStatementEntry.findUniqueOrThrow({ where: { id: row.id } });
    await db.invoice.update({ where: { id: first.id }, data: { invoiceNumber: 'HISTORY-RENAMED' } });
    await db.auditLog.updateMany({ where: { resourceId: row.id }, data: { createdAt: date } });
    expect((await call(history, 'GET', undefined, '')).status).toBe(401);
    for (const token of [staff, admin]) expect((await call(history, 'GET', undefined, token)).status).toBe(403);
    expect((await call(history, 'GET', undefined, otherOwner)).status).toBe(404);
    expect((await call('/missing/history')).status).toBe(404);
    expect((await call(history + '?pageSize=101')).status).toBe(400);
    const events = (await call(history)).body;
    expect(events.meta.total).toBe(3);
    expect(events.data).toMatchObject([
      { action: 'unlink', sourceInvoiceNumber: 'HISTORY-TO', targetInvoiceNumber: null, reason: request.reason, sourceReceiptEffect: 'keep', targetReceiptEffect: null },
      { action: 'relink', sourceInvoiceNumber: 'HISTORY-FROM', targetInvoiceNumber: 'HISTORY-TO', reason: relink.request.reason, sourceReceiptEffect: 'keep', targetReceiptEffect: 'keep' },
      { action: 'match', sourceInvoiceNumber: null, targetInvoiceNumber: 'HISTORY-FROM', reason: null, sourceReceiptEffect: null, targetReceiptEffect: 'keep' },
    ]);
    expect(events.data[0]).toEqual({ id: expect.any(String), createdAt: date.toISOString(), actorEmail: 'Merchant@example.test', action: 'unlink',
      sourceInvoiceNumber: 'HISTORY-TO', targetInvoiceNumber: null, reason: request.reason, sourceReceiptEffect: 'keep', targetReceiptEffect: null });
    expect((await call(history + '?pageSize=1&page=2')).body).toEqual({ data: [events.data[1]], meta: { page: 2, pageSize: 1, total: 3 } });
    expect(await db.bankStatementEntry.findUniqueOrThrow({ where: { id: row.id } })).toEqual(entryBefore);
    expect((await receipt(a.receiptPublicId)).currentRemaining).toBe(0);
    expect((await receipt(b.receiptPublicId)).currentRemaining).toBe(0);
  });

  it('moves a bank-created installment atomically, preserves original bank data, and replays the committed result', async () => {
    const wrong = await invoice('MOVE-WRONG', 700n);
    const right = await invoice('MOVE-RIGHT', 600n);
    const { path, matched, imported } = await bankEntry('MONEY-MOVE', wrong.id);
    const input = { mode: 'move', invoiceId: right.id, expectedVersion: matched.version };
    for (const token of [staff, admin, otherOwner]) {
      const expected = token === otherOwner ? 404 : 403;
      expect((await call(path + '/candidates?correction=move', 'GET', undefined, token)).status).toBe(expected);
      expect((await call(path + '/correction/preview', 'POST', input, token)).status).toBe(expected);
      expect((await call(path + '/correction', 'POST', input, token)).status).toBe(expected);
    }
    expect((await call(path + '/candidates?correction=move&q=MOVE-')).body.data.map((c: { id: string }) => c.id)).toEqual([right.id]);
    const { view, request } = await review(path, input);
    expect(view.source).toMatchObject({ invoiceId: wrong.id, remainingBefore: 300, remainingAfter: 700, receiptEffect: 'cancel', receiptPublicId: matched.receiptPublicId });
    expect(view.target).toMatchObject({ invoiceId: right.id, remainingBefore: 600, remainingAfter: 200, receiptEffect: 'create', receiptPublicId: null });
    expect((await call(path + '/correction', 'POST', { ...request, reason: '  ' })).status).toBe(400);
    for (const mode of ['unlink', 'relink']) {
      expect((await call(path + '/correction/preview', 'POST', { mode, expectedVersion: matched.version,
        ...(mode === 'relink' ? { invoiceId: right.id, paymentId: 'unused' } : {}) })).status).toBe(409);
    }
    const failed = jest.spyOn(app.get(PaymentsService), 'recordInTransaction').mockRejectedValueOnce(new ServiceUnavailableException('simulated storage failure'));
    try { expect((await call(path + '/correction', 'POST', request)).status).toBe(503); }
    finally { failed.mockRestore(); }
    expect(await getRow('MONEY-MOVE')).toMatchObject({ version: matched.version, invoiceId: wrong.id });
    expect(await db.cancelledPayment.count({ where: { invoiceId: wrong.id } })).toBe(0);
    const results = await Promise.all([call(path + '/correction', 'POST', request), call(path + '/correction', 'POST', request)]);
    expect(results.map(r => r.status)).toEqual([201, 201]);
    const corrected = results[0].body.data;
    expect(results[1].body.data).toEqual(corrected);
    expect(corrected).toMatchObject({ account: imported.account, date: imported.date, reference: imported.reference, description: imported.description,
      amount: imported.amount, currencyCode: imported.currencyCode, createdPayment: true, status: 'matched', invoiceId: right.id });
    expect(corrected.receiptPublicId).not.toBe(matched.receiptPublicId);
    expect((await call(path + '/correction', 'POST', { ...request, reason: 'another request' })).status).toBe(409);
    const oldNotice = await receipt(matched.receiptPublicId);
    expect(oldNotice).toMatchObject({ status: 'cancelled', currentRemaining: 700 });
    expect(JSON.stringify(oldNotice)).not.toContain(request.reason);
    expect(await receipt(corrected.receiptPublicId)).toMatchObject({ amount: 400, currentRemaining: 200 });
    expect(await db.invoice.findUnique({ where: { id: wrong.id } })).toMatchObject({ status: 'sent' });
    expect(await db.invoice.findUnique({ where: { id: right.id } })).toMatchObject({ status: 'partial' });
    expect(await db.payment.count({ where: { invoiceId: { in: [wrong.id, right.id] } } })).toBe(1);
    const audits = await db.auditLog.findMany({ where: { resourceId: imported.id, action: 'correct', businessId } });
    expect(audits).toHaveLength(1);
    expect(JSON.parse(audits[0].changes!)).toMatchObject({ reason: request.reason, sourceInvoiceId: wrong.id, invoiceId: right.id });
    expect((await call(path + '/history')).body.data).toMatchObject([
      { action: 'move', sourceInvoiceNumber: 'MOVE-WRONG', targetInvoiceNumber: 'MOVE-RIGHT', sourceReceiptEffect: 'cancel', targetReceiptEffect: 'create', reason: request.reason },
      { action: 'match', targetInvoiceNumber: 'MOVE-WRONG', targetReceiptEffect: 'create' },
    ]);
  });

  it('keeps independent receipts on unlink and relink, rejects delayed confirms, and detects an identical link restored later', async () => {
    const a = await invoice('LINK-WRONG', 400n, 'paid');
    const b = await invoice('LINK-RIGHT', 400n, 'paid');
    const c = await invoice('LINK-NO-RECEIPT', 400n);
    const transfer = (invoiceId: string) => db.payment.create({ data: { invoiceId, currencyCode: 'IDR', amount: 400n, date, method: 'transfer' } });
    const [p, q] = await Promise.all([transfer(a.id), transfer(b.id)]);
    const { path, matched, imported } = await bankEntry('MONEY-LINK', a.id, p.id);
    expect(matched.createdPayment).toBe(false);
    const choices = (await call(path + '/candidates?correction=relink&q=LINK-')).body.data;
    expect(choices.find((row: { id: string }) => row.id === c.id)).toBeUndefined();
    expect((await call(path + '/correction/preview', 'POST', { expectedVersion: matched.version, mode: 'relink', invoiceId: c.id })).status).toBe(400);
    const unlink = await review(path, { expectedVersion: matched.version, mode: 'unlink' });
    expect(unlink.view).toMatchObject({ source: { remainingBefore: 0, remainingAfter: 0, receiptEffect: 'keep' }, target: null });
    const open = (await call(path + '/correction', 'POST', unlink.request)).body.data;
    expect(open).toMatchObject({ status: 'unmatched', invoiceId: null, receiptPublicId: null, createdPayment: false });
    expect((await call(path + '/confirm', 'POST', { invoiceId: a.id, paymentId: p.id })).status).toBe(409);
    expect((await call(path + '/confirm', 'POST', { invoiceId: a.id, paymentId: p.id, expectedVersion: imported.version })).status).toBe(409);
    const same = (await call(path + '/confirm', 'POST', { invoiceId: a.id, paymentId: p.id, expectedVersion: open.version })).body.data;
    expect(same.version).not.toBe(matched.version);
    expect((await call(path + '/correction', 'POST', unlink.request)).status).toBe(409);
    const relink = await review(path, { expectedVersion: same.version, mode: 'relink', invoiceId: b.id, paymentId: q.id });
    expect(relink.view).toMatchObject({ source: { receiptEffect: 'keep' }, target: { receiptEffect: 'keep', remainingAfter: 0 } });
    const corrected = (await call(path + '/correction', 'POST', relink.request)).body.data;
    expect(corrected).toMatchObject({ createdPayment: false, receiptPublicId: q.receiptPublicId, invoiceId: b.id });
    for (const old of [p, q]) expect(await receipt(old.receiptPublicId)).toMatchObject({ amount: 400, currentRemaining: 0 });
    expect(await db.cancelledPayment.count({ where: { invoiceId: { in: [a.id, b.id] } } })).toBe(0);
  });

  it('requires a fresh review when either balance changes and only cancels a linked manual receipt on explicit move', async () => {
    const from = await invoice('STALE-FROM', 1200n);
    const to = await invoice('STALE-TO', 1000n);
    const other = await invoice('STALE-FOREIGN', 1000n, 'sent', 'IDR', otherBusinessId);
    const usd = await invoice('STALE-USD', 1000n, 'sent', 'USD');
    const draft = await invoice('STALE-DRAFT', 1000n, 'draft');
    const p = await app.get(PaymentsService).create(businessId, from.id, { date: date.toISOString(), amount: 400, method: 'transfer' });
    const { path, matched } = await bankEntry('MONEY-STALE', from.id, p.id);
    const input = { expectedVersion: matched.version, mode: 'move', invoiceId: to.id };
    for (const [id, status] of [[other.id, 404], [usd.id, 409], [draft.id, 409], [from.id, 409]] as const) {
      expect((await call(path + '/correction/preview', 'POST', { ...input, invoiceId: id })).status).toBe(status);
    }
    const first = await review(path, input);
    await app.get(PaymentsService).create(businessId, to.id, { date: date.toISOString(), amount: 100, method: 'cash' });
    expect((await call(path + '/correction', 'POST', first.request)).status).toBe(409);
    const second = await review(path, input);
    await db.creditNote.create({ data: { businessId, customerId: from.customerId, invoiceId: from.id, creditNoteNumber: 'STALE-CREDIT',
      issueDate: date, currencyCode: 'IDR', total: 50n, appliedAmount: 50n, status: 'applied' } });
    expect((await call(path + '/correction', 'POST', second.request)).status).toBe(409);
    const existing = await app.get(PaymentsService).create(businessId, to.id, { date: date.toISOString(), amount: 400, method: 'transfer' });
    expect((await call(path + '/correction/preview', 'POST', input)).status).toBe(409);
    const final = await review(path, { ...input, paymentId: existing.id });
    expect(final.view).toMatchObject({ source: { remainingBefore: 750, remainingAfter: 1150, receiptEffect: 'cancel' },
      target: { remainingBefore: 500, remainingAfter: 500, receiptEffect: 'keep' } });
    expect((await call(path + '/correction', 'POST', final.request)).body.data).toMatchObject({ createdPayment: false, receiptPublicId: existing.receiptPublicId });
    expect(await receipt(p.receiptPublicId)).toMatchObject({ status: 'cancelled', currentRemaining: 1150 });
    expect(await receipt(existing.receiptPublicId)).toMatchObject({ amount: 400, currentRemaining: 500 });
  });

  it('can reassign a pre-release reversed entry, retains its original cancelled receipt and rejects changed or provider-owned transfers', async () => {
    const old = await invoice('V17-FROM', 600n);
    const target = await invoice('V17-TO', 400n);
    const { path, matched } = await bankEntry('MONEY-LEGACY', old.id);
    const payment = await db.payment.findFirstOrThrow({ where: { invoiceId: old.id } });
    const actor = await db.user.findFirstOrThrow({ where: { business: { id: businessId } } });
    // Simulate a genuine v1.7 match with its original audit shape and no revision column value.
    await db.bankStatementEntry.update({ where: { id: matched.id }, data: { matchVersion: 0 } });
    await db.auditLog.updateMany({ where: { resourceId: matched.id, action: 'match' }, data: { id: 'legacy-audit-' + matched.id,
      changes: JSON.stringify({ invoiceId: old.id, paymentId: payment.id, createdPayment: true }) } });
    await app.get(PaymentsService).cancel(businessId, old.id, payment.id, { userId: actor.id, email: actor.email }, { reason: 'Separate cancellation' });
    const reversed = await getRow('MONEY-LEGACY');
    expect((await call(path + '/history')).body.data).toMatchObject([{ action: 'match', targetInvoiceNumber: old.invoiceNumber,
      sourceReceiptEffect: null, targetReceiptEffect: 'create', reason: null }]);
    const input = { expectedVersion: reversed.version, mode: 'move', invoiceId: target.id };
    const { view, request } = await review(path, input);
    expect(view.source).toMatchObject({ receiptEffect: 'cancelled', receiptPublicId: payment.receiptPublicId, remainingBefore: 600, remainingAfter: 600 });
    expect((await call(path + '/correction', 'POST', request)).status).toBe(201);
    expect((await call(path + '/history')).body.data[0]).toMatchObject({ sourceReceiptEffect: 'cancelled' });
    expect(await db.cancelledPayment.count({ where: { invoiceId: old.id } })).toBe(1);
    const active = await db.payment.findFirstOrThrow({ where: { invoiceId: target.id } });
    const current = await getRow('MONEY-LEGACY');
    const another = await invoice('V17-LAST', 500n);
    // A transfer whose facts have diverged from the bank row cannot be silently moved.
    await db.payment.update({ where: { id: active.id }, data: { date: new Date('2026-12-07') } });
    expect((await call(path + '/correction/preview', 'POST', { ...input, invoiceId: another.id, expectedVersion: current.version })).status).toBe(409);
    const config = await db.paymentGatewayConfig.create({ data: { businessId, provider: 'MIDTRANS', serverKey: 'fixture' } });
    const link = await db.paymentLink.create({ data: { invoiceId: target.id, configId: config.id, amount: 400n,
      expiresAt: date, paymentUrl: 'https://example.test/payment' } });
    await db.payment.update({ where: { id: active.id }, data: { date, gatewayLinkId: link.id } });
    expect((await call(path + '/correction/preview', 'POST', { ...input, invoiceId: another.id, expectedVersion: current.version })).status).toBe(409);
    expect(await db.payment.count({ where: { id: active.id, gatewayLinkId: link.id } })).toBe(1);
  });

  it('handles missing legacy details and isolates entries, actions and invoice lookups from other businesses', async () => {
    await importRows(['2026-12-02,HISTORY-OLD,Transfer,100,IDR', '2026-12-02,HISTORY-SIBLING,Transfer,200,IDR']);
    const row = await getRow('HISTORY-OLD');
    const sibling = await getRow('HISTORY-SIBLING');
    const foreign = await invoice('FOREIGN-PRIVATE-INVOICE', 300n, 'sent', 'IDR', otherBusinessId);
    const actor = await db.user.findFirstOrThrow({ where: { business: { id: businessId } } });
    const log = { userId: actor.id, businessId, action: 'correct', resource: 'bank-reconciliation', resourceId: row.id };
    const secret = 'outside the requested entry';
    await db.auditLog.createMany({ data: [
      { ...log, changes: JSON.stringify({ sourceInvoiceId: foreign.id, invoiceId: 'removed', mode: 'move', reason: 'Partial legacy audit' }) },
      { ...log, changes: '{invalid' },
      ...[{ businessId: otherBusinessId }, { resourceId: sibling.id }, { resource: 'invoice' }, { action: 'import' }]
        .map(fields => ({ ...log, ...fields, changes: JSON.stringify({ reason: secret }) })),
    ] });
    const result = (await call('/' + row.id + '/history')).body;
    expect(result.meta.total).toBe(2);
    expect(result.data).toMatchObject([
      { action: 'correct', reason: null, sourceInvoiceNumber: null, targetInvoiceNumber: null, sourceReceiptEffect: null, targetReceiptEffect: null },
      { action: 'move', reason: 'Partial legacy audit', sourceInvoiceNumber: null, targetInvoiceNumber: null },
    ]);
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(JSON.stringify(result)).not.toContain(foreign.invoiceNumber);
  });

  it('commits only one competing destination and previews historical precision and large balances exactly', async () => {
    const source = await invoice('RACE-SOURCE', 9007199254741001n, 'sent', 'USD');
    const first = await invoice('RACE-A', 100000n, 'sent', 'USD');
    const second = await invoice('RACE-B', 100000n, 'sent', 'USD');
    await db.invoice.update({ where: { id: source.id }, data: { currencyMinorUnit: 0 } });
    await importRows(['2026-12-02,RACE-MOVE,Incoming currency transfer,4.00,USD']);
    const entry = await getRow('RACE-MOVE');
    const path = '/' + entry.id;
    const match = (await call(path + '/confirm', 'POST', { invoiceId: source.id })).body.data;
    expect(await receipt(match.receiptPublicId)).toMatchObject({ amount: 4, invoiceTotal: '9007199254741001',
      remainingAfter: '9007199254740997', currentRemaining: '9007199254740997' });
    const publicInvoice = async () => (await (await fetch(origin + '/invoices/public/' + source.publicId)).json()).data;
    expect(await publicInvoice()).toMatchObject({ total: '9007199254741001', remaining: '9007199254740997', receipts: [{ amount: 4 }] });
    const targets = await Promise.all([first, second].map(target => review(path, {
      mode: 'move', invoiceId: target.id, expectedVersion: match.version,
    })));
    for (const target of targets) {
      expect(target.view.source).toMatchObject({ currencyMinorUnit: 0, remainingBefore: '9007199254740997', remainingAfter: '9007199254741001' });
      expect(target.view.target).toMatchObject({ currencyMinorUnit: 2, remainingBefore: 100000, remainingAfter: 99600 });
    }
    const results = await Promise.all(targets.map(target => call(path + '/correction', 'POST', target.request)));
    expect(results.map(result => result.status).sort()).toEqual([201, 409]);
    const active = await db.payment.findMany({ where: { invoiceId: { in: [first.id, second.id] } } });
    expect(active).toHaveLength(1);
    expect(active[0].amount).toBe(400n);
    expect(await db.cancelledPayment.count({ where: { invoiceId: source.id, amount: 4n } })).toBe(1);
    expect(await db.auditLog.count({ where: { resourceId: entry.id, action: 'correct' } })).toBe(1);
    expect(await receipt(match.receiptPublicId)).toMatchObject({ status: 'cancelled', currentRemaining: '9007199254741001' });
    expect(await publicInvoice()).toMatchObject({ remaining: '9007199254741001', receipts: [] });
  });

  it('keeps the original receipt number when matching and omits a revoked link on both sides of a correction', async () => {
    const source = await invoice('ACCESS-ORIGIN', 400n, 'paid');
    const target = await invoice('ACCESS-DEST', 400n);
    const payment = await db.payment.create({ data: {
      invoiceId: source.id, method: 'transfer', date, amount: 400n, currencyCode: 'IDR',
      originalReceiptNumber: 'KWT-A1B2C3D4E5F6A7B8', accessRevokedAt: new Date(),
    } });
    await importRows(['2026-12-02,REVOKED-ACCESS,Transfer,400,IDR']);
    const path = '/' + (await getRow('REVOKED-ACCESS')).id;
    expect((await call(path + '/candidates?q=ACCESS-ORIGIN')).body.data).toMatchObject([
      { paymentId: payment.id, receiptNumber: payment.originalReceiptNumber },
    ]);
    const match = (await call(path + '/confirm', 'POST', { invoiceId: source.id, paymentId: payment.id })).body.data;
    expect(match.receiptPublicId).toBeNull();
    const { view, request } = await review(path, { mode: 'move', invoiceId: target.id, expectedVersion: match.version });
    expect(view.source.receiptPublicId).toBeNull();
    const adjusted = (await call(path + '/correction', 'POST', request)).body.data;
    expect(await receipt(adjusted.receiptPublicId)).toMatchObject({ amount: 400 });
    expect((await fetch(origin + '/receipts/public/' + payment.receiptPublicId)).status).toBe(404);
  });

  describe('matching both directions to existing records', () => {
    const day = '2026-02-01';
    const first = new Date('2026-01-31T17:00:00Z');
    async function bankPostings() {
      const selected = await db.openingBalance.upsert({ where: { businessId_currencyCode_kind_accountKey: {
        businessId, currencyCode: 'IDR', kind: 'bank', accountKey: account.toLowerCase(),
      } }, update: {}, create: { businessId, account, accountKey: account.toLowerCase(),
        date: first, currencyCode: 'IDR', currencyMinorUnit: 0, kind: 'bank', amount: 0 } });
      const report = await cashBook(db, businessId, { currencyCode: 'IDR', currencyMinorUnit: 0,
        catalogMinorUnit: 0, assets: { cash: 0 } }, new Date('2026-02-04'));
      return report.accounts.find(a => a.id === selected.id)!.book.entries;
    }
    const last = new Date('2026-02-01T16:59:59.999Z');
    const mapping = {
      columns: { date: 'date', reference: 'reference', description: 'description', amount: 'amount', currency: 'currency' },
      mode: 'signed', dateFormat: 'iso', numberFormat: 'plain', defaultCurrency: 'IDR', includeOutgoing: true,
    };
    async function statement(reference: string, amount: string, currency = 'IDR', bank = account, on = day) {
      const csv = [header, [on, reference, 'Transfer', amount, currency].join(',')].join('\n');
      const imported = await call('/import', 'POST', { account: bank, csv, mapping });
      expect(imported.body.data).toMatchObject({ imported: 1, excluded: 0 });
      const entry = await getRow(reference);
      return { entry, path: '/' + entry.id };
    }
    function expense(description: string, date: Date, amount: bigint, shop = businessId, currencyCode = 'IDR') {
      return db.expense.create({ data: { businessId: shop, categoryType: 'operational', description, date, amount, currencyCode } });
    }

    it('requires explicit debit opt-in, preserves direction across retries and never pays an invoice with a debit', async () => {
      const csv = 'Tanggal;Referensi;Kredit;Debet\n01/02/2026;OUT-SPLIT;;70.000\n01/02/2026;IN-SPLIT;70.000;';
      const defaults = (await call('/columns', 'POST', { csv })).body.data.mapping;
      const file = { account, csv, mapping: { ...defaults, dateFormat: 'dmy', numberFormat: 'id' } };
      for (const includeOutgoing of [undefined, false]) {
        const preview = await call('/preview', 'POST', { ...file, mapping: { ...file.mapping, includeOutgoing } });
        expect(preview.body.data).toMatchObject({ ready: 1, excluded: 1, rows: [{ status: 'outgoing' }, { status: 'new' }] });
      }
      const enabled = { ...file, mapping: { ...file.mapping, includeOutgoing: true } };
      expect((await call('/preview', 'POST', enabled)).body.data).toMatchObject({ ready: 2, excluded: 0, rows: [
        { direction: 'outgoing', amount: 70000, status: 'new' }, { direction: 'incoming', amount: 70000, status: 'new' },
      ] });
      expect((await call('/import', 'POST', enabled)).body.data).toEqual({ imported: 2, duplicates: 0, excluded: 0 });
      expect((await call('/import', 'POST', enabled)).body.data).toEqual({ imported: 0, duplicates: 2, excluded: 0 });
      const conflict = csv.replace('OUT-SPLIT;;70.000', 'OTHER-ROW;;70.000').replace('IN-SPLIT;70.000;', 'IN-SPLIT;;70.000');
      expect((await call('/import', 'POST', { ...enabled, csv: conflict })).status).toBe(409);
      expect(await getRow('OTHER-ROW')).toBeUndefined();
      const entry = await getRow('OUT-SPLIT');
      expect(entry).toMatchObject({ direction: 'outgoing', amount: 70000, status: 'unmatched' });
      expect(await getRow('IN-SPLIT')).toMatchObject({ direction: 'incoming', amount: 70000 });
      const inv = await invoice('BLOCK-OUTGOING', 70000n);
      const path = '/' + entry.id;
      expect((await call(path + '/candidates')).body.data).toEqual([]);
      expect((await call(path + '/confirm', 'POST', { invoiceId: inv.id, expectedVersion: entry.version })).status).toBe(409);
      expect(await db.payment.count({ where: { invoiceId: inv.id } })).toBe(0);
    });

    it('imports a debit-only file after adding its missing reference and rejects an ambiguous direction', async () => {
      const csv = 'date,reference,debit\n2026-02-01,,255.05';
      const fields = { ...mapping, columns: { date: 'date', reference: 'reference', debit: 'debit' }, mode: 'split',
        defaultCurrency: 'USD' };
      const input = { account, csv, mapping: fields };
      expect((await call('/preview', 'POST', input)).body.data).toMatchObject({ ready: 0, excluded: 1, rows: [
        { status: 'noReference', referenceEditable: true, direction: 'outgoing' },
      ] });
      expect((await call('/import', 'POST', { ...input, references: { 2: 'MANUAL-DEBIT' } })).body.data.imported).toBe(1);
      expect(await getRow('MANUAL-DEBIT')).toMatchObject({ amount: 25505, currencyCode: 'USD', direction: 'outgoing' });
      expect((await call('/import', 'POST', { ...input, mapping: { ...fields, includeOutgoing: 'false' } })).status).toBe(400);
      const signed = { account, csv: header + ',direction\n2026-02-01,MARKED,Transfer,10,IDR,DB',
        mapping: { ...mapping, columns: { ...mapping.columns, direction: 'direction' } } };
      expect((await call('/preview', 'POST', signed)).body.data.rows[0]).toMatchObject({ status: 'new', direction: 'outgoing' });
      const invalid = signed.csv.replace(',10,IDR,DB', ',-10,IDR,CR');
      expect((await call('/import', 'POST', { ...signed, csv: invalid })).status).toBe(400);
    });

    it('matches by exact amount, currency and owner within three WIB days and rechecks at confirmation', async () => {
      const { path, entry } = await statement('BANK-EXPENSE', '-15000');
      const start = await expense('Kurir Seruni', first, 15000n);
      const end = await expense('Kurir Anggrek', last, 15000n);
      const wrong = [
        await expense('Sebelum', new Date('2026-01-28T16:59:59.999Z'), 15000n),
        await expense('Sesudah', new Date('2026-02-04T17:00:00Z'), 15000n),
        await expense('Beda jumlah', first, 15001n),
        await expense('Beda mata uang', first, 15000n, businessId, 'USD'),
        await expense('Usaha lain', first, 15000n, otherBusinessId),
      ];
      const request = { expectedVersion: entry.version, kind: 'expense', id: start.id };
      for (const bearer of [staff, admin, otherOwner]) {
        const status = bearer === otherOwner ? 404 : 403;
        expect((await call(path + '/records', 'GET', undefined, bearer)).status).toBe(status);
        expect((await call(path + '/record', 'POST', request, bearer)).status).toBe(status);
      }
      const found = (await call(path + '/records?q=Seruni&page=1&pageSize=20')).body;
      expect(found).toMatchObject({ data: [{ kind: 'expense', id: start.id, date: day, currencyCode: 'IDR',
        currencyMinorUnit: 0, amount: 15000, label: expect.stringContaining('Seruni') }], meta: { page: 1, pageSize: 20, total: 1 } });
      const ids = [];
      for (const page of [1, 2]) {
        const result = (await call(path + '/records?page=' + page + '&pageSize=1')).body;
        expect(result.meta).toEqual({ page, pageSize: 1, total: 2 });
        ids.push(result.data[0].id);
      }
      expect(ids.sort()).toEqual([start.id, end.id].sort());
      for (const { id } of wrong) {
        expect([404, 409]).toContain((await call(path + '/record', 'POST', { ...request, id })).status);
      }
      await db.expense.update({ where: { id: start.id }, data: { amount: 14999n } });
      expect([404, 409]).toContain((await call(path + '/record', 'POST', request)).status);
      expect(await getRow('BANK-EXPENSE')).toMatchObject({ version: entry.version, status: 'unmatched', direction: 'outgoing' });
      expect((await call(path + '/history')).body.data).toEqual([]);
    });

    it('warns about an expense before the bank opening and preserves the January book when linked to February', async () => {
      const account = 'Tanggal Awal';
      const row = await statement('OPENING-DATE', '-17831', 'IDR', account);
      const booked = await expense('Kurir Januari', new Date(first.getTime() - 1), 17831n);
      const bank = await db.openingBalance.create({ data: { businessId, account, accountKey: account.toLowerCase(),
        kind: 'bank', amount: 50000, currencyCode: 'IDR', currencyMinorUnit: 0, date: first } });
      const link = () => call(row.path + '/record', 'POST', { kind: 'expense', id: booked.id, expectedVersion: row.entry.version });
      expect((await call(row.path + '/records')).body.data).toMatchObject([{ id: booked.id, beforeOpening: true }]);
      expect(await link()).toMatchObject({ status: 409, body: { message: 'Tanggal transaksi mendahului saldo awal rekening.' } });
      await db.openingBalance.update({ where: { id: bank.id }, data: { date: new Date('2026-01-31') } });
      expect((await link()).body.data).toMatchObject({ status: 'matched', paymentDate: null });
      const jan = await cashBook(db, businessId, { currencyCode: 'IDR', currencyMinorUnit: 0,
        catalogMinorUnit: 0, assets: { cash: 0 } }, first);
      expect(jan.accounts.find(a => a.id === bank.id)).toMatchObject({
        statement: { count: 0, balance: 50000 }, book: { balance: 32169, entries: [
          { id: booked.id, date: '2026-01-31', linked: true, assignable: false, correctable: false },
        ] },
      });
    });

    it('claims a record once across two rows, audits unlink and prevents stale links and unlinks after a rematch', async () => {
      const target = await expense('Biaya pengiriman', first, 9300n);
      const rows = [await statement('DEBIT-RACE-A', '-9300'), await statement('DEBIT-RACE-B', '-9300')];
      const pending = (await call('?status=unmatched')).body.meta.unmatched;
      const payments = await db.payment.count();
      const requests = rows.map(({ entry }) => ({ kind: 'expense', id: target.id, expectedVersion: entry.version }));
      const results = await Promise.all(rows.map(({ path }, i) => call(path + '/record', 'POST', requests[i])));
      expect(results.map(result => result.status).sort()).toEqual([201, 409]);
      const winner = results.findIndex(result => result.status === 201);
      const { path, entry } = rows[winner];
      const matched = results[winner].body.data;
      expect(matched).toMatchObject({ status: 'matched', recordKind: 'expense', recordId: target.id,
        recordLabel: expect.stringContaining(target.description), invoiceId: null, receiptPublicId: null });
      expect(matched.version).not.toBe(entry.version);
      expect((await call(path + '/record', 'POST', requests[winner])).body.data).toEqual(matched);
      expect((await call(rows[1 - winner].path + '/records')).body.data).toEqual([]);
      expect((await call('?status=unmatched')).body.meta.unmatched).toBe(pending - 1);
      const unlink = { expectedVersion: matched.version, reason: 'Salah memilih baris bank' };
      for (const reason of [' ', 'a'.repeat(501)]) {
        expect((await call(path + '/unlink-record', 'POST', { ...unlink, reason })).status).toBe(400);
      }
      for (const bearer of [staff, admin, otherOwner]) {
        expect((await call(path + '/unlink-record', 'POST', unlink, bearer)).status).toBe(bearer === otherOwner ? 404 : 403);
      }
      const released = (await call(path + '/unlink-record', 'POST', unlink)).body.data;
      expect(released).toMatchObject({ status: 'unmatched', recordKind: null, recordId: null, recordLabel: null });
      expect((await call(path + '/unlink-record', 'POST', unlink)).body.data).toEqual(released);
      expect((await call('?status=unmatched')).body.meta.unmatched).toBe(pending);
      expect((await call(path + '/record', 'POST', requests[winner])).status).toBe(409);
      const history = (await call(path + '/history')).body;
      expect(history.meta.total).toBe(2);
      expect(history.data).toMatchObject([
        { action: 'unlink', sourceRecordLabel: matched.recordLabel, reason: unlink.reason, actorEmail: 'Merchant@example.test' },
        { action: 'match', targetRecordLabel: matched.recordLabel, targetReceiptEffect: null, reason: null },
      ]);
      const again = await call(path + '/record', 'POST', { ...requests[winner], expectedVersion: released.version });
      expect(again.status).toBe(201);
      expect((await call(path + '/unlink-record', 'POST', unlink)).status).toBe(409);
      expect((await call(path + '/history')).body.meta.total).toBe(3);
      expect(await db.expense.findUniqueOrThrow({ where: { id: target.id } })).toEqual(target);
      expect(await db.payment.count()).toBe(payments);
    });

    it('protects a matched expense from changes and deletion until explicitly unlinked', async () => {
      const target = await expense('Asuransi', first, 84000n);
      const { path, entry } = await statement('PROTECT-EXPENSE', '-84000');
      const matched = (await call(path + '/record', 'POST', {
        kind: 'expense', id: target.id, expectedVersion: entry.version,
      })).body.data;
      const mutate = (method: 'PATCH' | 'DELETE') => fetch(origin + '/expenses/' + target.id, {
        method, headers: { Authorization: 'Bearer ' + owner, 'Content-Type': 'application/json' },
        body: method === 'PATCH' ? JSON.stringify({ amount: 10 }) : undefined,
      });
      expect((await mutate('PATCH')).status).toBe(409);
      expect((await mutate('DELETE')).status).toBe(409);
      expect(await db.expense.findUniqueOrThrow({ where: { id: target.id } })).toEqual(target);
      expect((await call(path + '/unlink-record', 'POST', {
        expectedVersion: matched.version, reason: 'Hapus catatan pengeluaran yang salah',
      })).status).toBe(201);
      expect((await mutate('DELETE')).status).toBe(200);
      expect((await call(path + '/history')).body.data).toMatchObject([
        { action: 'unlink', sourceRecordLabel: matched.recordLabel }, { action: 'match', targetRecordLabel: matched.recordLabel },
      ]);
    });

    it('ranks paid transfers within three WIB days and links them in a closed period without a new cash entry', async () => {
      const paid = await invoice('WIB-PAID-START', 8750n, 'paid');
      const tomorrow = await invoice('WIB-PAID-NEXT', 8750n, 'paid');
      const open = await invoice('WIB-UNPAID', 8750n);
      await db.invoice.updateMany({ where: { id: { in: [paid.id, tomorrow.id, open.id] } }, data: { issueDate: first } });
      const transfer = (invoiceId: string, date: Date) => db.payment.create({ data: {
        invoiceId, date, currencyCode: 'IDR', amount: 8750n, method: 'transfer',
      } });
      const previous = await transfer(paid.id, first);
      const nearby = await transfer(tomorrow.id, new Date(last.getTime() + 1));
      const at = async (label: string, iso: string) => {
        const inv = await invoice('WIB-PAID-' + label, 8750n, 'paid');
        return transfer(inv.id, new Date(iso));
      };
      const earlier = await at('A', '2026-01-28T17:00:00Z');
      const later = await at('B', '2026-02-04T16:59:59.999Z');
      const before = await at('C', '2026-01-28T16:59:59.999Z');
      const after = await at('D', '2026-02-04T17:00:00Z');
      const { path, entry } = await statement('WIB-TRANSFER', '8750');
      await db.business.update({ where: { id: businessId }, data: { closedThrough: '2026-02' } });
      try {
        expect((await call(path + '/candidates?q=WIB-PAID')).body.data).toMatchObject([
          { id: paid.id, kind: 'payment', paymentId: previous.id, paymentDate: '2026-02-01' },
          { id: tomorrow.id, kind: 'payment', paymentId: nearby.id, paymentDate: '2026-02-02' },
          { id: earlier.invoiceId, kind: 'payment', paymentId: earlier.id, paymentDate: '2026-01-29' },
          { id: later.invoiceId, kind: 'payment', paymentId: later.id, paymentDate: '2026-02-04' },
        ]);
        const confirm = (invoiceId: string, paymentId?: string) => call(path + '/confirm', 'POST', { invoiceId, paymentId });
        for (const outside of [before, after]) expect((await confirm(outside.invoiceId, outside.id)).status).toBe(409);
        expect((await confirm(open.id)).status).toBe(409);
        const matched = (await confirm(paid.id, previous.id)).body.data;
        expect(matched).toMatchObject({ status: 'matched', createdPayment: false, receiptPublicId: previous.receiptPublicId });
        const unlink = await review(path, { mode: 'unlink', expectedVersion: matched.version });
        expect((await call(path + '/correction', 'POST', unlink.request)).body.data.status).toBe('unmatched');
        expect(await db.payment.count({ where: { invoiceId: open.id } })).toBe(0);
        expect(await db.payment.findUniqueOrThrow({ where: { id: previous.id } })).toEqual(previous);
        // Allow an explicit cross-date match but never move tomorrow's money to the statement day.
        const unlinked = await getRow('WIB-TRANSFER');
        const linked = (await call(path + '/confirm', 'POST', { invoiceId: tomorrow.id, paymentId: nearby.id,
          expectedVersion: unlinked.version })).body.data;
        expect(linked).toMatchObject({ id: entry.id, createdPayment: false, receiptPublicId: nearby.receiptPublicId });
        expect((await call(path + '/correction/preview', 'POST', {
          mode: 'move', invoiceId: open.id, expectedVersion: linked.version,
        })).status).toBe(409);
        const release = await review(path, { mode: 'unlink', expectedVersion: linked.version });
        expect((await call(path + '/correction', 'POST', release.request)).body.data.status).toBe('unmatched');
        expect(await db.payment.findUniqueOrThrow({ where: { id: nearby.id } })).toEqual(nearby);
      } finally {
        await db.business.update({ where: { id: businessId }, data: { closedThrough: null } });
      }
    });

    it('matches only additional money transferred on a sales return correction, never the replacement total', async () => {
      const issued = await invoice('REFUND-DELTA', 300000n, 'paid');
      const revise = async (ref: string, before: number, after: number) => {
        const create = (returnNumber: string, refundAmount: number, replacementId?: string) => db.salesReturn.create({ data: {
          businessId, invoiceId: issued.id, publicId: 'proof-' + returnNumber, requestId: returnNumber, payloadHash: 'test',
          returnNumber, reason: 'Retur', actorId: 'owner', currencyCode: 'IDR', total: refundAmount, creditAmount: 0,
          refundAmount, remainingAfter: 0, refundMethod: 'transfer', replacementId,
          createdAt: replacementId ? new Date('2026-01-28T16:59:59.999Z') : last, reversedAt: replacementId ? last : null,
        } });
        const replacement = await create(ref, after);
        await create(ref + '-OLD', before, replacement.id);
        return replacement;
      };
      const increased = await revise('RT-MORE', 100000, 150000);
      await revise('RT-LESS', 200000, 150000);
      await revise('RT-SAME', 150000, 150000);
      const full = await statement('DELTA-FULL', '-150000');
      expect((await call(full.path + '/records')).body.data).toEqual([]);
      const delta = await statement('DELTA-ONLY', '-50000');
      expect((await call(delta.path + '/records')).body.data).toMatchObject([{
        kind: 'customerRefund', id: increased.id, amount: 50000,
      }]);
      const match = (row: typeof full) => call(row.path + '/record', 'POST',
        { kind: 'customerRefund', id: increased.id, expectedVersion: row.entry.version });
      expect((await match(full)).status).toBe(409);
      expect((await match(delta)).body.data.status).toBe('matched');
      expect((await bankPostings()).find(p => p.id === increased.id)?.amount).toBe(-50000);
    });

    it('matches the remaining portions of revised refunds once, using each original account and WIB date', async () => {
      const issued = await invoice('REFUND-PARTS', 400000n, 'paid');
      const bank = (name: string) => db.openingBalance.create({ data: { businessId, account: name,
        accountKey: name.toLowerCase(), kind: 'bank', date: first, currencyCode: 'IDR', currencyMinorUnit: 0, amount: 200000 } });
      const a = await bank('BANK-A'), b = await bank('BANK-B');
      const later = new Date(last.getTime() + 1);
      const refund = (returnNumber: string, refundAmount: number, createdAt: Date, cashAccountId?: string, replacementId?: string) =>
        db.salesReturn.create({ data: {
          businessId, invoiceId: issued.id, publicId: 'proof-' + returnNumber, requestId: returnNumber, payloadHash: 'test',
          returnNumber, reason: 'Retur', actorId: 'owner', currencyCode: 'IDR', total: refundAmount, creditAmount: 0,
          refundAmount, remainingAfter: 0, refundMethod: 'transfer', cashAccountId, createdAt, replacementId,
          reversedAt: replacementId ? later : null,
        } });
      const lower = await refund('RT-PART-3', 130000, later);
      const more = await refund('RT-PART-2', 150000, later, b.id, lower.id);
      const initial = await refund('RT-PART-1', 100000, last, a.id, more.id);
      const nextDay = '2026-02-02';
      const rows = await Promise.all([
        statement('PART-A', '-100000', 'IDR', a.account),
        statement('PART-B', '-30000', 'IDR', b.account, nextDay),
        statement('PART-OTHER', '-100000', 'IDR', b.account),
        statement('PART-STALE', '-50000', 'IDR', b.account, nextDay),
        statement('PART-DATE', '-100000', 'IDR', a.account, nextDay),
        statement('PART-TWICE', '-100000', 'IDR', a.account),
      ]);
      for (const row of rows.slice(2, 4)) expect((await call(row.path + '/records')).body.data).toEqual([]);
      expect((await call(rows[4].path + '/records')).body.data).toMatchObject([
        { kind: 'customerRefund', id: initial.id, amount: 100000, date: day },
      ]);
      for (const [row, id, amount] of [[rows[0], initial.id, 100000], [rows[1], more.id, 30000]] as const) {
        expect((await call(row.path + '/records')).body.data).toMatchObject([{ kind: 'customerRefund', id, amount }]);
        const request = { kind: 'customerRefund', id, expectedVersion: row.entry.version };
        expect((await call(row.path + '/record', 'POST', request)).body.data.status).toBe('matched');
        expect((await call(row.path + '/record', 'POST', request)).body.data.status).toBe('matched');
      }
      expect((await call(rows[5].path + '/records')).body.data).toEqual([]);
      const report = await cashBook(db, businessId, { currencyCode: 'IDR', currencyMinorUnit: 0,
        catalogMinorUnit: 0, assets: { cash: 0 } }, new Date('2026-02-04'));
      expect(report.accounts.find(r => r.id === a.id)?.book).toMatchObject({ balance: 100000, entries: [
        { id: initial.id, linked: true, correctable: false },
      ] });
      expect(report.accounts.find(r => r.id === b.id)?.book.balance).toBe(170000);
    });

    it('links only unreversed customer bank refunds and converts historical invoice precision exactly', async () => {
      const issued = await invoice('CUSTOMER-REFUND-USD', 90n, 'paid', 'USD');
      await db.invoice.update({ where: { id: issued.id }, data: { currencyMinorUnit: 0 } });
      const refund = (returnNumber: string, refundMethod: string, reversedAt?: Date) => db.salesReturn.create({ data: {
        businessId, invoiceId: issued.id, publicId: 'public-' + returnNumber, requestId: returnNumber, payloadHash: 'test',
        returnNumber, reason: 'Pengembalian', actorId: 'owner', currencyCode: 'USD', total: 12n, creditAmount: 0n,
        refundAmount: 12n, remainingAfter: 0n, refundMethod, createdAt: last, reversedAt,
      } });
      const transfer = await refund('RT-TRANSFER', 'transfer');
      const cash = await refund('RT-CASH', 'cash');
      const cancelled = await refund('RT-CANCELLED', 'transfer', new Date('2026-02-02'));
      const { path, entry } = await statement('REFUND-EXACT', '-12.00', 'USD');
      const request = { kind: 'customerRefund', id: transfer.id, expectedVersion: entry.version };
      expect((await call(path + '/records')).body.data).toMatchObject([{
        kind: request.kind, id: transfer.id, date: day, amount: 12, currencyCode: 'USD', currencyMinorUnit: 0,
      }]);
      for (const record of [cash, cancelled]) {
        expect([404, 409]).toContain((await call(path + '/record', 'POST', { ...request, id: record.id })).status);
      }
      for (const [ref, amount] of [['BAD-ROUND', '-12.01'], ['BAD-SIGN', '12.00']]) {
        const other = await statement(ref, amount, 'USD');
        expect((await call(other.path + '/records')).body.data).toEqual([]);
        const forged = { ...request, expectedVersion: other.entry.version };
        expect([404, 409]).toContain((await call(other.path + '/record', 'POST', forged)).status);
      }
      expect((await call(path + '/record', 'POST', request)).body.data).toMatchObject({
        status: 'matched', amount: 1200, currencyMinorUnit: 2, recordId: transfer.id,
        recordKind: 'customerRefund', invoiceId: null, receiptPublicId: null,
      });
      expect(await db.salesReturn.findUniqueOrThrow({ where: { id: transfer.id } })).toEqual(transfer);
    });

    it('uses corrected installments and supplier bank refunds on their original WIB dates without reposting money', async () => {
      const purchases = new PurchaseOrdersService(db);
      const { id } = await purchases.create(businessId, {
        vendorName: 'Pemasok Sinar', orderDate: '2026-01-01', paymentTerms: 'credit', dueDate: '2026-03-01',
        items: [{ description: 'Bahan', qty: 10, unitPrice: 50 }],
      });
      await purchases.receiveStock(businessId, id);
      const clock = jest.spyOn(Date, 'now').mockReturnValue(last.getTime());
      const next = '2026-02-02';
      try {
        const paid = await purchases.paySupplier(businessId, id, {
          requestId: crypto.randomUUID(), expectedRemainingAmount: 500, amount: 500, date: day,
        });
        const line = paid.history[0].items[0];
        const returned = await purchases.returnPurchase(businessId, id, Number(line.id), {
          mode: 'refund', qty: 4, requestId: crypto.randomUUID(), expectedVersion: line.returnVersion, reason: 'Rusak',
        });
        const claim = returned.returns[0];
        const transfer = await purchases.settleReturn(businessId, id, claim.id, {
          requestId: crypto.randomUUID(), date: day, refundMethod: 'transfer', amount: 100, expectedVersion: claim.settlementVersion,
        });
        const part = transfer.returns[0].settlements[0];
        const cash = await purchases.settleReturn(businessId, id, claim.id, {
          requestId: crypto.randomUUID(), date: day, refundMethod: 'cash', amount: 70,
          expectedVersion: transfer.returns[0].settlementVersion,
        });
        clock.mockReturnValue(Date.parse(next));
        await purchases.correctReturnSettlement(businessId, id, claim.id, part.id, {
          requestId: crypto.randomUUID(), date: next, actualAmount: 70, reason: 'Koreksi dana diterima',
          expectedVersion: cash.returns[0].settlementVersion,
        });
        await purchases.correctSupplierPayment(businessId, id, paid.payments[0].id, {
          requestId: crypto.randomUUID(), expectedRevision: 0, expectedRemainingAmount: 0,
          actualAmount: 450, date: next, reason: 'Koreksi uang keluar',
        });
      } finally { clock.mockRestore(); }
      const transactions = () => db.supplierPayment.findMany({ where: { purchaseOrderId: id }, orderBy: { id: 'asc' } });
      const before = await transactions();
      const installment = before.find(row => row.kind === 'installment')!;
      const transfer = before.find(row => row.kind === 'supplier_refund' && row.amount === -100n)!;
      const cash = before.find(row => row.kind === 'supplier_refund' && row.amount === -70n)!;
      const outgoing = await statement('SUPPLIER-OUT', '-450');
      const incoming = await statement('SUPPLIER-IN', '70');
      for (const [ref, amount] of [['ORIGINAL-OUT', '-500'], ['ORIGINAL-IN', '100']]) {
        const original = await statement(ref, amount);
        expect((await call(original.path + '/records')).body.data).toEqual([]);
      }
      expect([404, 409]).toContain((await call(incoming.path + '/record', 'POST', {
        expectedVersion: incoming.entry.version, kind: 'supplierRefund', id: cash.id,
      })).status);
      for (const [row, kind, record, amount] of [
        [outgoing, 'supplierPayment', installment, 450], [incoming, 'supplierRefund', transfer, 70],
      ] as const) {
        expect((await call(row.path + '/records')).body.data).toMatchObject([{
          kind, id: record.id, date: day, amount, currencyCode: 'IDR', currencyMinorUnit: 0,
        }]);
        const linked = await call(row.path + '/record', 'POST', { kind, id: record.id, expectedVersion: row.entry.version });
        expect(linked.body.data).toMatchObject({ status: 'matched', recordKind: kind, recordId: record.id,
          invoiceId: null, receiptPublicId: null });
      }
      const inv = await invoice('NO-DOUBLE-BOOKING', 70n);
      const postings = (await bankPostings()).filter(p => before.some(t => t.id === p.id));
      expect(postings.map(p => Number(p.amount)).sort((a, b) => a - b)).toEqual([-500, -30, 50, 100]);
      expect((await call(incoming.path + '/confirm', 'POST', { invoiceId: inv.id })).status).toBe(409);
      expect(await db.payment.count({ where: { invoiceId: inv.id } })).toBe(0);
      const current = await purchases.findOne(businessId, id);
      const claim = current.returns[0];
      const part = claim.settlements.find(row => row.refundMethod === 'transfer')!;
      await expect(purchases.correctReturnSettlement(businessId, id, claim.id, part.id, {
        requestId: crypto.randomUUID(), date: next, actualAmount: 50, reason: 'Nominal penerimaan berbeda',
        expectedVersion: claim.settlementVersion,
      })).rejects.toMatchObject({ status: 409 });
      await expect(purchases.correctSupplierPayment(businessId, id, installment.id, {
        requestId: crypto.randomUUID(), expectedRevision: 1, expectedRemainingAmount: 50,
        actualAmount: 440, date: next, reason: 'Nominal pembayaran berbeda',
      })).rejects.toMatchObject({ status: 409 });
      expect(await transactions()).toEqual(before);
    });
  });

  it('previews an excess only on request, saves the full transfer once, and protects the balance on a move', async () => {
    const inv = await invoice('MORE-SOURCE', 1000000n);
    const smaller = await invoice('MORE-SMALL', 800000n);
    const target = await invoice('MORE-TARGET', 1500000n);
    await importRows(['2026-12-02,MORE-REF,Transfer MORE-SOURCE,1400000,IDR']);
    const row = await getRow('MORE-REF');
    const path = '/' + row.id;
    const find = path + '/candidates?q=MORE-SOURCE';
    expect((await call(find)).body.data).toEqual([]);
    const lookup = find + '&includeExcess=true';
    expect((await call(lookup, 'GET', undefined, staff)).status).toBe(403);
    expect((await call(lookup, 'GET', undefined, otherOwner)).status).toBe(404);
    const [candidate] = (await call(lookup)).body.data;
    expect(candidate).toMatchObject({ id: inv.id, remaining: 1000000, excess: 400000, reviewVersion: expect.any(String) });
    const input = { invoiceId: inv.id, expectedVersion: row.version, saveExcess: true,
      expectedRemaining: candidate.remaining, reviewVersion: candidate.reviewVersion };
    const confirm = (changes: object = {}) => call(path + '/confirm', 'POST', { ...input, ...changes });
    expect((await call(path + '/confirm', 'POST', { invoiceId: inv.id })).status).toBe(409);
    for (const patch of [{ saveExcess: 'true' }, { saveExcess: false }, { reviewVersion: undefined },
      { paymentId: 'old' }, { expectedRemaining: '1000000' }, { expectedVersion: undefined }]) {
      expect((await confirm(patch)).status).toBe(400);
    }
    expect((await confirm({ invoiceId: smaller.id })).status).toBe(409);
    expect((await confirm({ expectedRemaining: 1 })).status).toBe(409);
    expect(await db.payment.count({ where: { invoiceId: inv.id } })).toBe(0);
    const [first, retry] = await Promise.all([confirm(), confirm()]);
    expect(first.status).toBe(201);
    expect(retry).toEqual(first);
    expect((await confirm({ reviewVersion: '0'.repeat(64) })).status).toBe(409);
    const matched = first.body.data;
    expect(await db.payment.findMany({ where: { invoiceId: inv.id } })).toMatchObject([
      { amount: 1400000n, receiptRemainingAfter: 0n, receiptExcessAmount: 400000n },
    ]);
    expect(await receipt(matched.receiptPublicId)).toMatchObject({ amount: 1400000, currentRemaining: 0 });
    const payments = app.get(PaymentsService);
    expect(await payments.getSummary(businessId, inv.id)).toMatchObject({ overpaid: 400000, remaining: 0 });
    const move = { mode: 'move', expectedVersion: matched.version, invoiceId: target.id };
    expect((await call(path + '/candidates?q=MORE-SMALL&correction=move')).body.data).toEqual([]);
    expect((await call(path + '/candidates?q=MORE-SMALL&correction=move&includeExcess=true')).body.data)
      .toMatchObject([{ id: smaller.id, excess: 600000 }]);
    expect((await call(path + '/correction/preview', 'POST', { ...move, invoiceId: smaller.id })).status).toBe(409);
    const checked = await review(path, move);
    expect(checked.view.source).toMatchObject({ remainingBefore: 0, remainingAfter: 1000000, excessBefore: 400000, excessAfter: 0 });
    await db.customerBalanceUse.create({ data: { businessId, sourceInvoiceId: inv.id, kind: 'refund', amount: 100000,
      currencyCode: 'IDR', date, requestId: crypto.randomUUID(), payloadHash: 'test', reason: 'Refund', actorName: 'Owner', method: 'cash' } });
    expect((await call(path + '/correction', 'POST', checked.request)).status).toBe(409);
    expect(await getRow('MORE-REF')).toEqual(matched);
    expect(await payments.getSummary(businessId, inv.id)).toMatchObject({ overpaid: 300000, remaining: 0 });
    expect(await db.payment.count({ where: { invoiceId: target.id } })).toBe(0);
  });

  it('moves an incoming payment onto a smaller debt with reviewed credit and just one active receipt', async () => {
    const from = await invoice('MOVE-LARGE', 1500000n);
    const target = await invoice('MOVE-LESS', 1000000n);
    const { path, matched } = await bankEntry('MOVE-CREDIT', from.id, undefined, 1400000);
    const move = { mode: 'move', expectedVersion: matched.version, invoiceId: target.id, saveExcess: true, expectedRemaining: 1000000 };
    for (const patch of [{ saveExcess: 'true' }, { expectedRemaining: undefined }, { paymentId: 'other' }, { expectedRemaining: 1 }]) {
      expect([400,409]).toContain((await call(path + '/correction/preview', 'POST', { ...move, ...patch })).status);
    }
    const checked = await review(path, move);
    expect(checked.view).toMatchObject({
      source: { remainingAfter: 1500000, receiptEffect: 'cancel' },
      target: { remainingBefore: 1000000, remainingAfter: 0, excessAfter: 400000, customerName: 'Buyer MOVE-LESS' },
    });
    const commit = () => call(path + '/correction', 'POST', checked.request);
    await db.invoice.update({ where: { id: target.id }, data: { total: 900000n } });
    expect((await commit()).status).toBe(409);
    expect((await getRow('MOVE-CREDIT')).receiptPublicId).toBe(matched.receiptPublicId);
    await db.invoice.update({ where: { id: target.id }, data: { total: 1000000n } });
    const posted = await commit();
    expect(posted.status).toBe(201);
    expect((await commit()).body).toEqual(posted.body);
    expect((await receipt(matched.receiptPublicId)).status).toBe('cancelled');
    expect(await receipt(posted.body.data.receiptPublicId)).toMatchObject({ amount: 1400000, excessAmount: 400000, currentRemaining: 0 });
    expect(await db.payment.findMany({ where: { invoiceId: { in: [from.id, target.id] } } }))
      .toMatchObject([{ invoiceId: target.id, amount: 1400000n, receiptExcessAmount: 400000n }]);
    expect((await call(path + '/correction', 'POST', { ...checked.request, saveExcess: false, expectedRemaining: undefined })).status).toBe(409);
  });

  it('rechecks previewed balances and invoice units, and links an existing transfer instead of creating a second receipt', async () => {
    const inv = await invoice('WHOLE-EXCESS', 12n, 'sent', 'USD');
    await db.invoice.update({ where: { id: inv.id }, data: { currencyMinorUnit: 0 } });
    await importRows(['2026-12-02,MORE-USD,Transfer,15.00,USD', '2026-12-02,MORE-CENTS,Transfer,15.01,USD']);
    const row = await getRow('MORE-USD');
    const query = '/candidates?q=WHOLE-EXCESS&includeExcess=true';
    expect((await call('/' + (await getRow('MORE-CENTS')).id + query)).body.data).toEqual([]);
    const path = '/' + row.id;
    const [candidate] = (await call(path + query)).body.data;
    expect(candidate).toMatchObject({ remaining: 12, excess: 3, currencyMinorUnit: 0 });
    const input = { invoiceId: inv.id, expectedVersion: row.version, saveExcess: true,
      expectedRemaining: 12, reviewVersion: candidate.reviewVersion };
    await db.payment.create({ data: { invoiceId: inv.id, currencyCode: 'USD', date, method: 'cash', amount: 2 } });
    expect((await call(path + '/confirm', 'POST', input)).status).toBe(409);
    const existing = await app.get(PaymentsService).create(businessId, inv.id, {
      date: date.toISOString(), amount: 15, method: 'transfer', idempotencyKey: crypto.randomUUID(),
      saveExcess: true, expectedRemaining: 10,
    });
    expect((await call(path + query)).body.data).toMatchObject([{ kind: 'payment', paymentId: existing.id }]);
    expect((await call(path + '/confirm', 'POST', input)).status).toBe(409);
    const link = await call(path + '/confirm', 'POST', { invoiceId: inv.id, paymentId: existing.id });
    expect(link.body.data).toMatchObject({ createdPayment: false, receiptPublicId: existing.receiptPublicId });
    expect(await db.payment.count({ where: { invoiceId: inv.id } })).toBe(2);
  });
});
