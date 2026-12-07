import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { ConfirmDeliveryNoteDto, CreateDeliveryNoteDto } from './dto';
import { jakartaDateKey } from '../common/jakarta-calendar';

function owned(businessId: string) {
  return { businessId, invoice: { businessId, customer: { businessId } } };
}
const contents = { invoice: { select: { id: true, invoiceNumber: true } }, items: { orderBy: { id: 'asc' as const } } };

@Injectable()
export class DeliveryNotesService {
  constructor(private prisma: PrismaService, private audit: AuditService) {}

  async findAll(businessId: string) {
    return this.prisma.deliveryNote.findMany({ where: owned(businessId), include: contents, orderBy: { createdAt: 'desc' } });
  }

  async findOne(businessId: string, id: string) {
    const note = await this.prisma.deliveryNote.findFirst({
      where: { id, ...owned(businessId) }, include: { invoice: { include: { customer: { select: { name: true } } } }, items: true },
    });
    if (!note) throw new NotFoundException('Surat jalan tidak ditemukan.');
    return note;
  }

  async invoiceLines(businessId: string, invoiceId: string, db: Prisma.TransactionClient = this.prisma, excludeNote?: string) {
    const invoice = await db.invoice.findFirst({
      where: { id: invoiceId, businessId, customer: { businessId } },
      select: { status: true, customer: { select: { name: true, address: true } }, items: {
        orderBy: { id: 'asc' }, select: { id: true, description: true, qty: true,
          product: { select: { id: true, businessId: true, name: true, unit: true, trackStock: true, currentStock: true } },
          deliveryItems: { where: { deliveryNote: { businessId, invoiceId, confirmedAt: { not: null }, ...(excludeNote && { id: { not: excludeNote } }) } },
            select: { qty: true } },
        },
      } },
    });
    if (!invoice) throw new NotFoundException('Faktur tidak ditemukan.');
    return { status: invoice.status, customer: invoice.customer, items: invoice.items.map(item => {
      if (item.product && item.product.businessId !== businessId) throw new ConflictException('Produk pada faktur tidak tersedia.');
      const delivered = item.deliveryItems.reduce((sum, delivery) => sum.plus(delivery.qty), new Prisma.Decimal(0));
      return { id: item.id, description: item.description, remaining: item.qty.minus(delivered).toString(),
        product: item.product && { id: item.product.id, name: item.product.name, unit: item.product.unit,
          trackStock: item.product.trackStock, currentStock: item.product.currentStock } };
    }) };
  }

  async create(businessId: string, dto: CreateDeliveryNoteDto) {
    return this.prisma.$transaction(async tx => {
      const invoice = await this.invoiceLines(businessId, dto.invoiceId, tx);
      const itemIds = new Set(invoice.items.map(i => i.id));
      if (!dto.items.length || dto.items.some(i => !Number.isFinite(i.qty) || i.qty <= 0 || !i.description.trim() ||
          (i.invoiceItemId !== undefined && !itemIds.has(i.invoiceItemId)))) {
        throw new BadRequestException('Periksa item faktur dan jumlah pengiriman.');
      }
      const prefix = 'SJ-' + jakartaDateKey(new Date()).slice(0, 7).replace('-', '') + '-';
      const [last] = await tx.$queryRaw<{ seq: bigint }[]>`SELECT COALESCE(MAX(CAST(substr(note_number, ${prefix.length + 1}) AS INTEGER)), 0) AS seq
        FROM delivery_notes WHERE business_id = ${businessId} AND note_number LIKE ${prefix + '%'}`;
      const noteNumber = prefix + (last.seq + 1n).toString().padStart(4, '0');
      return tx.deliveryNote.create({ data: {
        businessId, invoiceId: dto.invoiceId, noteNumber, deliveryDate: new Date(dto.deliveryDate),
        recipient: dto.recipient, address: dto.address, notes: dto.notes,
        items: { create: dto.items.map(item => ({
          description: item.description, qty: item.qty, unit: item.unit || 'pcs', invoiceItemId: item.invoiceItemId,
        })) },
      }, include: contents });
    });
  }

  async confirm(businessId: string, id: string, userId: string, dto: ConfirmDeliveryNoteDto) {
    return this.prisma.$transaction(async tx => {
      const where = { id, ...owned(businessId) };
      const claim = await tx.deliveryNote.updateMany({ where: { ...where, confirmedAt: null }, data: { confirmedAt: new Date() } });
      const note = await tx.deliveryNote.findFirst({ where, include: contents });
      if (!note) throw new NotFoundException('Surat jalan tidak ditemukan.');
      if (!claim.count) return note;
      const invoice = await this.invoiceLines(businessId, note.invoiceId, tx, id);
      if (!['sent', 'partial', 'paid'].includes(invoice.status)) throw new ConflictException('Terbitkan faktur sebelum mengonfirmasi penyerahan.');
      if (!note.items.length) throw new ConflictException('Surat jalan belum memiliki item.');
      const lines = new Map(invoice.items.map(item => [item.id, { ...item, remaining: new Prisma.Decimal(item.remaining) }]));
      const matches = new Map((dto.matches ?? []).map(match => [match.deliveryItemId, match.invoiceItemId]));
      const manualItems = note.items.filter(item => !item.invoiceItemId);
      if (matches.size !== (dto.matches?.length ?? 0) || matches.size !== manualItems.length ||
          manualItems.some(item => matches.get(item.id) === undefined)) {
        throw new BadRequestException('Cocokkan setiap baris manual ke faktur atau pilih tanpa perubahan stok.');
      }
      for (const item of note.items) {
        if (!item.qty.gt(0)) throw new BadRequestException('Jumlah pengiriman harus positif.');
        const invoiceItemId = item.invoiceItemId ?? matches.get(item.id);
        if (invoiceItemId === null) continue; // The operator explicitly marked this as a description-only line.
        const line = invoiceItemId && lines.get(invoiceItemId);
        if (!line) throw new BadRequestException('Baris pilihan tidak ada pada faktur ini.');
        line.remaining = line.remaining.minus(item.qty);
        if (line.remaining.isNegative()) throw new ConflictException('Jumlah pengiriman melebihi sisa pada faktur.');
        let stockDeducted = 0;
        if (line.product?.trackStock) {
          if (!item.qty.isInteger() || item.qty.gt(2_147_483_647)) throw new BadRequestException('Produk dengan stok terlacak harus dikirim dalam satuan bulat.');
          stockDeducted = item.qty.toNumber();
          const updated = await tx.product.updateMany({
            where: { id: line.product.id, businessId, trackStock: true, currentStock: { gte: stockDeducted } },
            data: { currentStock: { decrement: stockDeducted } },
          });
          if (!updated.count) throw new ConflictException('Stok tidak mencukupi untuk penyerahan ini.');
        }
        await tx.deliveryNoteItem.update({ where: { id: item.id },
          data: { invoiceItemId: line.id, stockProductId: stockDeducted ? line.product!.id : null, stockDeducted } });
      }
      await this.audit.log({ businessId, userId, action: 'confirm', resource: 'delivery-note', resourceId: id,
        changes: { invoiceId: note.invoiceId, noteNumber: note.noteNumber } }, tx);
      return tx.deliveryNote.findUniqueOrThrow({ where: { id }, include: contents });
    });
  }

  async remove(businessId: string, id: string) {
    const where = { id, ...owned(businessId) };
    const removed = await this.prisma.deliveryNote.deleteMany({ where: { ...where, confirmedAt: null } });
    if (removed.count) return;
    if (!await this.prisma.deliveryNote.count({ where })) throw new NotFoundException('Surat jalan tidak ditemukan.');
    throw new ConflictException('Surat jalan yang sudah dikonfirmasi tidak dapat dihapus.');
  }
}
