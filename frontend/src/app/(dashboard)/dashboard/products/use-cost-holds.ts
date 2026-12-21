import { useEffect, useState } from "react";
import { liveQuery } from "dexie";
import { getBusinessDb, type Product } from "@/lib/db";
import { costDay } from "@/lib/db/cost-day";

type Holds = { conflicts: Product[]; pending: number };

// Read both tables in one snapshot. Conflict resolution may move the same
// proposal back to the queue while another tab is reviewing month-end.
export function readCostHolds(month?: string) {
  const db = getBusinessDb();
  if (!db.ownerCatalog) throw Error("Owner catalog unavailable");
  const relevant = (day?: string | null) => !month || !day || day.slice(0, 7) <= month;
  return db.transaction("r", db.products, db.syncQueue, async () => {
    const conflicts = await db.products.filter(product =>
      !!product.costConflict && relevant(product.costConflict.proposedDay)).toArray();
    const pending = await db.syncQueue.filter(row => row.entityType === "product" && row.operation !== "delete" &&
      (row.data as Partial<Product> | null)?.unitCost !== undefined && relevant(costDay(row))).count();
    return { conflicts, pending };
  });
}

export function useCostHolds(month?: string) {
  const [holds, setHolds] = useState<Holds | null>();
  useEffect(() => {
    const subscription = liveQuery(() => readCostHolds(month)).subscribe({
      next: setHolds, error: () => setHolds(null),
    });
    return () => subscription.unsubscribe();
  }, [month]);
  return holds;
}
