import { getBusinessDb, generateId, type Invoice } from "./index";
import { invoiceDiscount } from "../invoice-discount";
import { localInvoiceTax, taxInMinorUnits, type InvoiceTax } from "../invoice-tax";

function localTotals(subtotal: number, data: Pick<Invoice, "discountType" | "discountValue">, rate: InvoiceTax) {
  // Queue entries already hold fixed discounts in minor units.
  const discount = invoiceDiscount({ type: data.discountType ?? "percent", value: String(data.discountValue ?? 0) }, subtotal, 0);
  if (!discount || (discount.discountValue && !data.discountType)) throw new Error("Periksa diskon draf sebelum menyinkronkan.");
  const taxable = subtotal - discount.discountAmount;
  const tax = rate.taxEnabled ? taxInMinorUnits(taxable, rate.taxRateBps) : 0;
  const total = taxable + tax;
  if (!Number.isSafeInteger(total)) throw new Error("Nominal draf terlalu besar.");
  return { subtotal, discountAmount: discount.discountAmount, tax, total };
}

export const invoiceService = {
  // Get all invoices
  async getAll(): Promise<Invoice[]> {
    return getBusinessDb().invoices.orderBy("issueDate").reverse().toArray();
  },

  // Get invoices by status
  async getByStatus(status: Invoice["status"]): Promise<Invoice[]> {
    return getBusinessDb().invoices.where("status").equals(status).toArray();
  },

  // Get invoice by ID
  async getById(id: string): Promise<Invoice | undefined> {
    return getBusinessDb().invoices.get(id);
  },

  // Get invoices for a customer
  async getByCustomerId(customerId: string): Promise<Invoice[]> {
    return getBusinessDb().invoices.where("customerId").equals(customerId).toArray();
  },

  // Search invoices
  async search(query: string): Promise<Invoice[]> {
    const lowerQuery = query.toLowerCase();
    return getBusinessDb().invoices
      .filter((inv) => inv.invoiceNumber.toLowerCase().includes(lowerQuery))
      .toArray();
  },

  // Generate next invoice number
  async generateInvoiceNumber(): Promise<string> {
    const now = new Date();
    const year = now.getFullYear();
    const month = String(now.getMonth() + 1).padStart(2, "0");

    // Count invoices this month
    const prefix = `INV-${year}${month}`;
    const existing = await getBusinessDb().invoices
      .filter((inv) => inv.invoiceNumber.startsWith(prefix))
      .count();

    const sequence = String(existing + 1).padStart(4, "0");
    return `${prefix}-${sequence}`;
  },

  // Create new invoice
  async create(
    data: Omit<
      Invoice,
      | "id"
      | "invoiceNumber"
      | "subtotal"
      | "discountAmount"
      | "tax"
      | "total"
      | "createdAt"
      | "updatedAt"
      | "syncStatus"
    >
  ): Promise<Invoice> {
    const db = getBusinessDb();
    return db.transaction("rw", db.invoices, db.syncQueue, async () => {
      const now = new Date();
      const invoiceNumber = await this.generateInvoiceNumber();

      // Calculate totals
      const subtotal = data.items.reduce((sum, item) => sum + item.total, 0);
      const rate = localInvoiceTax(data);

      const invoice: Invoice = {
        ...data,
        ...rate,
        id: generateId(),
        invoiceNumber,
        ...localTotals(subtotal, data, rate),
        createdAt: now,
        updatedAt: now,
        syncStatus: "pending",
      };

      await db.invoices.add(invoice);

      // Add to sync queue
      await db.syncQueue.add({
        entityType: "invoice",
        entityId: invoice.id!,
        operation: "create",
        data: invoice,
        createdAt: now,
        attempts: 0,
      });

      return invoice;
    });
  },

  // Update invoice
  async update(
    id: string,
    data: Partial<
      Omit<Invoice, "id" | "invoiceNumber" | "createdAt" | "syncStatus">
    >
  ): Promise<Invoice | undefined> {
    const db = getBusinessDb();
    return db.transaction("rw", db.invoices, db.syncQueue, async () => {
      const now = new Date();
      const existing = await db.invoices.get(id);
      if (!existing) return undefined;

      const changes = { ...existing, ...data };
      const changedRate = data.taxRate !== undefined || data.taxRateBps !== undefined || data.taxEnabled !== undefined;
      const changedDiscount = data.discountType !== undefined || data.discountValue !== undefined;
      const subtotal = data.items?.reduce((sum, item) => sum + item.total, 0) ?? existing.subtotal;
      const rate = data.items || changedRate || changedDiscount
        ? localInvoiceTax(data.taxRate !== undefined && data.taxRateBps === undefined ? data : changes)
        : undefined;

      const updateData = {
        ...data,
        ...rate,
        ...(rate && localTotals(subtotal, changes, rate)),
        updatedAt: now,
        syncStatus: "pending" as const,
      };

      await db.invoices.update(id, updateData);

      // Add to sync queue
      await db.syncQueue.add({
        entityType: "invoice",
        entityId: id,
        operation: "update",
        data: updateData,
        createdAt: now,
        attempts: 0,
      });

      return db.invoices.get(id);
    });
  },

  // Delete invoice
  async delete(id: string): Promise<void> {
    const db = getBusinessDb();
    return db.transaction("rw", db.invoices, db.syncQueue, async () => {
      await db.syncQueue.add({
        entityType: "invoice",
        entityId: id,
        operation: "delete",
        data: null,
        createdAt: new Date(),
        attempts: 0,
      });

      await db.invoices.delete(id);
    });
  },

  // Mark invoice as paid
  async markPaid(id: string): Promise<Invoice | undefined> {
    const db = getBusinessDb();
    return db.transaction("rw", db.invoices, db.syncQueue, async () => {
      const now = new Date();
      const existing = await db.invoices.get(id);
      if (!existing) return undefined;

      await db.invoices.update(id, {
        status: "paid",
        updatedAt: now,
        syncStatus: "pending",
      });

      await db.syncQueue.add({
        entityType: "invoice",
        entityId: id,
        operation: "update",
        data: { status: "paid" },
        createdAt: now,
        attempts: 0,
      });

      return db.invoices.get(id);
    });
  },

  // Get overdue invoices
  async getOverdue(): Promise<Invoice[]> {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    return getBusinessDb().invoices
      .filter(
        (inv) =>
          inv.status !== "paid" &&
          inv.status !== "cancelled" &&
          new Date(inv.dueDate) < today
      )
      .toArray();
  },

  // Get statistics
  async getStats(): Promise<{
    total: number;
    totalAmount: number;
    paid: number;
    paidAmount: number;
    unpaid: number;
    unpaidAmount: number;
    overdue: number;
    overdueAmount: number;
  }> {
    const invoices = await this.getAll();
    const overdue = await this.getOverdue();

    const paid = invoices.filter((inv) => inv.status === "paid");
    const unpaid = invoices.filter(
      (inv) => inv.status !== "paid" && inv.status !== "cancelled"
    );

    return {
      total: invoices.length,
      totalAmount: invoices.reduce((sum, inv) => sum + inv.total, 0),
      paid: paid.length,
      paidAmount: paid.reduce((sum, inv) => sum + inv.total, 0),
      unpaid: unpaid.length,
      unpaidAmount: unpaid.reduce((sum, inv) => sum + inv.total, 0),
      overdue: overdue.length,
      overdueAmount: overdue.reduce((sum, inv) => sum + inv.total, 0),
    };
  },

  // Format currency
  formatCurrency(amount: number): string {
    return new Intl.NumberFormat("id-ID", {
      style: "currency",
      currency: "IDR",
      minimumFractionDigits: 0,
    }).format(amount);
  },

  // Format date
  formatDate(date: Date): string {
    return new Intl.DateTimeFormat("id-ID", {
      day: "numeric",
      month: "long",
      year: "numeric",
    }).format(new Date(date));
  },

  // Get status color
  getStatusColor(
    status: Invoice["status"]
  ): "default" | "secondary" | "destructive" | "outline" {
    switch (status) {
      case "paid":
        return "default";
      case "sent":
        return "secondary";
      case "overdue":
        return "destructive";
      default:
        return "outline";
    }
  },

  // Get status label in Indonesian
  getStatusLabel(status: Invoice["status"]): string {
    switch (status) {
      case "draft":
        return "Draft";
      case "sent":
        return "Terkirim";
      case "paid":
        return "Lunas";
      case "overdue":
        return "Jatuh Tempo";
      case "cancelled":
        return "Dibatalkan";
      default:
        return status;
    }
  },
};
