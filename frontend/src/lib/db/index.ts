import Dexie, { type EntityTable } from "dexie";
import { authService } from "../auth";
export { generateId } from "../id";

// Customer interface matching backend schema
export interface Customer {
  id?: string;
  name: string;
  email?: string;
  phone?: string;
  address?: string;
  notes?: string;
  createdAt: Date;
  updatedAt: Date;
  syncStatus: "synced" | "pending" | "conflict";
}

// Product interface matching backend schema
export interface Product {
  id?: string;
  name: string;
  description?: string;
  price: number;
  unitCost?: number | null;
  unitCostCurrencyCode?: string | null;
  stockValue?: string | null;
  costVersion?: string;
  costConflict?: { id: string; unitCost: number | null; unitCostCurrencyCode: string | null; proposedDay?: string | null };
  trackStock?: boolean;
  currentStock?: number;
  archivedAt?: string | null;
  deletionBlocked?: boolean;
  lowStockAlert?: number | null;
  unit: string;
  sku?: string;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
  syncStatus: "synced" | "pending" | "conflict";
}

// Invoice interface matching backend schema
export interface Invoice {
  id?: string;
  invoiceNumber: string;
  publicId?: string | null;
  totalCredited?: number;
  currencyCode?: string;
  currencyMinorUnit?: number;
  customerId: string;
  issueDate: Date;
  dueDate: Date;
  status: "draft" | "sent" | "partial" | "paid" | "overdue" | "cancelled";
  subtotal: number;
  discountType?: "percent" | "amount";
  discountValue?: number;
  discountAmount?: number;
  tax: number;
  taxEnabled?: boolean;
  taxRateBps?: number;
  taxRate?: number; // Percentage used by older local drafts.
  total: number;
  notes?: string;
  items: InvoiceItem[];
  createdAt: Date;
  updatedAt: Date;
  syncStatus: "synced" | "pending" | "conflict";
}

export interface InvoiceItem {
  id?: string;
  productId: string;
  productName: string;
  quantity: number;
  unitPrice: number;
  total: number;
}

// Payment interface
export interface Payment {
  cashAccountId?: string | null;
  currencyCode?: string;
  gatewayLinkId?: string | null;
  fromCustomerBalance?: boolean;
  canCancel?: boolean;
  id?: string;
  invoiceId: string;
  amount: number;
  paymentDate: Date;
  paymentMethod: "cash" | "transfer" | "ewallet" | "qris" | "other";
  notes?: string;
  createdAt: Date;
  syncStatus: "synced" | "pending" | "conflict";
}

// Sync queue for offline operations
export interface SyncQueue {
  // A decision on a held cost can arrive in a later month. Null means the original day is unknown.
  proposedDay?: string | null;
  id?: number;
  entityType: "customer" | "product" | "invoice" | "payment";
  entityId: string;
  operation: "create" | "update" | "delete";
  data: unknown;
  createdAt: Date;
  attempts: number;
  lastError?: string;
}

// A later offline edit may depend on a local create or cost change. Replace
// this marker only with the version that particular write actually committed.
export function pendingCostVersion(requestId: string) {
  return "pending:" + requestId;
}

// ID mapping for local→backend ID resolution
export interface IdMapping {
  id?: number;
  entityType: "customer" | "product" | "invoice" | "payment";
  localId: string;
  backendId: string;
  createdAt: Date;
}

// Define the database
class BillKuDB extends Dexie {
  customers!: EntityTable<Customer, "id">;
  products!: EntityTable<Product, "id">;
  invoices!: EntityTable<Invoice, "id">;
  payments!: EntityTable<Payment, "id">;
  syncQueue!: EntityTable<SyncQueue, "id">;
  idMappings!: EntityTable<IdMapping, "id">;

  get ownerCatalog() { return this.cacheScope === this.businessId; }

  constructor(readonly businessId: string, readonly cacheScope: string) {
    super(`BillKuDB:${cacheScope}`);

    // Version 1 - Initial schema (auto-increment IDs)
    this.version(1).stores({
      customers: "++id, name, email, phone, syncStatus, updatedAt",
      products: "++id, name, sku, isActive, syncStatus, updatedAt",
      invoices:
        "++id, invoiceNumber, customerId, status, dueDate, syncStatus, updatedAt",
      payments: "++id, invoiceId, paymentDate, syncStatus",
      syncQueue: "++id, entityType, entityId, operation, createdAt",
    });

    // Version 2 - Use string UUIDs as primary key
    this.version(2).stores({
      customers: "id, name, email, phone, syncStatus, updatedAt",
      products: "id, name, sku, isActive, syncStatus, updatedAt",
      invoices:
        "id, invoiceNumber, customerId, status, dueDate, syncStatus, updatedAt",
      payments: "id, invoiceId, paymentDate, syncStatus",
      syncQueue: "++id, entityType, entityId, operation, createdAt",
    });

    // Version 3 - Add issueDate index to invoices
    this.version(3).stores({
      customers: "id, name, email, phone, syncStatus, updatedAt",
      products: "id, name, sku, isActive, syncStatus, updatedAt",
      invoices:
        "id, invoiceNumber, customerId, issueDate, status, dueDate, syncStatus, updatedAt",
      payments: "id, invoiceId, paymentDate, syncStatus",
      syncQueue: "++id, entityType, entityId, operation, createdAt",
    });

    // Version 4 - Add idMappings for local→backend ID resolution
    this.version(4).stores({
      customers: "id, name, email, phone, syncStatus, updatedAt",
      products: "id, name, sku, isActive, syncStatus, updatedAt",
      invoices:
        "id, invoiceNumber, customerId, issueDate, status, dueDate, syncStatus, updatedAt",
      payments: "id, invoiceId, paymentDate, syncStatus",
      syncQueue: "++id, entityType, entityId, operation, createdAt",
      idMappings: "++id, [entityType+localId], [entityType+backendId], createdAt",
    });

    this.version(5).stores({}).upgrade(async transaction => {
      if (this.ownerCatalog) return;
      await transaction.table<Product>("products").toCollection().modify(product => {
        delete product.unitCost;
        delete product.unitCostCurrencyCode;
      });
      await transaction.table<SyncQueue>("syncQueue").where("entityType").equals("product").modify(item => {
        if (item.data && typeof item.data === "object") {
          const product = item.data as Partial<Product>;
          delete product.unitCost;
          delete product.unitCostCurrencyCode;
        }
      });
    });
  }
}

let database: BillKuDB | undefined;

export function getBusinessDb(): BillKuDB {
  const businessId = authService.getBusinessId();
  const scope = authService.getCacheScope();
  if (!businessId || !scope) throw new Error("Masuk untuk membuka data offline usaha.");
  // Sign-in and sign-out cross a document boundary. An old operation must
  // never continue against another business, even during navigation.
  if (database && database.cacheScope !== scope) throw new Error("Sesi usaha telah berubah.");
  // The legacy BillKuDB contains no ownership information. Leave it untouched.
  return database ??= new BillKuDB(businessId, scope);
}

let pendingBusinessWork: Promise<void> = Promise.resolve();

export async function withBusinessLock<T>(businessId: string, work: () => Promise<T>): Promise<T> {
  if (navigator.locks) return navigator.locks.request(`billku-sync:${businessId}`, work);
  // On HTTP LAN development origins without Web Locks, serialize this tab.
  const result = pendingBusinessWork.then(work);
  pendingBusinessWork = result.then(() => {}, () => {});
  return result;
}
