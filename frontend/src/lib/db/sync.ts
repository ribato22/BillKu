import { authService } from "../auth";
import { localInvoiceTax } from "../invoice-tax";
import { generateId, getBusinessDb, pendingCostVersion, withBusinessLock, type Product, type SyncQueue } from "./index";
import { costDay } from "./cost-day";
import { productCost, type ServerProduct } from "./remote-cache";

type BusinessDatabase = ReturnType<typeof getBusinessDb>;
type SyncResult = { backendId?: string; product?: ServerProduct };
const entityTables = { customer: "customers", product: "products", invoice: "invoices", payment: "payments" } as const;

class ProductDeletionBlocked extends Error {}
class TrackingChangeBlocked extends Error {}
class CostChangeBlocked extends Error {
  constructor(readonly current: ServerProduct) { super("Product cost changed"); }
}

type CostEdit = Pick<Product, "unitCost" | "unitCostCurrencyCode"> & {
  expectedCostVersion?: string;
  costRequestId?: string;
};

const costEdits = (db: BusinessDatabase, id: string) =>
  db.syncQueue.where("entityId").equals(id).filter(row => row.entityType === "product" &&
    row.operation === "update" && (row.data as CostEdit).unitCost !== undefined).toArray();

// This runs in the same transaction as the queue acknowledgement. On a
// replay, server.costVersion may already include a later purchase or sale.
async function acknowledgeProduct(db: BusinessDatabase, item: SyncQueue, server: ServerProduct) {
  if (!db.ownerCatalog || !server.costVersion) return;
  const edits = await costEdits(db, item.entityId);
  const requestId = item.operation === "create" ? item.entityId : (item.data as CostEdit).costRequestId;
  if (requestId) for (const edit of edits) {
    const data = edit.data as CostEdit;
    if (data.expectedCostVersion === pendingCostVersion(requestId)) {
      await db.syncQueue.update(edit.id!, { data: { ...data, expectedCostVersion: server.appliedCostVersion ?? undefined } });
    }
  }
  if (!edits.length) {
    await db.products.update(item.entityId, { ...productCost(db, server), currentStock: server.currentStock });
  }
}

// Retain the owner's last proposal outside the retry queue. A later edit
// based on a rejected price is unsafe too. Keep every unrelated field.
async function holdCost(db: BusinessDatabase, id: string, server: ServerProduct) {
  const edits = await costEdits(db, id);
  const proposal = edits.at(-1)?.data as CostEdit | undefined;
  if (!proposal) throw new Error("Cost edit unavailable");
  const days = edits.map(costDay);
  const costConflict = { id: generateId(), unitCost: proposal.unitCost ?? null,
    proposedDay: days.includes(null) ? null : days.sort()[0],
    unitCostCurrencyCode: proposal.unitCostCurrencyCode ?? null };
  for (const edit of edits) {
    const data = { ...edit.data as CostEdit };
    delete data.unitCost;
    delete data.unitCostCurrencyCode;
    delete data.expectedCostVersion;
    delete data.costRequestId;
    await db.syncQueue.update(edit.id!, { data });
  }
  await db.products.update(id, { ...productCost(db, server), currentStock: server.currentStock, costConflict });
}

export const syncService = {
  async processQueue() {
    const db = getBusinessDb();
    // Other tabs for this business share the queue. Take the lock before reading it.
    return withBusinessLock(db.cacheScope, async () => {
      const items = await db.syncQueue.orderBy("createdAt").toArray();
      let success = 0;
      let failed = 0;
      let deletedProducts = 0;
      const blockedProducts: string[] = [];
      const blockedTracking: string[] = [];
      const blockedCosts: string[] = [];
      const failedEntities = new Set<string>();
      for (const item of items) {
        if (authService.getCacheScope() !== db.cacheScope) break;
        if (failedEntities.has(item.entityId)) continue;
        try {
          let result: SyncResult | undefined;
          while (true) {
            // A preceding item may have bound this edit to its committed
            // version or removed stale cost fields from the same product.
            if (item.entityType === "product" && item.operation === "update") {
              const queued = await db.syncQueue.get(item.id!);
              if (!queued) break;
              item.data = queued.data;
            }
            try {
              result = await this.processSingleItem(item, db);
              break;
            } catch (error) {
              if (!(error instanceof TrackingChangeBlocked || error instanceof CostChangeBlocked)) throw error;
              await db.transaction("rw", db.syncQueue, db.products, async () => {
                const product = await db.products.get(item.entityId);
                if (!product) throw new Error("Product unavailable");
                if (error instanceof CostChangeBlocked) {
                  await holdCost(db, item.entityId, error.current);
                  blockedCosts.push(product.name);
                } else {
                  const data = { ...item.data as Record<string, unknown> };
                  delete data.trackStock;
                  await db.products.update(item.entityId, { trackStock: true, deletionBlocked: true });
                  await db.syncQueue.update(item.id!, { data });
                  blockedTracking.push(product.name);
                }
              });
            }
          }
          const entities = db.table(entityTables[item.entityType]);
          await db.transaction("rw", entities, db.syncQueue, db.idMappings, async () => {
            const backendId = result?.backendId;
            if (backendId) {
              await db.idMappings.add({
                entityType: item.entityType, localId: item.entityId, backendId, createdAt: new Date(),
              });
            }
            await db.syncQueue.delete(item.id!);
            if (result?.product) await acknowledgeProduct(db, item, result.product);
            if (!(await db.syncQueue.where("entityId").equals(item.entityId).count())) {
              await entities.update(item.entityId, { syncStatus: "synced" });
            }
          });
          success++;
          if (item.entityType === "product" && item.operation === "delete") deletedProducts++;
        } catch (error) {
          if (error instanceof ProductDeletionBlocked) {
            // A later retry must never delete the product after its order closes.
            const product = item.data as Product | null;
            await db.transaction("rw", db.syncQueue, db.products, async () => {
              await db.syncQueue.delete(item.id!);
              if (product?.id === item.entityId && !(await db.products.get(item.entityId))) {
                await db.products.put({ ...product, deletionBlocked: true, syncStatus: "synced" });
              }
            });
            blockedProducts.push(product?.name ?? "");
            failed++;
            continue;
          }
          await db.syncQueue.update(item.id!, {
            attempts: item.attempts + 1,
            lastError: error instanceof Error ? error.message : "Gagal menyinkronkan data.",
          });
          failed++;
          failedEntities.add(item.entityId);
        }
      }
      return { success, failed, deletedProducts, blockedProducts, blockedTracking, blockedCosts };
    });
  },

  /**
   * Sanitize payload to only include fields accepted by backend API
   */
  sanitizePayload(entityType: string, data: Record<string, unknown>): Record<string, unknown> {
    // Fields to always remove (internal frontend fields)
    const internalFields = ['id', 'createdAt', 'updatedAt', 'syncStatus', 'businessId'];
    
    // Entity-specific allowed fields
    const allowedFields: Record<string, string[]> = {
      customer: ['name', 'email', 'phone', 'address'],
      product: ['name', 'price', 'unitCost', 'unitCostCurrencyCode', 'unit', 'trackStock', 'currentStock', 'lowStockAlert'],
      invoice: ['customerId', 'issueDate', 'dueDate', 'items', 'discountType', 'discountValue', 'taxEnabled', 'taxRateBps'],
      payment: ['date', 'amount', 'method', 'note', 'cashAccountId'],
    };

    // Field name mappings: frontend name → backend name
    const fieldMappings: Record<string, Record<string, string>> = {
      payment: {
        paymentDate: 'date',
        paymentMethod: 'method',
        notes: 'note',
      },
    };

    // Helper to check if value is empty (undefined, null, or empty string)
    const isEmpty = (value: unknown): boolean => {
      return value === undefined || value === null || value === '';
    };

    const allowed = allowedFields[entityType];
    if (!allowed) {
      // If no specific config, just remove internal fields
      const sanitized = { ...data };
      internalFields.forEach(field => delete sanitized[field]);
      return sanitized;
    }

    // Only include allowed fields with non-empty values
    // Also apply field name mappings (frontend name → backend name)
    const sanitized: Record<string, unknown> = {};
    const mappings = fieldMappings[entityType] || {};
    // Build reverse mapping: backend name → frontend name
    const reverseMap: Record<string, string> = {};
    for (const [frontendName, backendName] of Object.entries(mappings)) {
      reverseMap[backendName] = frontendName;
    }
    allowed.forEach(backendField => {
      // Check if source data has this field directly (by backend name)
      if (backendField in data && !isEmpty(data[backendField])) {
        sanitized[backendField] = data[backendField];
      }
      // Or check if there's a frontend name that maps to this backend field
      else if (reverseMap[backendField] && reverseMap[backendField] in data && !isEmpty(data[reverseMap[backendField]])) {
        sanitized[backendField] = data[reverseMap[backendField]];
      }
    });
    // An explicitly blank cost clears the stored amount. Older queued updates omit the field.
    if (entityType === 'product' && data.unitCost === null) sanitized.unitCost = null;
    
    // Special handling for invoice
    if (entityType === 'invoice') {
      // Add issueDate if not present (use today)
      if (!sanitized.issueDate) {
        sanitized.issueDate = new Date().toISOString().split('T')[0];
      }
      
      // Ensure customerId uses backend ID format
      if (data.customerId) {
        sanitized.customerId = data.customerId;
      }
      
      // Sanitize nested items with correct field names for backend
      if (Array.isArray(sanitized.items)) {
        sanitized.items = (sanitized.items as Record<string, unknown>[]).map(item => ({
          productId: item.productId || undefined,
          description: item.productName || item.description || 'Item',
          qty: Number(item.quantity) || Number(item.qty) || 1,
          unitPrice: Number(item.unitPrice) || 0,
        }));
      }
    }

    return sanitized;
  },

  /**
   * Process a single sync queue item
   */
  async processSingleItem(item: SyncQueue, db: BusinessDatabase): Promise<SyncResult | undefined> {

    // Resolve backend ID for this entity
    const resolvedBackendId = await this.resolveBackendId(db, item.entityType, item.entityId);
    if (item.entityType === 'product' && item.operation === 'create' && resolvedBackendId) return;

    // Smart operation correction: if 'update' but no backend ID exists, change to 'create'
    let operation = item.operation;
    if (operation === 'update') {
      if (!resolvedBackendId) {
        console.log(`No backend ID found for ${item.entityType}/${item.entityId}, switching to create`);
        operation = 'create';
      }
    }

    const method = this.getMethod(operation);
    
    // For invoices, resolve local customer/product IDs to backend IDs
    let sanitizedData = method !== "DELETE" 
      ? this.sanitizePayload(item.entityType, item.data as Record<string, unknown>)
      : undefined;

    if (item.entityType === 'product' && operation === 'create' && sanitizedData) {
      sanitizedData.offlineId = item.entityId;
    }
    if (item.entityType === 'product' && operation === 'update' && sanitizedData) {
      if (!Object.keys(sanitizedData).length) return;
      if (sanitizedData.unitCost !== undefined) {
        const data = item.data as CostEdit;
        if (!data.costRequestId) {
          // Older queues have no reviewed version. Never substitute today's
          // catalog version for what the owner actually saw.
          data.costRequestId = generateId();
          await db.syncQueue.update(item.id!, { data });
        }
        sanitizedData.costRequestId = data.costRequestId;
        if (data.expectedCostVersion && !data.expectedCostVersion.startsWith("pending:")) {
          sanitizedData.expectedCostVersion = data.expectedCostVersion;
        }
      }
    }
    
    if (item.entityType === 'invoice' && sanitizedData) {
      const snapshot = item.data as Record<string, unknown>;
      if (operation === 'create' || snapshot.taxRate !== undefined) {
        Object.assign(sanitizedData, localInvoiceTax(snapshot));
      }
      if (operation === 'create' && typeof snapshot.currencyCode === 'string' && snapshot.currencyCode) {
        sanitizedData.currencyCode = snapshot.currencyCode;
      }
      sanitizedData = await this.resolveInvoiceIds(db, sanitizedData);
    }
    
    // For payments, resolve invoiceId and use nested endpoint
    let endpoint: string;
    if (item.entityType === 'payment' && item.data) {
      const paymentData = item.data as { invoiceId?: string };
      if (paymentData.invoiceId) {
        // Resolve local invoiceId to backend invoiceId
        const backendInvoiceId = await this.resolveBackendId(db, 'invoice', paymentData.invoiceId);
        if (backendInvoiceId) {
          endpoint = `/invoices/${backendInvoiceId}/payments`;
          if (operation === 'delete') {
            const backendPaymentId = await this.resolveBackendId(db, 'payment', item.entityId);
            endpoint = `/invoices/${backendInvoiceId}/payments/${backendPaymentId || item.entityId}`;
          }
          // Update sanitizedData with backend invoiceId
          if (sanitizedData) {
            delete (sanitizedData as Record<string, unknown>).invoiceId; // Backend doesn't need invoiceId in body
            if (operation === 'create') sanitizedData.idempotencyKey = item.entityId;
          }
        } else {
          throw new Error(`Cannot sync payment: invoice ${paymentData.invoiceId} not synced yet`);
        }
      } else {
        throw new Error('Payment missing invoiceId');
      }
    } else {
      // Use resolved backend ID for update/delete, local ID for create
      const endpointId = (operation === 'update' || operation === 'delete') && resolvedBackendId
        ? resolvedBackendId
        : item.entityId;
      endpoint = this.getEndpoint(item.entityType, endpointId, operation);
    }

    if (authService.getCacheScope() !== db.cacheScope) throw new Error("Sesi usaha telah berubah.");
    const response = await authService.fetchWithAuth(endpoint, {
      method,
      body: sanitizedData ? JSON.stringify(sanitizedData) : undefined,
    });

    // The server already accepted this create and the owner subsequently deleted it.
    if (response.status === 410 && operation === 'create' && item.entityType === 'product') return;
    if (operation === 'delete' && item.entityType === 'product') {
      if (response.status === 409) throw new ProductDeletionBlocked();
      if (response.status === 404) return; // A previous delete may have lost its response.
    }
    if (operation === 'update' && item.entityType === 'product' && response.status === 409) {
      const error = await response.clone().json().catch(() => null);
      if (sanitizedData?.trackStock === false && error?.code === 'PRODUCT_IN_USE') throw new TrackingChangeBlocked();
      if (sanitizedData?.unitCost !== undefined && error?.code === 'PRODUCT_COST_CHANGED' && db.ownerCatalog &&
          error.current?.businessId === db.businessId && error.current.id === resolvedBackendId && error.current.costVersion) {
        throw new CostChangeBlocked(error.current);
      }
    }
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`API error ${response.status}: ${errorText}`);
    }

    if (item.entityType === "product" && operation !== "delete") {
      const product: ServerProduct = (await response.json()).data;
      if (!product?.id || product.businessId !== db.businessId ||
          (operation === "update" && product.id !== resolvedBackendId)) throw new Error("Product not confirmed");
      return { product, backendId: operation === "create" ? product.id : undefined };
    }
    if (operation === "create") {
      const result = await response.json();
      return { backendId: result.data?.id ?? result.id };
    }
  },

  /**
   * Resolve local ID to backend ID
   */
  async resolveBackendId(db: BusinessDatabase, entityType: string, localId: string): Promise<string | null> {
    const mapping = await db.idMappings
      .where('[entityType+localId]')
      .equals([entityType, localId])
      .first();
    return mapping?.backendId || null;
  },
  
  /**
   * Resolve local IDs in invoice payload to backend IDs
   */
  async resolveInvoiceIds(db: BusinessDatabase, data: Record<string, unknown>): Promise<Record<string, unknown>> {
    const resolved = { ...data };
    
    // Resolve customerId
    if (resolved.customerId && typeof resolved.customerId === 'string') {
      const backendCustomerId = await this.resolveBackendId(db, 'customer', resolved.customerId);
      if (backendCustomerId) {
        resolved.customerId = backendCustomerId;
      }
    }
    
    // Resolve productIds in items
    if (Array.isArray(resolved.items)) {
      resolved.items = await Promise.all(
        (resolved.items as Record<string, unknown>[]).map(async (item) => {
          if (item.productId && typeof item.productId === 'string') {
            const backendProductId = await this.resolveBackendId(db, 'product', item.productId);
            return { ...item, productId: backendProductId || item.productId };
          }
          return item;
        })
      );
    }
    
    return resolved;
  },

  /**
   * Get API endpoint for entity type
   */
  getEndpoint(entityType: string, entityId: string, operation: string): string {
    const baseEndpoints: Record<string, string> = {
      customer: "/customers",
      product: "/products",
      invoice: "/invoices",
      payment: "/payments",
    };

    const base = baseEndpoints[entityType] || `/${entityType}s`;

    switch (operation) {
      case "create":
        return base;
      case "update":
      case "delete":
        return `${base}/${entityId}`;
      default:
        return base;
    }
  },

  /**
   * Get HTTP method for operation
   */
  getMethod(operation: string): string {
    switch (operation) {
      case "create":
        return "POST";
      case "update":
        return "PATCH";
      case "delete":
        return "DELETE";
      default:
        return "POST";
    }
  },
};
