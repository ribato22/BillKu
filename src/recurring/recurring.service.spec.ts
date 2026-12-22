import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { InvoicesService } from '../invoices/invoices.service';
import { RecurringService } from './recurring.service';
import { AuditService } from '../audit/audit.service';

describe('recurring invoice ownership', () => {
  const businessId = 'example-business';
  const scope = {
    businessId, customer: { businessId, deletedAt: null },
    items: { every: { OR: [{ productId: null }, { product: { is: { businessId } } }] } },
  };
  const template = { id: 'template', customerId: 'customer', items: [] };
  const input = {
    customerId: 'customer', frequency: 'monthly' as const, nextDueDate: '2027-02-01',
    items: [{ description: 'Barang', productId: 'product', unitPrice: 12 }, { description: 'Jasa', unitPrice: 7 }],
  };
  const repository = { create: jest.fn(), findMany: jest.fn(), findFirst: jest.fn(), update: jest.fn() };
  const invoiceCreate = jest.fn();
  const service = new RecurringService(
    { recurringInvoice: repository,
      $transaction<T>(work: (client: unknown) => Promise<T>) { return work(this); },
      business: { findUniqueOrThrow: async () => ({ defaultCurrencyCode: "USD" }) },
      currency: { findUnique: async ({ where }: { where: { code: string } }) => where.code === "USD" ? { code: "USD" } : null },
    } as unknown as PrismaService,
    { createWithinTransaction: invoiceCreate } as unknown as InvoicesService,
    {} as AuditService,
  );
  const missing = new Prisma.PrismaClientKnownRequestError('Missing record', { code: 'P2025', clientVersion: 'test' });

  beforeEach(() => jest.resetAllMocks());

  it('connects only active catalog records to the authenticated business in the same write', async () => {
    repository.create.mockResolvedValue(template);
    await service.create(businessId, input);
    const data = repository.create.mock.calls[0][0].data;
    expect(data.currencyCode).toBe("USD");
    expect(data.customer.connect).toEqual({ businessId, id: 'customer', deletedAt: null });
    expect(data.items.create[0].product.connect).toEqual({ businessId, id: 'product', archivedAt: null });
    expect(data.items.create[1].product).toBeUndefined();
  });

  it('gives a generic validation error when a requested relation cannot be connected', async () => {
    repository.create.mockRejectedValue(missing);
    await expect(service.create(businessId, input)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('checks the customer and every optional product before returning or changing an existing template', async () => {
    repository.findMany.mockResolvedValue([]);
    repository.findFirst.mockResolvedValue(template);
    repository.update.mockResolvedValue(template);
    await service.list(businessId);
    await service.findOne(template.id, businessId);
    await service.update(template.id, businessId, { isActive: true });
    await service.delete(template.id, businessId);
    expect(repository.findMany.mock.calls[0][0].where).toEqual(scope);
    expect(repository.findFirst.mock.calls[0][0].where).toEqual({ id: template.id, ...scope });
    for (const [query] of repository.update.mock.calls) expect(query.where).toEqual({ id: template.id, ...scope });
  });

  it('skips generation for a template outside the validated scope including cron', async () => {
    repository.findMany.mockResolvedValue([{ id: template.id, businessId }]);
    repository.findFirst.mockResolvedValue(null);
    await expect(service.generateInvoice(template.id, businessId)).rejects.toBeInstanceOf(NotFoundException);
    expect(await service.processAllDue()).toEqual([expect.objectContaining({ status: 'error' })]);
    expect(repository.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: template.id, ...scope } }));
    expect(invoiceCreate).not.toHaveBeenCalled();
    expect(repository.update).not.toHaveBeenCalled();
  });
});
