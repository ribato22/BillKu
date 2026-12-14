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
import { PdfModule } from '../pdf/pdf.module';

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
    const module = await Test.createTestingModule({ imports: [PrismaModule, PaymentsModule, PdfModule, InvoicesModule],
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
    expect((await importRows([row],'BRI')).body.data.imported).toBe(1);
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
});
