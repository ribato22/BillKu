import { BadRequestException } from '@nestjs/common';
import { jakartaDateRange, jakartaDay } from '../common/jakarta-calendar';

// A date without a time denotes a full business day in WIB. Explicit timestamps keep their precision.
export function reportDateRange(from?: string, to?: string) {
  const date = (value: string) => {
    const parsed = new Date(value);
    if (!Number.isFinite(parsed.getTime()) ||
        (/^\d{4}-\d{2}-\d{2}$/.test(value) && parsed.toISOString().slice(0, 10) !== value)) {
      throw new BadRequestException('Tanggal laporan tidak valid.');
    }
    return parsed;
  };
  const start = from ? date(from) : undefined;
  const gte = start && from?.length === 10 ? jakartaDateRange(jakartaDay(start)).gte : start;
  const end = to ? date(to) : undefined;
  const lt = end && to?.length === 10 ? jakartaDateRange(jakartaDay(end)).lt : undefined;
  if (gte && (lt ? gte >= lt : end && gte > end)) throw new BadRequestException('Rentang tanggal tidak valid.');
  return { gte, ...(lt ? { lt } : { lte: end }) };
}
