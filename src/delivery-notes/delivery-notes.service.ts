import { moveStock } from '../products/stock-ledger';
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { ConfirmDeliveryNoteDto, CorrectDeliveryItemDto, CreateDeliveryNoteDto } from './dto';
import { jakartaDateKey } from '../common/jakarta-calendar';
import { assertPeriodOpen } from '../common/period-lock';
import { auditedDocumentRequest, createAuditedDocumentOnce } from '../common/audited-document';

function owned(businessId: string) {
  return { businessId, invoice: { businessId, customer: { businessId } } };
}
// Corrections only lower a quantity, so the smallest actualQty is always the latest.
const itemDetails = {
  orderBy: { id: 'asc' as const },
  include: { corrections: { orderBy: { actualQty: 'asc' as const } } },
};
const contents = { invoice: { select: { id: true, invoiceNumber: true } }, items: itemDetails };

@Injectable()
export class DeliveryNotesService {
  constructor(private prisma: PrismaService, private audit: AuditService) {}

  async findAll(businessId: string, invoiceId?: string) {
    return this.prisma.deliveryNote.findMany({ where: { ...owned(businessId), invoiceId }, include: contents, orderBy: { createdAt: 'desc' } });
  }

  async findOne(businessId: string, id: string) {
    const note = await this.prisma.deliveryNote.findFirst({
      where: { id, ...owned(businessId) }, include: { invoice: { include: { customer: { select: { name: true } } } }, items: itemDetails },
    });
    if (!note) throw new NotFoundException('Surat jalan tidak ditemukan.');
    return note;
  }

  async invoiceLines(businessId: string, invoiceId: string, db: Prisma.TransactionClient = this.prisma, excludeNote?: string) {
    const invoice = await db.invoice.findFirst({
      where: { id: invoiceId, businessId, customer: { businessId } },
      select: { status: true, customer: { select: { name: true, address: true } }, items: {
        orderBy: { id: 'asc' }, select: { id: true, description: true, qty: true,
          returnItems: { where: { deliveryItemId: null, salesReturn: { reversedAt: null } }, select: { qty: true } },
          product: { select: { id: true, businessId: true, name: true, unit: true, trackStock: true, currentStock: true } },
          deliveryItems: { where: { deliveryNote: { businessId, invoiceId, confirmedAt: { not: null }, ...(excludeNote && { id: { not: excludeNote } }) } },
            select: { qty: true, corrections: { take: 1, orderBy: { actualQty: 'asc' }, select: { actualQty: true } } } },
        },
      } },
    });
    if (!invoice) throw new NotFoundException('Faktur tidak ditemukan.');
    return { status: invoice.status, customer: invoice.customer, items: invoice.items.map(item => {
      if (item.product && item.product.businessId !== businessId) throw new ConflictException('Produk pada faktur tidak tersedia.');
      const delivered = item.deliveryItems.reduce((sum, delivery) => sum.plus(delivery.corrections[0]?.actualQty ?? delivery.qty), new Prisma.Decimal(0));
      // Delivered returns have already consumed their shipment capacity.
      const cancelled = item.returnItems.reduce((sum, row) => sum.plus(row.qty), new Prisma.Decimal(0));
      return { id: item.id, description: item.description, ordered: item.qty.toString(), delivered: delivered.toString(), remaining: item.qty.minus(delivered).minus(cancelled).toString(),
        product: item.product && { id: item.product.id, name: item.product.name, unit: item.product.unit,
          trackStock: item.product.trackStock, currentStock: item.product.currentStock } };
    }) };
  }

  async findRequest(businessId: string, key: string, invoiceId?: string) {
    return this.prisma.$transaction(async tx => {
      const id = await auditedDocumentRequest(tx, businessId, 'delivery-note', key, invoiceId);
      if (!id) return { status: 'missing', deliveryNoteId: null };
      const note = await tx.deliveryNote.findFirst({
        where: { id, ...owned(businessId) },
        select: { id: true, invoiceId: true, noteNumber: true, confirmedAt: true },
      });
      if (!note) return { status: 'deleted', deliveryNoteId: null };
      return { status: 'saved', deliveryNoteId: id, invoiceId: note.invoiceId,
        noteNumber: note.noteNumber, confirmedAt: note.confirmedAt };
    });
  }

  async create(businessId: string, dto: CreateDeliveryNoteDto, userId?: string) {
    return createAuditedDocumentOnce(this.prisma, {
      businessId, userId, resource: 'delivery-note', invoiceId: dto.invoiceId, requestId: dto.requestId,
      payload: [dto.deliveryDate, dto.recipient, dto.address, dto.notes,
        dto.items.map(i => [i.invoiceItemId, i.productId, i.description, i.qty, i.unit])],
      changes: { recipient: dto.recipient, items: dto.items.length },
    }, (tx, id) => tx.deliveryNote.findFirst({ where: { id, ...owned(businessId) }, include: contents }), async tx => {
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
      await assertPeriodOpen(tx, businessId, note.confirmedAt);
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
          await moveStock(tx, { businessId, productId: line.product.id, delta: -stockDeducted,
            kind: 'delivery', sourceId: item.id, reference: note.noteNumber, actorId: userId });
        }
        await tx.deliveryNoteItem.update({ where: { id: item.id },
          data: { invoiceItemId: line.id, stockProductId: stockDeducted ? line.product!.id : null, stockDeducted } });
      }
      await this.audit.log({ businessId, userId, action: 'confirm', resource: 'delivery-note', resourceId: id,
        changes: { invoiceId: note.invoiceId, noteNumber: note.noteNumber } }, tx);
      return tx.deliveryNote.findUniqueOrThrow({ where: { id }, include: contents });
    });
  }

  async correctItem(businessId: string, id: string, itemId: string, actorId: string, dto: CorrectDeliveryItemDto) {
    const reason = dto.reason.trim();
    if (!reason || reason.length > 500 || !Number.isFinite(dto.actualQty) || !Number.isFinite(dto.expectedQty) ||
        dto.actualQty < 0 || dto.actualQty >= dto.expectedQty) {
      throw new BadRequestException('Isi jumlah aktual yang lebih kecil dan alasan koreksi.');
    }
    return this.prisma.$transaction(async tx => {
      const where = { id, ...owned(businessId) };
      const item = await tx.deliveryNoteItem.findFirst({
        where: { id: itemId, deliveryNote: where },
        include: { deliveryNote: { select: { confirmedAt: true, noteNumber: true } }, corrections: itemDetails.include.corrections,
          returnItems: { where: { salesReturn: { reversedAt: null } }, select: { qty: true, restock: true } } },
      });
      if (!item) throw new NotFoundException('Baris surat jalan tidak ditemukan.');
      if (!item.deliveryNote.confirmedAt) throw new ConflictException('Penyerahan belum dikonfirmasi.');
      const prior = await tx.deliveryCorrection.findUnique({ where: { id: dto.requestId } });
      if (prior) {
        if (prior.deliveryItemId !== itemId || prior.actorId !== actorId || prior.reason !== reason ||
            !prior.previousQty.eq(dto.expectedQty) || !prior.actualQty.eq(dto.actualQty)) {
          throw new ConflictException('Permintaan koreksi ini sudah digunakan.');
        }
        return tx.deliveryNote.findUniqueOrThrow({ where: { id }, include: contents });
      }
      const createdAt = new Date();
      await assertPeriodOpen(tx, businessId, createdAt);
      const previousQty = item.corrections[0]?.actualQty ?? item.qty;
      if (!previousQty.eq(dto.expectedQty)) throw new ConflictException('Jumlah sudah berubah. Muat ulang surat jalan.');
      const actualQty = new Prisma.Decimal(dto.actualQty);
      const returned = item.returnItems.reduce((sum, row) => sum.plus(row.qty), new Prisma.Decimal(0));
      if (actualQty.lt(returned)) throw new ConflictException('Jumlah aktual tidak boleh kurang dari jumlah yang sudah diretur.');
      let stockRestored = 0;
      if (item.stockDeducted > 0) {
        if (!actualQty.isInteger()) throw new BadRequestException('Produk dengan stok terlacak harus dikoreksi dalam satuan bulat.');
        stockRestored = previousQty.minus(actualQty).toNumber();
        if (!item.stockProductId) throw new ConflictException('Stok produk asal tidak dapat dikembalikan. Periksa katalog.');
        await moveStock(tx, { businessId, productId: item.stockProductId, delta: stockRestored,
          kind: 'delivery_correction', sourceId: dto.requestId, reverseSource: item.id,
          previouslyReversed: item.stockDeducted - previousQty.toNumber() +
            item.returnItems.reduce((sum, row) => sum + (row.restock ? row.qty.toNumber() : 0), 0),
          reference: item.deliveryNote.noteNumber, actorId, reason });
      }
      const actor = await tx.user.findUniqueOrThrow({ where: { id: actorId }, select: { email: true } });
      await tx.deliveryCorrection.create({ data: {
        id: dto.requestId, deliveryItemId: itemId, previousQty, actualQty, stockRestored, reason, actorId, actorEmail: actor.email, createdAt,
      } });
      await this.audit.log({ businessId, userId: actorId, action: 'correct', resource: 'delivery-note', resourceId: id,
        changes: { deliveryItemId: itemId, correctionId: dto.requestId, previousQty: previousQty.toString(), actualQty: actualQty.toString(), stockRestored, reason } }, tx);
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
