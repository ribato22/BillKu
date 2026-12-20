import { authService } from "../auth";
import { getBusinessDb, generateId, withBusinessLock, type Product } from "./index";
import { refreshProducts, type ServerProduct } from "./remote-cache";

export function productInUse(product: Product) {
  return !!product.deletionBlocked || !!product.currentStock || !!product.archivedAt;
}

export const productService = {
  // Get all products
  async getAll(requireFresh = false): Promise<Product[]> {
    await refreshProducts(requireFresh);
    return getBusinessDb().products.orderBy("name").toArray();
  },

  // Get active products only
  async getActive(): Promise<Product[]> {
    return (await this.getAll()).filter(product => product.isActive && !product.archivedAt);
  },

  async getActiveServerProducts() {
    const active = await this.getActive();
    const mappings = await getBusinessDb().idMappings.where("[entityType+localId]")
      .anyOf(active.map(product => ["product", product.id!])).toArray();
    const ids = new Map(mappings.map(row => [row.localId, row.backendId]));
    return active.flatMap(product => {
      const id = ids.get(product.id!);
      return id ? [{ id, name: product.name, price: product.price, unit: product.unit }] : [];
    });
  },

  // Get product by ID
  async getById(id: string): Promise<Product | undefined> {
    return getBusinessDb().products.get(id);
  },

  // Search products
  async search(query: string): Promise<Product[]> {
    const lowerQuery = query.toLowerCase();
    return getBusinessDb().products
      .filter(
        (p) =>
          p.name.toLowerCase().includes(lowerQuery) ||
          p.sku?.toLowerCase().includes(lowerQuery) === true ||
          p.description?.toLowerCase().includes(lowerQuery) === true
      )
      .toArray();
  },

  // Create new product
  async create(
    data: Omit<Product, "id" | "createdAt" | "updatedAt" | "syncStatus">
  ): Promise<Product> {
    const db = getBusinessDb();
    return db.transaction("rw", db.products, db.syncQueue, async () => {
      const now = new Date();
      const product: Product = {
        ...data,
        id: generateId(),
        createdAt: now,
        updatedAt: now,
        syncStatus: "pending",
      };

      await db.products.add(product);

      // Add to sync queue
      await db.syncQueue.add({
        entityType: "product",
        entityId: product.id!,
        operation: "create",
        data: product,
        createdAt: now,
        attempts: 0,
      });

      return product;
    });
  },

  // Update product
  async update(
    id: string,
    data: Partial<Omit<Product, "id" | "createdAt" | "syncStatus">>
  ): Promise<Product | undefined> {
    const db = getBusinessDb();
    return db.transaction("rw", db.products, db.syncQueue, async () => {
      const now = new Date();
      const updateData = {
        ...data,
        updatedAt: now,
        syncStatus: "pending" as const,
      };

      await db.products.update(id, updateData);

      // Add to sync queue
      await db.syncQueue.add({
        entityType: "product",
        entityId: id,
        operation: "update",
        data: updateData,
        createdAt: now,
        attempts: 0,
      });

      return db.products.get(id);
    });
  },

  // Archive decisions require the server identity. Never put them in the offline queue.
  async setArchived(id: string, archived: boolean) {
    const db = getBusinessDb();
    return withBusinessLock(db.cacheScope, async () => {
      const [product, mapping, queued] = await Promise.all([
        db.products.get(id),
        db.idMappings.where("[entityType+localId]").equals(["product", id]).first(),
        db.syncQueue.where("entityId").equals(id).count(),
      ]);
      if (!db.ownerCatalog || authService.getCacheScope() !== db.cacheScope || !navigator.onLine ||
          !mapping || !product || queued || product.syncStatus !== "synced") throw new Error("Product not ready");
      if (Boolean(product.archivedAt) === archived) return;
      const path = "/products/" + encodeURIComponent(mapping.backendId);
      const read = async (response: Response) => {
        if (!response.ok) throw new Error("Archive status unknown");
        const row: ServerProduct = (await response.json()).data;
        if (row.id !== mapping.backendId || row.businessId !== db.businessId || row.archivedAt === undefined ||
            Boolean(row.archivedAt) !== archived || authService.getCacheScope() !== db.cacheScope) throw new Error("Archive not confirmed");
        return row;
      };
      let result: ServerProduct;
      try {
        result = await read(await authService.fetchWithAuth(path + "/archive", {
          method: "PATCH", body: JSON.stringify({ archived }),
        }));
      } catch {
        // The server may already have committed. Read the status without sending another PATCH.
        if (!navigator.onLine || authService.getCacheScope() !== db.cacheScope) throw new Error("Archive status unknown");
        result = await read(await authService.fetchWithAuth(path, { cache: "no-store" }));
      }
      await db.products.update(id, { archivedAt: result.archivedAt, deletionBlocked: result.deletionBlocked });
    });
  },

  // Hard delete product
  async hardDelete(id: string): Promise<void> {
    const db = getBusinessDb();
    return db.transaction("rw", db.products, db.syncQueue, async () => {
      // A product can still become protected after this device goes offline.
      const product = await db.products.get(id);
      if (!product) return;
      if (productInUse(product) || product.syncStatus !== "synced") throw new Error("Product protected");
      await db.syncQueue.add({
        entityType: "product",
        entityId: id,
        operation: "delete",
        data: product,
        createdAt: new Date(),
        attempts: 0,
      });

      await db.products.delete(id);
    });
  },

  // Get products with pending sync status
  async getPendingSync(): Promise<Product[]> {
    return getBusinessDb().products.where("syncStatus").equals("pending").toArray();
  },

  // Mark product as synced
  async markSynced(id: string): Promise<void> {
    await getBusinessDb().products.update(id, { syncStatus: "synced" });
  },

  // Get product count
  async count(): Promise<number> {
    return getBusinessDb().products.count();
  },

  // Format price for display (Indonesian Rupiah)
  formatPrice(price: number): string {
    return new Intl.NumberFormat("id-ID", {
      style: "currency",
      currency: "IDR",
      minimumFractionDigits: 0,
    }).format(price);
  },
};
