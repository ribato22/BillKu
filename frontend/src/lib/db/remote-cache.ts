import { authService } from "../auth";
import { getBusinessDb, withBusinessLock, type Customer, type Invoice, type Payment, type Product, type SyncQueue } from "./index";

type Database = ReturnType<typeof getBusinessDb>;
type Entity = Customer | Product | Invoice | Payment;
type EntityKind = SyncQueue["entityType"];
const tables = { product: "products", customer: "customers", invoice: "invoices", payment: "payments" } as const;

interface ServerRow { id: string; createdAt: string }
interface BusinessRow extends ServerRow { businessId: string; updatedAt: string }
export interface ServerProduct extends BusinessRow {
  name: string; price: number; unitCost?: number | null; unitCostCurrencyCode?: string | null;
  costVersion?: string; stockValue?: string | null; appliedCostVersion?: string | null;
  unit: string; trackStock: boolean; currentStock: number; lowStockAlert: number | null;
  archivedAt?: string | null; deletionBlocked?: boolean;
  isLowStock: boolean; sku?: string;
}
interface ServerCustomer extends BusinessRow { name: string; email?: string; phone?: string; address?: string }
interface ServerInvoice extends BusinessRow {
  invoiceNumber: string; publicId?: string | null; customerId: string; issueDate: string; dueDate: string;
  totalCredited: number; currencyCode: string; currencyMinorUnit?: number;
  status: Invoice["status"]; subtotal: number; taxAmount: number; total: number; taxEnabled?: boolean; taxRateBps?: number;
}
interface ServerPayment extends ServerRow {
  cashAccountId?: string | null;
  fromCustomerBalance?: boolean; canCancel?: boolean;
  gatewayLinkId?: string | null; currencyCode: string;
  invoiceId: string; amount: number; date: string; method: Payment["paymentMethod"]; note?: string;
}

// Retry only the catalog read after an import or stock receipt, never the confirmed write.
async function readPage(endpoint: string, signal?: AbortSignal, retryRead = false) {
  const read = () => authService.fetchWithAuth(endpoint, { signal, cache: "no-store" });
  if (!retryRead) return read();
  const scope = authService.getCacheScope();
  try {
    const response = await read();
    if (![408, 500, 502, 503, 504].includes(response.status)) return response;
  } catch (error) {
    if (!(error instanceof TypeError) || signal?.aborted) throw error;
  }
  if (navigator.onLine) await new Promise(resolve => setTimeout(resolve, 500));
  if (!navigator.onLine || signal?.aborted || authService.getCacheScope() !== scope) {
    throw new Error("Koneksi atau sesi berubah saat memuat daftar.");
  }
  return read();
}

async function fetchRows<T extends ServerRow>(path: string, paginated = true, signal?: AbortSignal, retryRead = false): Promise<T[]> {
  const rows: T[] = [];
  const pageSize = 100;
  for (let page = 1; ; page++) {
    const endpoint = paginated ? `${path}${path.includes("?") ? "&" : "?"}page=${page}&pageSize=${pageSize}` : path;
    const response = await readPage(endpoint, signal, retryRead);
    if (!response.ok) throw new Error(`Gagal memuat ${path} (HTTP ${response.status})`);
    const { data, meta } = await response.json();
    if (!Array.isArray(data) || (paginated && !Number.isFinite(meta?.total))) {
      throw new Error("Respons daftar tidak valid.");
    }
    rows.push(...data);
    if (!paginated || page * pageSize >= meta.total) return rows;
  }
}

async function mergeContext(db: Database) {
  const [mappings, queue] = await Promise.all([db.idMappings.toArray(), db.syncQueue.toArray()]);
  const localIds = new Map(mappings.map(row => [`${row.entityType}:${row.backendId}`, row.localId]));
  // A server commit can survive a browser reload that interrupted the local mapping write.
  for (const item of queue) {
    if (item.entityType === "product" && item.operation === "create") {
      localIds.set(`product:offline:${db.businessId}:${item.entityId.toLowerCase()}`, item.entityId);
    }
  }
  const pending = new Set(queue.map(row => `${row.entityType}:${row.entityId}`));
  return {
    localIds, pending,
    localId: (kind: EntityKind, serverId: string) => localIds.get(`${kind}:${serverId}`) ?? serverId,
  };
}

type MergeContext = Awaited<ReturnType<typeof mergeContext>>;

// Call inside a transaction after all pages have arrived. A queued delete is
// also a pending local change even though its entity no longer exists.
async function mergeRows<S extends ServerRow, L extends Entity>(
  db: Database, context: MergeContext, kind: EntityKind, rows: S[],
  convert: (row: S, local?: L) => L,
) {
  const table = db.table<L, string>(tables[kind]);
  const before = await table.toArray();
  const previous = new Map(before.map(row => [row.id!, row]));
  const incoming = new Set<string>();
  const updates: L[] = [];
  const mappings = [];
  for (const row of rows) {
    if (typeof row.id !== "string" || ("businessId" in row && row.businessId !== db.businessId)) {
      throw new Error("Data tidak cocok dengan usaha aktif.");
    }
    const id = context.localId(kind, row.id);
    incoming.add(id);
    const local = previous.get(id);
    if (context.pending.has(`${kind}:${id}`) || (local && local.syncStatus !== "synced")) continue;
    updates.push({ ...local, ...convert(row, local), id });
    if (!context.localIds.has(`${kind}:${row.id}`)) {
      mappings.push({ entityType: kind, localId: id, backendId: row.id, createdAt: new Date() });
    }
  }
  const removed = before.filter(row => row.syncStatus === "synced" && !incoming.has(row.id!) &&
    !context.pending.has(`${kind}:${row.id}`)).map(row => row.id!);
  await table.bulkPut(updates);
  await table.bulkDelete(removed);
  await db.idMappings.bulkAdd(mappings);
}

async function refreshCache(load: (db: Database) => Promise<void>, requireFresh = false) {
  const db = getBusinessDb();
  if (!navigator.onLine) {
    if (requireFresh) throw new Error("Sambungkan ke internet untuk memperbarui katalog.");
    return;
  }
  try {
    await withBusinessLock(db.cacheScope, async () => {
      if (authService.getCacheScope() !== db.cacheScope) throw new Error("Sesi usaha telah berubah.");
      await load(db);
      if (authService.getCacheScope() !== db.cacheScope) throw new Error("Sesi usaha telah berubah.");
    });
  } catch (error) {
    if (requireFresh || authService.getCacheScope() !== db.cacheScope) throw error;
    // Keep the last complete snapshot on a failed or interrupted refresh.
    console.warn("Gagal memperbarui data offline usaha:", error);
  }
}

export function getServerProducts(signal?: AbortSignal, includeArchived = false, retryRead = false) {
  return fetchRows<ServerProduct>(includeArchived ? "/products?includeArchived=true" : "/products", true, signal, retryRead);
}

export function refreshProducts(requireFresh = false) {
  return refreshCache(async db => {
    // Keep archived IDs in the cache for stock cards, missing costs and restoration.
    const products = await getServerProducts(undefined, true, requireFresh);
    await db.transaction("rw", db.products, db.idMappings, db.syncQueue, async () => {
      const context = await mergeContext(db);
      await mergeRows<ServerProduct, Product>(db, context, "product", products, (row, local) => ({
        name: row.name, price: row.price,
        archivedAt: row.archivedAt ?? null, deletionBlocked: row.deletionBlocked,
        ...productCost(db, row),
        costConflict: db.ownerCatalog ? local?.costConflict : undefined,
        unit: row.unit, isActive: local?.isActive ?? true,
        trackStock: row.trackStock, currentStock: row.currentStock, lowStockAlert: row.lowStockAlert,
        createdAt: new Date(row.createdAt), updatedAt: new Date(row.updatedAt), syncStatus: "synced",
      }));
    });
  }, requireFresh);
}

export function productCost(db: Database, row: ServerProduct) {
  return {
    unitCost: db.ownerCatalog ? row.unitCost : undefined,
    unitCostCurrencyCode: db.ownerCatalog ? row.unitCostCurrencyCode : undefined,
    costVersion: db.ownerCatalog ? row.costVersion : undefined,
    stockValue: db.ownerCatalog ? row.stockValue : undefined,
  };
}

export function getServerCustomers() {
  return fetchRows<ServerCustomer>("/customers");
}

function mergeCustomers(db: Database, context: MergeContext, customers: ServerCustomer[]) {
  return mergeRows<ServerCustomer, Customer>(db, context, "customer", customers, row => ({
    name: row.name, email: row.email, phone: row.phone, address: row.address,
    createdAt: new Date(row.createdAt), updatedAt: new Date(row.updatedAt), syncStatus: "synced",
  }));
}

// Keep server IDs for the customer page while preserving pending local edits and ID mappings.
export async function refreshCustomerCatalog() {
  const db = getBusinessDb();
  return withBusinessLock(db.cacheScope, async () => {
    if (authService.getCacheScope() !== db.cacheScope) throw new Error("Sesi usaha telah berubah.");
    const customers = await getServerCustomers();
    if (authService.getCacheScope() !== db.cacheScope) throw new Error("Sesi usaha telah berubah.");
    await db.transaction("rw", db.customers, db.idMappings, db.syncQueue, async () => {
      await mergeCustomers(db, await mergeContext(db), customers);
    });
    return customers;
  });
}

export function refreshReminderLedger(requireFresh = false) {
  return refreshCache(async db => {
    const [customers, invoices, payments] = await Promise.all([
      getServerCustomers(), fetchRows<ServerInvoice>("/invoices"), fetchRows<ServerPayment>("/payments", false),
    ]);
    await db.transaction("rw", [db.customers, db.invoices, db.payments, db.idMappings, db.syncQueue], async () => {
      const context = await mergeContext(db);
      await mergeCustomers(db, context, customers);
      await mergeRows<ServerInvoice, Invoice>(db, context, "invoice", invoices, (row, local) => ({
        invoiceNumber: row.invoiceNumber, publicId: row.publicId, customerId: context.localId("customer", row.customerId),
        issueDate: new Date(row.issueDate), dueDate: new Date(row.dueDate), status: row.status,
        totalCredited: row.totalCredited, currencyCode: row.currencyCode, currencyMinorUnit: row.currencyMinorUnit,
        subtotal: row.subtotal, tax: row.taxAmount, taxEnabled: row.taxEnabled, taxRateBps: row.taxRateBps,
        total: row.total, items: local?.items ?? [],
        createdAt: new Date(row.createdAt), updatedAt: new Date(row.updatedAt), syncStatus: "synced",
      }));
      await mergeRows<ServerPayment, Payment>(db, context, "payment", payments, row => ({
        invoiceId: context.localId("invoice", row.invoiceId), amount: row.amount, currencyCode: row.currencyCode, gatewayLinkId: row.gatewayLinkId,
        cashAccountId: row.cashAccountId, fromCustomerBalance: row.fromCustomerBalance, canCancel: row.canCancel,
        paymentDate: new Date(row.date), paymentMethod: row.method, notes: row.note,
        createdAt: new Date(row.createdAt), syncStatus: "synced",
      }));
    });
  }, requireFresh);
}
