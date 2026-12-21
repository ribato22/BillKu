import { jakartaDay } from "../jakarta-date";
import type { SyncQueue } from "./index";

export function costDay(row: SyncQueue) {
  if (row.proposedDay !== undefined) return row.proposedDay;
  return row.createdAt instanceof Date && Number.isFinite(row.createdAt.getTime()) ? jakartaDay.format(row.createdAt) : null;
}
