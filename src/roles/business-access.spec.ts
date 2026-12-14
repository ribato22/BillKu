import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthGuard } from '@nestjs/passport';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { GoogleBackupGuard } from '../cloud-backup/google-backup.guard';
import { InvoicesController } from '../invoices/invoices.controller';
import { ReceivablesController } from '../receivables/receivables.controller';
import { CustomersController } from '../customers/customers.controller';
import { ProductsController } from '../products/products.controller';
import { PaymentsController } from '../payments/payments.controller';
import { EmailConfigController } from '../email/email-config.controller';
import { PaymentGatewayController } from '../payment-gateway/payment-gateway.controller';
import { BusinessController } from '../business/business.controller';
import { BusinessService } from '../business/business.service';
import { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { IS_PUBLIC_KEY } from '../auth/decorators/public.decorator';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

jest.mock('../whatsapp/whatsapp.service', () => ({ WhatsAppService: jest.fn() }));
jest.mock('../whatsapp/adapters/baileys.adapter', () => ({ BaileysAdapter: jest.fn() }));

describe('active business role access', () => {
  const guard = new JwtAuthGuard(new Reflector());
  const authenticate = AuthGuard('jwt').prototype;
  beforeEach(() => jest.spyOn(authenticate, 'canActivate').mockResolvedValue(true));
  afterEach(() => jest.restoreAllMocks());

  const invoke = async (role: string | undefined, controller: Function, handler: Function) => {
    const context = {
      getHandler: () => handler, getClass: () => controller,
      switchToHttp: () => ({ getRequest: () => ({ user: { userId: 'active', businessId: 'shop', role } }) }),
    } as unknown as ExecutionContext;
    return guard.canActivate(context);
  };

  it.each(['admin', 'staff'])('%s can read the archive and per-invoice payment balance', async role => {
    await expect(invoke(role, InvoicesController, InvoicesController.prototype.findAll)).resolves.toBe(true);
    await expect(invoke(role, InvoicesController, InvoicesController.prototype.findOne)).resolves.toBe(true);
    await expect(invoke(role, PaymentsController, PaymentsController.prototype.getSummary)).resolves.toBe(true);
  });

  it.each(['admin', 'staff', undefined])('%s cannot record payments, issue invoices or access sender configuration', async role => {
    for (const [controller, method] of [
      [PaymentsController, PaymentsController.prototype.create],
      [PaymentsController, PaymentsController.prototype.cancel],
      [PaymentsController, PaymentsController.prototype.remove],
      [InvoicesController, InvoicesController.prototype.updateStatus],
      [InvoicesController, InvoicesController.prototype.margin],
      [ReceivablesController, ReceivablesController.prototype.getAging],
      [EmailConfigController, EmailConfigController.prototype.getConfig],
      [PaymentGatewayController, PaymentGatewayController.prototype.getConfigs],
    ]) {
      await expect(invoke(role, controller, method)).rejects.toMatchObject({ status: 403 });
    }
  });

  it('allows admin to edit catalog records and reserves removals for owners', async () => {
    await expect(invoke('admin', CustomersController, CustomersController.prototype.update)).resolves.toBe(true);
    await expect(invoke('staff', ProductsController, ProductsController.prototype.update)).rejects.toMatchObject({ status: 403 });
    await expect(invoke('admin', CustomersController, CustomersController.prototype.remove)).rejects.toMatchObject({ status: 403 });
    await expect(invoke('owner', CustomersController, CustomersController.prototype.remove)).resolves.toBe(true);
  });

  it('withholds acquisition costs from catalog reads and admin writes, including explicit removal', async () => {
    const product = { id: 'product', name: 'Lamp', price: 1200, unitCost: 750, unitCostCurrencyCode: 'USD', stockValue: '1500' };
    const service = {
      findOne: jest.fn().mockResolvedValue(product), findAll: jest.fn().mockResolvedValue({ data: [product], meta: { total: 1 } }),
      update: jest.fn().mockResolvedValue(product), create: jest.fn().mockResolvedValue(product),
    };
    const audit = { log: jest.fn() };
    const catalog = new ProductsController(service as never, audit as never);
    const account = { businessId: 'shop', userId: 'member', email: 'member@example.test' };
    for (const role of ['staff', 'admin'] as const) {
      const member = { ...account, role };
      expect((await catalog.findAll(member)).data).toEqual([{ id: 'product', name: 'Lamp', price: 1200 }]);
      expect((await catalog.findOne(member, product.id)).data).not.toHaveProperty('unitCostCurrencyCode');
      await expect(catalog.update(member, product.id, { unitCost: null })).rejects.toMatchObject({ status: 403 });
      await expect(catalog.create(member, { name: 'Test', price: 2, unitCost: 0 })).rejects.toMatchObject({ status: 403 });
    }
    expect(service.update).not.toHaveBeenCalled();
    expect(service.create).not.toHaveBeenCalled();
    const admin = { ...account, role: 'admin' as const };
    expect((await catalog.update(admin, product.id, { price: 1200 })).data).not.toHaveProperty('unitCost');
    expect(service.update).toHaveBeenCalledWith('shop', 'product', { price: 1200 }, admin.userId);
    expect((await catalog.create(admin, { name: 'Lamp', price: 1200 })).data).not.toHaveProperty('unitCost');
    expect((await catalog.findOne({ ...account, role: 'owner' }, product.id)).data).toEqual(product);
  });

  it('returns the minimal active business profile to staff instead of owner settings', async () => {
    const profile = { id: 'shop', name: 'Toko', defaultCurrencyCode: 'IDR', defaultCurrency: null, logoUrl: null };
    const service = {
      getMemberProfile: jest.fn().mockResolvedValue(profile),
      findOne: jest.fn().mockResolvedValue({ ...profile, taxId: 'owner-only' }),
    };
    const controller = new BusinessController(service as unknown as BusinessService);
    const account = { userId: 'active', email: 'staff@example.test', businessId: 'shop' };
    expect(await controller.getBusiness({ ...account, role: 'staff' })).toEqual({ data: profile });
    expect(service.getMemberProfile).toHaveBeenCalledWith('shop');
    expect(service.findOne).not.toHaveBeenCalled();
    expect((await controller.getBusiness({ ...account, role: 'owner' })).data).toHaveProperty('taxId');
  });
});

it('requires an authentication guard on each tenant HTTP handler', () => {
  const source = join(__dirname, '..');
  const controllers = readdirSync(source, { recursive: true, encoding: 'utf8' })
    .filter(file => file.endsWith('.controller.ts'));
  const publicGatewayHandlers = new Set([
    'WebhookController.midtransWebhook', 'WebhookController.xenditWebhook', 'WebhookController.dokuWebhook',
    'PublicPaymentController.getPaymentDetails',
  ]);
  const unguarded: string[] = [];
  for (const path of controllers) {
    for (const controller of Object.values(require(join(source, path)))) {
      if (typeof controller !== 'function' || !Reflect.hasMetadata(PATH_METADATA, controller)) continue;
      for (const name of Object.getOwnPropertyNames(controller.prototype)) {
        const handler = controller.prototype[name];
        if (typeof handler !== 'function' || !Reflect.hasMetadata(METHOD_METADATA, handler)) continue;
        const route = controller.name + '.' + name;
        if (publicGatewayHandlers.has(route) || Reflect.getMetadata(IS_PUBLIC_KEY, handler)) continue;
        const guards = [...(Reflect.getMetadata(GUARDS_METADATA, controller) ?? []), ...(Reflect.getMetadata(GUARDS_METADATA, handler) ?? [])];
        const requiredGuard = route === 'CloudBackupController.backup' ? GoogleBackupGuard : JwtAuthGuard;
        if (!guards.includes(requiredGuard)) unguarded.push(route);
      }
    }
  }
  expect(unguarded).toEqual([]);
});
