import { useLocale, useTranslations } from "next-intl";
import { Input } from "@/components/ui/input";
import { jakartaDay } from "@/lib/jakarta-date";
import { formatMoney, toMinorUnits } from "@/lib/money";
import type { Book } from "./opening-cash";

export type TransferValues = { sourceId: string; targetId: string; amount: number; fee: number };
export type Transfer = TransferValues & { date: string };
export type StatementDates = { outgoingDate?: string; incomingDate?: string };
type Draft = Pick<Transfer, "sourceId" | "targetId" | "date"> & { nominal: string; charge: string };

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
  const money = (amount: number) => formatMoney(amount, book.currencyCode, book.catalogMinorUnit);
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
