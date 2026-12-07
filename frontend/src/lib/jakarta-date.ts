export const jakartaDay = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Jakarta", year: "numeric", month: "2-digit", day: "2-digit",
});

export function defaultReportPeriod(now: Date) {
  const to = jakartaDay.format(now);
  const [year, month, day] = to.split("-").map(Number);
  const previousMonthEnd = new Date(Date.UTC(year, month - 1, 0));
  previousMonthEnd.setUTCDate(Math.min(day, previousMonthEnd.getUTCDate()));
  return { from: previousMonthEnd.toISOString().slice(0, 10), to };
}
