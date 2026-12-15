import Link from "next/link";
import { useLocale } from "next-intl";
import { Input } from "@/components/ui/input";
import { exactMinorUnits, formatMoney, type MinorAmount } from "@/lib/money";

type CashReconciliation = {
  opening: MinorAmount; openingAdjustments: MinorAmount; netFlow: MinorAmount;
  expected: MinorAmount; actual: MinorAmount; difference: MinorAmount;
};

export type ClosingCheck = {
  currencyCode: string; currencyMinorUnit: number;
  cashReconciliation?: CashReconciliation;
  stock: { id: string; name: string; reason: "history" | "cost" }[];
  accounts: {
    id: string; account: string; kind: "bank" | "cash"; balance: MinorAmount;
    statementBalance?: MinorAmount; actual?: MinorAmount;
  }[];
  unassignedCount: number; unassignedBalance: MinorAmount; difference: MinorAmount;
};
export type CashCount = { accountId: string; amount: string };
type Values = Record<string, string>;

function cashAmount(value: string, digits: number) {
  if (!value.trim()) return undefined;
  const amount = exactMinorUnits(value.trim().replace(",", "."), digits);
  return amount && amount.length <= 30 ? amount : null;
}

export function reviewCash(checks: ClosingCheck[] | undefined, inputs: Values) {
  const counts: CashCount[] = [];
  let invalid = false, different = false, mismatch = false;
  for (const check of checks ?? []) {
    if (check.cashReconciliation && BigInt(check.cashReconciliation.difference) !== BigInt(0)) mismatch = true;
    for (const account of check.accounts) {
      if (account.kind !== "cash") continue;
      const amount = cashAmount(inputs[account.id] ?? "", check.currencyMinorUnit);
      if (amount === undefined) continue;
      if (amount === null) { invalid = true; continue; }
      counts.push({ accountId: account.id, amount });
      if (BigInt(amount) !== BigInt(account.balance)) different = true;
    }
  }
  return { counts, invalid, different, mismatch };
}

function CashComparison({ amounts, currencyCode, money, archived }: {
  amounts: CashReconciliation; currencyCode: string; money: (amount: MinorAmount) => string; archived?: boolean;
}) {
  const id = useLocale() === "id";
  const t = (indonesian: string, english: string) => id ? indonesian : english;
  const mismatch = BigInt(amounts.difference) !== BigInt(0);
  const rows: [string, MinorAmount][] = [
    [t("Kas akhir bulan lalu", "Previous month-end cash"), amounts.opening],
    [t("Saldo awal baru", "New opening balances"), amounts.openingAdjustments],
    [t("Arus kas bersih", "Net cash flow"), amounts.netFlow],
    [t("Kas yang diharapkan", "Expected cash"), amounts.expected],
    [t("Kas di Neraca", "Balance sheet cash"), amounts.actual],
  ];
  return <div className="tabular-nums">
    <details open={mismatch}>
      <summary className={`min-h-11 cursor-pointer py-3 font-medium ${mismatch ? "text-destructive" : "text-muted-foreground"}`}>
        {mismatch ? t("Selisih kas", "Cash difference") : t("Arus kas sesuai Neraca", "Cash flow matches the balance sheet")}
        {" · "}{money(mismatch ? amounts.difference : amounts.actual)}
      </summary>
      <dl className="divide-y">
        {rows.map(([label, value]) => <div key={label} className="flex flex-wrap justify-between gap-x-2 py-1.5">
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="ml-auto break-all text-right">{money(value)}</dd>
        </div>)}
      </dl>
    </details>
    {mismatch && !archived && <p role="alert" className="font-medium text-destructive">
      {t(`Selesaikan selisih ${currencyCode} sebelum tutup buku. Periksa saldo awal dan transaksi bulan ini.`,
        `Resolve the ${currencyCode} difference before closing. Check opening balances and this month's transactions.`)}
    </p>}
  </div>;
}

type Props = {
  checks?: ClosingCheck[]; archived?: boolean; acknowledged?: boolean; unmatched?: number;
  inputs?: Values; saving?: boolean; change?: (id: string, value: string) => void; close?: () => void;
};

export function ClosingChecks({ checks, archived, acknowledged, unmatched, inputs, saving, change, close }: Props) {
  const id = useLocale() === "id";
  const t = (indonesian: string, english: string) => id ? indonesian : english;
  if (!checks) return archived ? <p className="text-muted-foreground">
    {t("Arsip lama ini belum memuat pemeriksaan rekening dan stok.", "This older archive has no account and stock checks.")}
  </p> : null;

  const rows = checks.filter(c => c.cashReconciliation || c.stock.length || c.accounts.length || c.unassignedCount || BigInt(c.difference));
  const hasCash = rows.some(c => c.accounts.some(a => a.kind === "cash"));
  const hasBank = rows.some(c => c.accounts.some(a => a.kind === "bank"));
  const hasAccounts = rows.some(c => c.accounts.length || c.unassignedCount || BigInt(c.difference));
  const title = t("Pemeriksaan akhir bulan", "Month-end checks");
  const warning = "font-medium text-amber-800 dark:text-amber-300";
  const link = "inline-flex min-h-11 items-center font-medium text-primary underline underline-offset-4";
  return <section aria-label={title} className="space-y-3 rounded-lg border p-3 wrap-anywhere">
    <h3 className="font-semibold">{title}</h3>
    {change && hasCash && <p className="text-muted-foreground">{t(
      "Masukkan kas fisik saat akhir bulan jika tersedia. Angka ini hanya untuk pemeriksaan dan tidak mengubah saldo buku.",
      "Optionally enter cash on hand at month-end. Counts are for review only and do not change the book balance.")}</p>}
    {rows.map(({ currencyCode, currencyMinorUnit, cashReconciliation, accounts, stock, difference, unassignedBalance, unassignedCount }) => {
      const money = (amount: MinorAmount) => formatMoney(amount, currencyCode, currencyMinorUnit);
      return <div key={currencyCode} className="space-y-2 border-t pt-3">
        <h4 className="font-semibold">{currencyCode}</h4>
        {cashReconciliation && <CashComparison amounts={cashReconciliation} currencyCode={currencyCode} money={money} archived={archived} />}
        {stock.length > 0 && <div className="space-y-1">
          <p className={warning}>{t("Nilai persediaan belum lengkap", "Inventory valuation is incomplete")}</p>
          <ul className="list-disc space-y-1 pl-4">
            {stock.map(item => <li key={item.id + item.reason}>{item.name} · {item.reason === "history"
              ? t("Riwayat stok belum lengkap", "Incomplete stock history")
              : t("Harga pokok belum ada", "Missing unit cost")}</li>)}
          </ul>
        </div>}
        {unassignedCount > 0 && <p className={warning}>{t(`${unassignedCount} transaksi belum punya rekening`,
          `${unassignedCount} unassigned transactions`)} · {money(unassignedBalance)}</p>}
        {BigInt(difference) !== BigInt(0) && <p className={warning}>
          {t("Selisih Neraca − buku", "Balance sheet minus book")} · {money(difference)}
        </p>}
        {accounts.map(account => {
          const bank = account.kind === "bank";
          const value = inputs?.[account.id] ?? "";
          const actual = bank ? account.statementBalance : archived ? account.actual : cashAmount(value, currencyMinorUnit);
          const diff = actual == null ? null : BigInt(actual) - BigInt(account.balance);
          const label = t("Kas fisik", "Cash on hand") + " · " + account.account + " (" + currencyCode + ")";
          return <div key={account.id} className="space-y-1.5 rounded-md bg-muted/50 p-3 tabular-nums">
            <p className="font-medium">{account.account} · {bank ? "Bank" : t("Kas", "Cash")}</p>
            <p>{t("Saldo buku", "Book balance")} · {money(account.balance)}</p>
            {bank ? <p>{actual == null ? t("Belum ada mutasi impor.", "No statement imported.")
              : t("Saldo menurut mutasi", "Statement balance") + " · " + money(actual)}</p>
              : change ? <label className="grid grid-cols-1 gap-1">{label}
                <Input inputMode="decimal" maxLength={32} value={value} disabled={saving} className="h-11 bg-background"
                  placeholder={t("Opsional", "Optional")} aria-invalid={actual === null}
                  onChange={event => change(account.id, event.target.value)} />
              </label> : archived && <p>{actual == null ? t("Kas fisik tidak diisi.", "Cash was not counted.")
                : t("Kas fisik", "Cash on hand") + " · " + money(actual)}</p>}
            {actual === null && !bank && change && <p role="alert" className="text-destructive">
              {t(`Isi nominal nonnegatif tanpa pemisah ribuan, maksimal ${currencyMinorUnit} angka desimal.`,
                `Use a nonnegative amount without grouping and up to ${currencyMinorUnit} decimal places.`)}
            </p>}
            {diff !== null && <p aria-live="polite" className={diff !== BigInt(0) ? warning : "text-muted-foreground"}>
              {bank ? t("Selisih mutasi − buku", "Statement minus book") : t("Selisih kas fisik − buku", "Cash on hand minus book")}
              {" · "}{diff > BigInt(0) ? "+" : ""}{money(diff.toString())}
            </p>}
          </div>;
        })}
      </div>;
    })}
    {!archived && <div className="flex flex-wrap gap-x-4">
      {rows.some(c => c.stock.some(s => s.reason === "cost")) && <Link href="/dashboard/products?filter=missing-cost"
        className={link} onClick={close}>{t("Periksa harga pokok produk", "Review product costs")}</Link>}
      {rows.some(c => c.stock.some(s => s.reason === "history")) && <Link href="/dashboard/stock"
        className={link} onClick={close}>{t("Periksa kartu stok", "Review stock cards")}</Link>}
      {(hasBank || !!unmatched) && <Link href="/dashboard/payments/reconciliation"
        className={link} onClick={close}>{t("Cocokkan mutasi bank", "Reconcile bank entries")}</Link>}
      {hasAccounts && <Link href="/dashboard/reports/balance-sheet"
        className={link} onClick={close}>{t("Periksa rekening di Neraca", "Review accounts on the balance sheet")}</Link>}
    </div>}
    {archived && acknowledged !== undefined && <p className={acknowledged ? warning : "text-muted-foreground"}>
      {acknowledged ? t("Pemilik menyetujui penutupan dengan catatan.", "The owner acknowledged the warnings before closing.")
        : t("Tidak ada peringatan yang perlu dikonfirmasi.", "There were no warnings to acknowledge.")}
    </p>}
    {!rows.length && !unmatched && <p className="text-muted-foreground">{t(
      "Tidak ada rekening atau masalah stok untuk diperiksa.", "No accounts or stock issues to review.")}</p>}
  </section>;
}
