"use client";

import { useState, useSyncExternalStore } from "react";
import { useLocale } from "next-intl";
import { Check, Copy, Printer, Share2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { methodLabel, money, shiftTime, type Sale, type Translate } from "./types";
import styles from "./receipt-print.module.css";

const subscribe = () => () => {};
const canShare = () => typeof navigator.share === "function" &&
  (!navigator.canShare || navigator.canShare({ text: "BillKu" }));

// Only customer-facing fields go into the text and printed receipt. Amounts
// come from the posted sale, even when prices have changed since this shift.
function receiptLines(sale: Sale, t: Translate) {
  const items = sale.items.map(line => ({
    name: line.productName.replace(/\s+/g, " "),
    details: line.qty + " × " + money(sale, line.unitPrice) +
      (BigInt(line.discount) ? " − " + money(sale, line.discount) : ""),
    amount: money(sale, line.amount),
  }));
  const totals = [
    ["Subtotal", money(sale, sale.subtotal)],
    ...(BigInt(sale.discount) ? [[t("Diskon transaksi", "Cart discount"), "−" + money(sale, sale.discount)]] : []),
    ...(BigInt(sale.taxAmount) ? [[t("Pajak", "Tax"), money(sale, sale.taxAmount)]] : []),
    ["Total", money(sale, sale.total)],
    [t("Metode", "Payment"), methodLabel(sale.paymentMethod, t)],
  ];
  if (sale.paymentMethod === "cash" && sale.cashReceived != null) {
    totals.push([t("Uang diterima", "Cash received"), money(sale, sale.cashReceived)]);
    if (sale.changeAmount != null) totals.push([t("Kembalian", "Change"), money(sale, sale.changeAmount)]);
  }
  if (sale.hasReturns) {
    const refunded = sale.refundedTotal ?? 0;
    totals.push([t("Refund retur", "Refund"), "−" + money(sale, refunded)],
      [t("Setelah retur", "Net after returns"), money(sale, String(BigInt(sale.total) - BigInt(refunded)))]);
  }
  return { items, totals };
}

export function PosReceipt({ sale, businessName, onClose, onManage }: {
  sale: Sale; businessName: string; onClose: () => void; onManage?: () => void;
}) {
  const locale = useLocale();
  const t: Translate = (id, en) => locale === "id" ? id : en;
  const [paper, setPaper] = useState("58");
  const [action, setAction] = useState<"sharing" | "copying" | "copied" | "manual" | "failed" | null>(null);
  const shareable = useSyncExternalStore(subscribe, canShare, () => false);
  const busy = action === "sharing" || action === "copying";
  const title = t("Struk kasir", "Sales receipt");
  const status = sale.voidedAt ? t("Struk dibatalkan", "Voided receipt")
    : sale.correctedAt ? t("Struk dikoreksi", "Corrected receipt") : "";
  const date = shiftTime(sale.createdAt, locale);
  const thanks = sale.voidedAt ? t("Tidak berlaku", "Invalid receipt") : t("Terima kasih", "Thank you");
  const legacy = !sale.currencyCode || sale.currencyMinorUnit == null;
  const { items, totals } = receiptLines(sale, t);
  const text = [
    businessName.replace(/\s+/g, " "), title + " · " + sale.receiptNumber, date, ...(status ? [status] : []),
    ...items.map(line => line.name + "\n" + line.details + " = " + line.amount),
    ...totals.map(row => row.join("  ")), thanks,
  ].join("\n");

  async function share() {
    setAction("sharing");
    try {
      await navigator.share({ title: title + " " + sale.receiptNumber, text });
      setAction(null);
    } catch (error) {
      setAction(error instanceof Error && error.name === "AbortError" ? null : "failed");
    }
  }

  async function copy() {
    setAction("copying");
    try {
      await navigator.clipboard.writeText(text);
      setAction("copied");
    } catch {
      setAction("manual");
    }
  }

  const copyLabel = t("Salin struk", "Copy receipt");
  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent className={styles.shell + " flex max-h-[94dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-md"}>
      <div className="shrink-0 border-b px-4 py-3 pr-12 print:hidden">
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription className="bk-code mt-1">{sale.receiptNumber}</DialogDescription>
      </div>
      <div className={styles.desk + " bk-desk min-h-0 overflow-y-auto p-3 sm:p-5"}>
        <article data-paper={paper} className="bk-paper bk-tear px-4 py-6 text-sm wrap-anywhere">
          <header className="text-center">
            <p className="text-lg font-bold tracking-tight">{businessName}</p>
            <p className="bk-code mt-1">{sale.receiptNumber}</p>
            <p className="text-xs text-muted-foreground">{date}</p>
            {status && <p className={"mt-2 font-semibold " + (sale.voidedAt ? "text-destructive" : "text-primary")}>{status}</p>}
          </header>
          {legacy && <p role="status" className="mt-3 border-y py-3">
            {t("Mata uang struk lama belum lengkap. Periksa struk asli untuk melihat nominal.",
              "This older sale is missing currency details. Check the original receipt for amounts.")}
          </p>}
          <ol className="mt-4 space-y-2 border-y border-dashed py-3">
            {items.map((item, i) => <li key={sale.items[i].id}>
              <p className="font-medium">{item.name}</p>
              <div className="bk-amount flex flex-wrap items-baseline justify-between gap-x-2">
                <span className="text-xs text-muted-foreground">{item.details}</span>
                <span className="ml-auto text-right">{item.amount}</span>
              </div>
            </li>)}
          </ol>
          <dl className="bk-amount mt-3 space-y-1">
            {totals.map(([label, amount]) => <div key={label} data-total={label === "Total"}
              className={"flex flex-wrap items-baseline justify-between gap-x-2 " +
                (label === "Total" ? "my-2 border-y py-2 text-lg font-bold" : "")}>
              <dt>{label}</dt><dd className="ml-auto text-right">{amount}</dd>
            </div>)}
          </dl>
          <footer className="mt-4 text-center text-xs text-muted-foreground">{thanks}</footer>
        </article>
      </div>
      <div className="shrink-0 space-y-2 border-t p-3 print:hidden">
        {!legacy && !sale.voidedAt && <>
          <div className="flex gap-2">
            <select className="min-h-11 min-w-0 flex-1 rounded-md border bg-card px-2 text-base"
              aria-label={t("Lebar kertas", "Paper width")} value={paper} onChange={event => setPaper(event.target.value)}>
              <option value="58">58 mm</option><option value="80">80 mm</option>
            </select>
            <Button className="grow" type="button" variant="outline" onClick={() => window.print()}>
              <Printer aria-hidden />{t("Cetak struk", "Print receipt")}
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            {t("Pilih kertas " + paper + " mm di pengaturan printer.", "Select " + paper + " mm in printer settings.")}
          </p>
          {action === "failed" && <p role="alert" className="text-sm">
            {t("Tidak bisa membagikan struk. Gunakan tombol salin.", "Could not share. Use the copy button.")}
          </p>}
          {action === "manual" && <label className="block text-xs">
            {t("Pilih dan salin teks struk.", "Select and copy the receipt text.")}
            <textarea readOnly rows={2} className="mt-1 block w-full rounded border p-1 text-base" value={text}
              onFocus={event => event.currentTarget.select()} />
          </label>}
          {action === "copied" && <p role="status" className="text-sm">{t("Struk disalin.", "Receipt copied.")}</p>}
        </>}
        <div className="flex flex-wrap gap-2">
          {!legacy && !sale.voidedAt && <>
            {shareable && <Button type="button" variant="outline" className="grow" disabled={busy} onClick={share}>
              <Share2 aria-hidden />{t("Bagikan struk", "Share receipt")}
            </Button>}
            <Button type="button" variant="outline" size={shareable ? "icon" : "default"}
              className={shareable ? "" : "grow"} title={copyLabel} aria-label={copyLabel} disabled={busy} onClick={copy}>
              {action === "copied" ? <Check aria-hidden /> : <Copy aria-hidden />}{!shareable && copyLabel}
            </Button>
          </>}
          {!legacy && onManage && <Button type="button" variant="outline" className="grow" disabled={busy} onClick={onManage}>
            {t("Kelola struk", "Manage receipt")}
          </Button>}
          <Button type="button" className="grow" onClick={onClose}>{t("Selesai", "Done")}</Button>
        </div>
      </div>
    </DialogContent>
  </Dialog>;
}
