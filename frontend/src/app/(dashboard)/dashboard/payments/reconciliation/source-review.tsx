import Link from "next/link";
import { useId } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { BankDate, money, type BankEntry, type SourceWarning } from "./reconciliation";

export function SourceReview({ entry, warning, checked, onChange, disabled, onMatch }: {
  entry: BankEntry; warning: SourceWarning; checked: boolean; onChange: (value: boolean) => void;
  disabled: boolean; onMatch?: () => void;
}) {
  const locale = useLocale();
  const id = locale === "id";
  const t = useTranslations("bankRecords");
  const hint = useId();
  const transfer = warning.records.some(r => r.kind === "internalIn");
  const refund = warning.records.some(r => r.kind === "supplierRefund");
  return <section className="min-w-0 space-y-2 rounded-md border border-amber-500/60 p-3 text-sm wrap-anywhere">
    <div id={hint}>
      <h3 role="alert" className="font-semibold text-amber-900 dark:text-amber-200">
        {id ? "Periksa sumber dana" : "Check the source of this deposit"}
      </h3>
      <p>{id ? "Jika ini transaksi yang sama, jangan catat sebagai pembayaran pelanggan."
        : "If this is the same transaction, do not record a customer payment."}</p>
      <ul className="divide-y">
        {warning.records.map((record, index) => <li key={index} className="py-2">
          <p className="font-medium">{record.kind === "pos" ? (id ? "Penjualan kasir" : "POS sale") : t(record.kind)} · {record.label}</p>
          {record.possibleFee && <p className="tabular-nums">
            {id ? "Dana keluar " : "Debit "}
            {money(record.possibleFee.debit, { currencyCode: entry.currencyCode, currencyMinorUnit: record.possibleFee.currencyMinorUnit }, locale)}
            {id ? " · Kemungkinan biaya admin " : " · Possible bank fee "}
            {money(record.possibleFee.amount, { currencyCode: entry.currencyCode, currencyMinorUnit: record.possibleFee.currencyMinorUnit }, locale)}
          </p>}
          <BankDate date={record.date} statementDate={entry.date} />
        </li>)}
      </ul>
    </div>
    {warning.records.some(r => r.kind === "pos") && <p className="font-medium">
      {id ? "Jika ini penjualan kasir, kembali ke mutasi lalu tautkan struk agar kas tidak dihitung dua kali." :
        "For a POS sale, return to the bank entry and link the receipt to avoid counting it twice."}
    </p>}
    {!disabled && transfer && <Link prefetch={false}
      href={"/dashboard/reports/balance-sheet?currencyCode=" + encodeURIComponent(entry.currencyCode)}
      className="flex min-h-11 items-center font-medium text-primary underline underline-offset-4">
      {id ? "Periksa transfer di Neraca → Buku kas" : "Review transfers in Balance sheet → Cash book"}
    </Link>}
    {!disabled && refund && onMatch && <Button type="button" variant="outline" className="min-h-11"
      onClick={onMatch}>{t("select")}</Button>}
    <label className="flex min-h-11 cursor-pointer items-center gap-3 border-t pt-2 font-medium">
      <input type="checkbox" className="size-5 shrink-0 accent-primary" checked={checked} disabled={disabled}
        aria-describedby={hint} onChange={event => onChange(event.target.checked)} />
      {id ? "Saya sudah memeriksa bukti. Ini pembayaran pelanggan yang berbeda."
        : "I checked the evidence. This is a separate customer payment."}
    </label>
  </section>;
}
