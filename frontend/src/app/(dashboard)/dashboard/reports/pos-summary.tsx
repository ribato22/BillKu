import { useLocale } from "next-intl";
import { formatMoney, type MinorAmount } from "@/lib/money";

export interface PosFigures {
  posCount?: number;
  posReturnCount?: number;
  posRefunds?: MinorAmount;
  posRevenue?: MinorAmount;
  posTaxCollected?: MinorAmount;
  posCostOfGoodsSold?: MinorAmount;
  missingPosCount?: number;
  legacyPosCount?: number;
}

export function LegacyReceipts({ count }: { count?: number }) {
  const id = useLocale() === "id";
  if (!count) return null;
  return <p role="status" className="rounded-md border border-amber-400/60 bg-amber-50 p-3 text-sm text-amber-950 dark:bg-amber-950 dark:text-amber-100">
    {id ? `${count} struk kasir lama belum memiliki informasi mata uang yang lengkap. Nilainya tidak masuk dalam total. Periksa struk asli sebelum memakai laporan ini.` :
      `${count} older POS receipt(s) have incomplete currency details and are excluded from totals. Check the original receipts before using this report.`}
  </p>;
}

export function PosSummary({ data, code, digits }: { data: PosFigures; code: string; digits: number }) {
  const id = useLocale() === "id";
  if (!data.posCount && !data.posReturnCount) return null;
  const money = (value?: MinorAmount) => value == null ? "—" : formatMoney(value, code, digits);
  const title = id ? "Penjualan kasir" : "POS sales";
  const rows = [
    [id ? "Pendapatan sebelum pajak" : "Revenue before tax", money(data.posRevenue)],
    [id ? "Pajak diterima" : "Tax collected", money(data.posTaxCollected)],
    [data.missingPosCount ? (id ? "HPP yang diketahui" : "Known cost of sales") :
      (id ? "Harga pokok penjualan" : "Cost of sales"), money(data.posCostOfGoodsSold)],
  ];
  if (data.posReturnCount) rows.push([id ? "Dana yang dikembalikan" : "Refunds issued", money(data.posRefunds)]);
  return <section aria-label={title} className="space-y-2 border-y border-dashed py-3 text-sm">
    <div className="flex flex-wrap items-baseline justify-between gap-2">
      <h3 className="font-semibold">{title}</h3>
      <span className="tabular-nums">
        {data.posCount ?? 0} {id ? "struk" : data.posCount === 1 ? "receipt" : "receipts"}
        {!!data.posReturnCount && <> · {data.posReturnCount} {id ? "retur" : data.posReturnCount === 1 ? "return" : "returns"}</>}
      </span>
    </div>
    <dl className="space-y-1">
      {rows.map(([label, value]) => <div key={label} className="flex flex-wrap items-baseline justify-between gap-x-2">
        <dt className="text-muted-foreground">{label}</dt>
        <dd className="bk-amount ml-auto wrap-anywhere text-right">{value}</dd>
      </div>)}
    </dl>
    <p className="text-xs text-muted-foreground">{data.posReturnCount
      ? (id ? "Pendapatan dan pajak sudah dikurangi retur. Hanya barang yang masuk kembali ke stok yang mengurangi HPP." :
        "Revenue and tax are net of returns. Only restocked goods reduce the cost of sales.")
      : (id ? "Sudah termasuk dalam laporan. HPP mengikuti nilai saat barang terjual." :
        "Included in report totals. Costs are recorded at the time of sale.")}</p>
  </section>;
}
