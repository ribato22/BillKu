import { INestApplication } from '@nestjs/common';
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
    const module = await Test.createTestingModule({ imports: [PrismaModule, PaymentsModule],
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
});
