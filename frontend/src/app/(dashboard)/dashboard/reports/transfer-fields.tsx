import { useLocale, useTranslations } from "next-intl";
import { z } from "zod";
import { Input } from "@/components/ui/input";
import { jakartaDay } from "@/lib/jakarta-date";
import { formatMoney, toMinorUnits, type MinorAmount } from "@/lib/money";
import type { Book } from "./opening-cash";

export type TransferValues = { sourceId: string; targetId: string; amount: number; fee: number };
export type Transfer = TransferValues & { date: string };
export type StatementDates = { outgoingDate?: string; incomingDate?: string };
type Draft = Pick<Transfer, "sourceId" | "targetId" | "date"> & { nominal: string; charge: string };
const cashAmount = z.union([z.int(), z.string().regex(/^-?\d+$/)]);
export const cashChecks = z.array(z.object({
  id: z.string(), account: z.string(), before: cashAmount, after: cashAmount, alreadyCounted: z.boolean().optional(),
}));
export const cashPreview = z.object({ sourceVersion: z.string().regex(/^[a-f0-9]{64}$/), cashChecks });
export type CashChecks = z.infer<typeof cashChecks>;
const shortage = z.object({
  code: z.literal("INSUFFICIENT_SOURCE_CASH"), account: z.string(),
  available: cashAmount, required: cashAmount, shortage: cashAmount,
});

export function cashWarning(result: unknown, book: Book, t: (id: string, en: string) => string) {
  const parsed = shortage.safeParse(result);
  if (!parsed.success) return null;
  const { account, available, required, shortage: missing } = parsed.data;
  const money = (value: MinorAmount) => formatMoney(value, book.currencyCode, book.catalogMinorUnit);
  return t("Saldo kas tidak cukup di " + account + ". Tersedia " + money(available) + ", perlu " + money(required) +
    ", kurang " + money(missing) + ". Periksa Rekonsiliasi kas fisik di Buku Kas sebelum mencatat transfer yang sudah dilakukan.",
    "Insufficient cash in " + account + ". Available " + money(available) + ", required " + money(required) +
    ", shortfall " + money(missing) + ". Review Cash count reconciliation in the Cash book before recording a completed transfer.");
}

export function AvailableCash({ book, checks }: { book: Book; checks?: CashChecks }) {
  const { t, money } = useTransferCopy(book);
  if (!checks?.length) return null;
  const label = t("Kas tersedia", "Cash available");
  return <section aria-label={label} className="space-y-2 border-l-2 border-primary pl-3">
    <h4 className="font-medium">{label}</h4>
    {checks.map(check => <p key={check.id}>{check.account}
      <b className="block tabular-nums">{money(check.before)} → {money(check.after)}</b>
      {check.alreadyCounted && <span className="text-xs">{t("Mutasi sebelum hitungan terakhir hanya mengubah saldo buku.",
        "This movement predates the latest count and only affects the book balance.")}</span>}
    </p>)}
    <p className="text-xs text-muted-foreground">{t(
      "Mengacu pada hitungan kas terakhir atau saldo awal serta mutasi berikutnya.",
      "Based on the last cash count or opening balance, adjusted for later movements.")}</p>
  </section>;
}

export function TransferDates({ date, outgoingDate, incomingDate }: StatementDates & { date: string }) {
  const t = useTranslations("bankReconciliation");
  const locale = useLocale();
  // These are already WIB calendar days. Preserve the day on devices in other time zones.
  const format = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" });
  const day = (value: string) => <time dateTime={value}>{format.format(new Date(value))} WIB</time>;
  if (!outgoingDate || !incomingDate || (outgoingDate === date && incomingDate === date)) {
    return <p className="text-xs text-muted-foreground">{day(date)}</p>;
  }
  return <dl className="space-y-1 border-l-2 border-amber-400/70 pl-3 text-sm tabular-nums">
    <div className="flex flex-wrap justify-between gap-x-2"><dt>{t("outgoingDate")}</dt><dd>{day(outgoingDate)}</dd></div>
    <div className="flex flex-wrap justify-between gap-x-2"><dt>{t("incomingDate")}</dt><dd>{day(incomingDate)}</dd></div>
    <div className="flex flex-wrap justify-between gap-x-2 font-medium"><dt>{t("bookDate")}</dt><dd>{day(date)}</dd></div>
  </dl>;
}

export function useTransferCopy(book: Book) {
  const id = useLocale() === "id";
  const t = (indonesian: string, english: string) => id ? indonesian : english;
  const name = (key: string) => {
    const row = book.accounts.find(a => a.id === key);
    return row ? (row.kind === "bank" ? "Bank" : t("Kas", "Cash")) + " · " + row.account : "—";
  };
  const money = (amount: MinorAmount) => formatMoney(amount, book.currencyCode, book.catalogMinorUnit);
  return { t, name, money };
}

export function transferDraft(digits: number, row?: Transfer): Draft {
  const input = (amount: number) => {
    const raw = String(amount).padStart(digits + 1, "0");
    return digits ? raw.slice(0, -digits) + "." + raw.slice(-digits) : raw;
  };
  return { sourceId: row?.sourceId ?? "", targetId: row?.targetId ?? "", date: row?.date ?? jakartaDay.format(new Date()),
    nominal: row ? input(row.amount) : "", charge: row ? input(row.fee) : "" };
}

export function parseTransfer(book: Book, draft: Draft) {
  const { sourceId, targetId, date, nominal, charge } = draft;
  const amount = toMinorUnits(nominal.trim().replace(",", "."), book.catalogMinorUnit);
  const fee = charge.trim() ? toMinorUnits(charge.trim().replace(",", "."), book.catalogMinorUnit) : 0;
  const today = jakartaDay.format(new Date());
  const validDate = !!date && date <= today && [sourceId, targetId].every(id =>
    !id || book.accounts.some(a => a.id === id && a.date <= date));
  const validAmount = amount > 0 && Number.isSafeInteger(amount + fee);
  const valid = !!sourceId && !!targetId && sourceId !== targetId && validDate && validAmount;
  return { values: { sourceId, targetId, amount, fee }, valid, validDate, validAmount, today };
}

export function TransferFields({ book, draft, update, fixedDate = false }: {
  book: Book; draft: Draft; update: (next: Draft) => void; fixedDate?: boolean;
}) {
  const { t, name } = useTransferCopy(book);
  const { currencyCode, catalogMinorUnit: digits } = book;
  const { sourceId, targetId, date, nominal, charge } = draft;
  const { validDate, validAmount, today } = parseTransfer(book, draft);
  const select = (source: boolean) => <label className="block min-w-0 space-y-1 font-medium">
    {source ? t("Rekening asal", "From account") : t("Rekening tujuan", "To account")}
    <select className="block h-11 w-full min-w-0 rounded-md border bg-background px-2 text-base"
      value={source ? sourceId : targetId} onChange={event => {
        const key = event.target.value;
        update(source ? { ...draft, sourceId: key, targetId: key === targetId ? "" : targetId } : { ...draft, targetId: key });
      }}>
      <option value="">{t("Pilih rekening", "Choose account")}</option>
      {book.accounts.filter(a => (source || a.id !== sourceId) && (!fixedDate || a.date <= date))
        .map(a => <option key={a.id} value={a.id}>{name(a.id)}</option>)}
    </select>
  </label>;
  return <>
    {select(true)}{select(false)}
    {!fixedDate && <label className="block space-y-1 font-medium">{t("Tanggal transfer (WIB)", "Transfer date (WIB)")}
      <Input type="date" className="h-11" value={date} max={today} onChange={event => update({ ...draft, date: event.target.value })} aria-invalid={!validDate} />
    </label>}
    {!validDate && <p role="alert">{t("Pilih tanggal sejak kedua rekening aktif sampai hari ini.", "Use a date when both accounts are active, through today.")}</p>}
    <label className="block space-y-1 font-medium">{t("Nominal transfer", "Transfer amount")} ({currencyCode})
      <Input className="h-11" inputMode="decimal" maxLength={40} value={nominal} placeholder="0" onChange={event => update({ ...draft, nominal: event.target.value })} />
    </label>
    <label className="block space-y-1 font-medium">{t("Biaya administrasi", "Bank fee")} ({currencyCode})
      <Input className="h-11" inputMode="decimal" maxLength={40} value={charge} placeholder="0" onChange={event => update({ ...draft, charge: event.target.value })} />
    </label>
    {nominal && !validAmount && <p role="alert">{t(
      "Nominal harus positif. Masukkan biaya mulai 0. Maksimal " + digits + " desimal tanpa pemisah ribuan.",
      "Use a positive transfer and a nonnegative fee. Up to " + digits + " decimals without thousands separators.")}</p>}
  </>;
}
