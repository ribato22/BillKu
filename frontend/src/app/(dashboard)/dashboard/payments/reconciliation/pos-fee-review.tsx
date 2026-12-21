"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { ReceiptText } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { Filters } from "./ledger-filters";
import { base, money, Pagination, useLedgerPage } from "./reconciliation";

type Finding = {
  id: string; accountId: string; account: string; reference: string; date: string; closed: boolean;
  currencyCode: string; currencyMinorUnit: number; fee: number | string; refundCount: number;
  refund: number | string; refundDate: string; receiptNumber: string;
};

type Props = { revision: number; openEntry: (filters: Filters) => void };

export function PosFeeReview({ revision, openEntry }: Props) {
  const [open, setOpen] = useState(false);
  const id = useLocale() === "id";
  return <div className="space-y-2">
    <Button type="button" size="sm" variant="outline" aria-expanded={open} onClick={() => setOpen(!open)}>
      <ReceiptText aria-hidden="true" />{id ? "Periksa biaya QRIS" : "Check QRIS fees"}
    </Button>
    {open && <FeeList key={revision} revision={revision} openEntry={filters => {
      setOpen(false);
      openEntry(filters);
    }} />}
  </div>;
}

function FeeList({ revision, openEntry }: Props) {
  const locale = useLocale();
  const t = (id: string, en: string) => locale === "id" ? id : en;
  const ledger = useTranslations("bankReconciliation");
  const common = useTranslations("common");
  const [page, setPage] = useState(1);
  const [retry, setRetry] = useState(0);
  const result = useLedgerPage<Finding>(base + "/pos-fee-review?page=" + page, revision + retry);
  const date = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" });
  return <section aria-label={t("Pemeriksaan biaya QRIS", "QRIS fee review")}
    className="bk-paper min-w-0 space-y-3 p-4 text-sm wrap-anywhere">
    <p>{t("Cocokkan dengan bukti penyedia. Daftar ini menyoroti biaya yang mungkin mencakup refund dalam 31 hari sebelum pencairan atau pada hari yang sama. Tidak ada catatan yang diubah.",
      "Check the provider statement. These fees may include a refund from the payout day or the preceding 31 days. No records have been changed.")}</p>
    {!result ? <p role="status">{ledger("loading")}</p> : result.error ? <p role="alert">{ledger("loadError")}{" "}
      <Button type="button" variant="outline" size="sm" onClick={() => setRetry(retry + 1)}>{common("refresh")}</Button>
    </p> : !result.total ? <p role="status">{t("Tidak ada potensi kecocokan.", "No potential matches.")}</p> : <>
      <h3 className="font-semibold">{t("Pencairan untuk ditinjau", "Payouts to review")} ({result.total})</h3>
      <ul className="divide-y">
        {result.data.map(item => <li key={item.id} className="grid min-w-0 gap-2 py-3 sm:grid-cols-[minmax(0,1fr)_auto]">
          <div className="min-w-0 space-y-1">
            <p className="font-medium">{item.account} · {item.reference}</p>
            <p>{date.format(new Date(item.date))} WIB · {t("Biaya tercatat", "Recorded fee")}{" "}
              <strong className="bk-amount">{money(item.fee, item, locale)}</strong></p>
            <p>{t("Kemungkinan refund", "Potential refunds")} ({item.refundCount}) · {t("Terbaru", "Latest")}{" "}
              <span className="bk-amount">{money(item.refund, item, locale)}</span></p>
            <p className="text-muted-foreground">{date.format(new Date(item.refundDate))} WIB · {item.receiptNumber}</p>
            {item.closed && <p className="font-medium">{t("Tanggal pencairan sudah dikunci.", "The payout date is locked.")}</p>}
          </div>
          <Button type="button" variant="outline" size="sm" onClick={() => openEntry({
            accountId: item.accountId, from: item.date, to: item.date, q: item.reference, direction: "incoming",
          })}>{t("Lihat mutasi", "View entry")}</Button>
        </li>)}
      </ul>
      <Pagination total={result.total} page={page} onPage={setPage} />
    </>}
  </section>;
}
