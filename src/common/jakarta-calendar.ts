const dayMs = 86_400_000;
const jakartaOffset = 7 * 3_600_000; // Asia/Jakarta observes UTC+7 year-round.

export function jakartaDay(date: Date) {
  return Math.floor((date.getTime() + jakartaOffset) / dayMs);
}

export function jakartaDateRange(day: number) {
  return { gte: new Date(day * dayMs - jakartaOffset), lt: new Date((day + 1) * dayMs - jakartaOffset) };
}

export function jakartaDateKey(date: Date) {
  return new Date(jakartaDay(date) * dayMs).toISOString().slice(0, 10);
}
