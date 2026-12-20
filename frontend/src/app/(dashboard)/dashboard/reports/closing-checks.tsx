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
  bankVerification?: boolean;
  cashReconciliation?: CashReconciliation;
  transit?: { id: string; source: string; target: string; date: string; outgoingDate: string; incomingDate: string;
    amount: MinorAmount; fee: MinorAmount; feeDate?: string }[];
  stock: { id: string; name: string; reason: "history" | "cost" }[];
  accounts: {
    id: string; account: string; kind: "bank" | "cash"; balance: MinorAmount;
    statementBalance?: MinorAmount; actual?: MinorAmount;
  }[];
  unassignedCount: number; unassignedBalance: MinorAmount; difference: MinorAmount;
};
export type CashCount = { accountId: string; amount: string };
type Values = Record<string, string>;

function actualAmount(value: string, digits: number, bank: boolean) {
  const raw = value.trim().replace(",", ".");
  if (!raw) return undefined;
  const negative = bank && raw.startsWith("-");
  const amount = exactMinorUnits(negative ? raw.slice(1) : raw, digits);
  if (amount === null || amount.length > 30) return null;
  return negative && amount !== "0" ? "-" + amount : amount;
}

export function reviewCash(checks: ClosingCheck[] | undefined, inputs: Values) {
  const counts: CashCount[] = [];
  const bankBalances: CashCount[] = [];
  let bankMissing = false, bankDifferent = false;
  let invalid = false, different = false, mismatch = false;
  for (const check of checks ?? []) {
    if (check.cashReconciliation && BigInt(check.cashReconciliation.difference) !== BigInt(0)) mismatch = true;
    for (const account of check.accounts) {
      const bank = account.kind === "bank";
      const amount = actualAmount(inputs[account.id] ?? "", check.currencyMinorUnit, bank);
      if (amount === undefined) {
        if (bank) bankMissing = true;
        continue;
      }
      if (amount === null) { invalid = true; continue; }
      const entry = { accountId: account.id, amount };
      if (bank) {
        bankBalances.push(entry);
        if (BigInt(amount) !== BigInt(account.balance) ||
            (account.statementBalance !== undefined && BigInt(amount) !== BigInt(account.statementBalance))) bankDifferent = true;
      } else {
        counts.push(entry);
        if (BigInt(amount) !== BigInt(account.balance)) different = true;
      }
    }
  }
  return { counts, bankBalances, bankMissing, bankDifferent, invalid, different, mismatch };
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
  month?: string; inputs?: Values; saving?: boolean; change?: (id: string, value: string) => void; close?: () => void;
};

function bankEntries(accountId: string, month: string) {
  const [year, number] = month.split("-").map(Number);
  const to = new Date(Date.UTC(year, number, 0)).toISOString().slice(0, 10);
  return "/dashboard/payments/reconciliation?" + new URLSearchParams({ accountId, from: month + "-01", to });
}

export function ClosingChecks({ checks, archived, acknowledged, unmatched, month, inputs, saving, change, close }: Props) {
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
    {change && hasBank && <p className="text-muted-foreground">{t(
      "Masukkan saldo akhir dari rekening koran. Angka ini disimpan di arsip tanpa mengubah saldo buku.",
      "Enter the ending balance from each bank statement. It is archived without changing the book balance.")}</p>}
    {rows.map(({ currencyCode, currencyMinorUnit, cashReconciliation, transit, bankVerification, accounts, stock, difference, unassignedBalance, unassignedCount }) => {
      const money = (amount: MinorAmount) => formatMoney(amount, currencyCode, currencyMinorUnit);
      const delta = (label: string, amount: bigint) => <p className={amount !== BigInt(0) ? warning : "text-muted-foreground"}>
        {label} · {amount > BigInt(0) ? "+" : ""}{money(amount.toString())}
      </p>;
      return <div key={currencyCode} className="space-y-2 border-t pt-3">
        <h4 className="font-semibold">{currencyCode}</h4>
        {cashReconciliation && <CashComparison amounts={cashReconciliation} currencyCode={currencyCode} money={money} archived={archived} />}
        {!!transit?.length && <div className="space-y-1">
          <p className={warning}>{t("Transfer lintas bulan", "Transfers across month-end")}</p>
          <p>{t("Tanggal bank dan buku berbeda. Periksa selisih tanpa mencatat transfer lagi.",
            "The bank and book dates differ. Review the difference without posting another transfer.")}</p>
          {transit.map(row => <div key={row.id} className="border-l-2 pl-3 tabular-nums">
            <p className="font-medium">{row.source} → {row.target} · {money(row.amount)}</p>
            <p>{t("Keluar", "Debited")} {row.outgoingDate} · {t("Masuk", "Credited")} {row.incomingDate}</p>
            <p>{t("Buku", "Booked")} {row.date} WIB{BigInt(row.fee) > BigInt(0) && <> · {t("Biaya", "Fee")} {money(row.fee)}
              {row.feeDate && " (" + row.feeDate + ")"}</>}</p>
          </div>)}
        </div>}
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
          const actual = archived ? account.actual : actualAmount(value, currencyMinorUnit, bank);
          const diff = actual == null ? null : BigInt(actual) - BigInt(account.balance);
          const statement = account.statementBalance;
          const matchingBank = bank && diff === BigInt(0) && (statement === undefined || BigInt(statement) === BigInt(account.balance));
          const bankLabel = t("Saldo akhir bank", "Bank ending balance");
          const label = (bank ? bankLabel : t("Kas fisik", "Cash on hand")) + " · " + account.account + " (" + currencyCode + ")";
          return <div key={account.id} className="space-y-1.5 rounded-md bg-muted/50 p-3 tabular-nums">
            <p className="font-medium">{account.account} · {bank ? "Bank" : t("Kas", "Cash")}</p>
            <p>{t("Saldo buku", "Book balance")} · {money(account.balance)}</p>
            {bank && (statement === undefined ? <p>{t("Belum ada mutasi impor.", "No statement imported.")}</p> : <>
              <p>{t("Saldo menurut mutasi", "Imported balance")} · {money(statement)}</p>
              {delta(t("Selisih mutasi − buku", "Imported minus book"), BigInt(statement) - BigInt(account.balance))}
            </>)}
            {change ? <label className="grid grid-cols-1 gap-1">{label}
              <Input inputMode={bank ? "text" : "decimal"} maxLength={bank ? 33 : 32} value={value} disabled={saving}
                className="h-11 bg-background" placeholder={t("Opsional", "Optional")} aria-invalid={actual === null}
                onChange={event => change(account.id, event.target.value)} />
            </label> : archived && (actual != null ? <p>{bank ? bankLabel : t("Kas fisik", "Cash on hand")} · {money(actual)}</p>
              : !bank ? <p>{t("Kas fisik tidak diisi.", "Cash was not counted.")}</p>
              : !bankVerification && <p className="text-muted-foreground">{t("Arsip lama belum mencatat saldo akhir bank.",
                "Older archives did not record bank ending balances.")}</p>)}
            {actual === null && change && <p role="alert" className="text-destructive">
              {bank ? t(`Isi saldo tanpa pemisah ribuan, maksimal ${currencyMinorUnit} angka desimal. Gunakan tanda minus untuk saldo negatif.`,
                `Enter a balance without grouping and up to ${currencyMinorUnit} decimal places. Use a minus sign for negative balances.`)
                : t(`Isi nominal nonnegatif tanpa pemisah ribuan, maksimal ${currencyMinorUnit} angka desimal.`,
                  `Use a nonnegative amount without grouping and up to ${currencyMinorUnit} decimal places.`)}
            </p>}
            <div aria-live="polite">
              {bank && actual === undefined && (change || (archived && bankVerification)) &&
                <p className={warning}>{t("Saldo bank belum diverifikasi.", "Bank balance unverified.")}</p>}
              {matchingBank && <p className="font-medium text-primary">{statement === undefined
                ? t("Saldo bank sesuai buku.", "Bank balance matches the book.")
                : t("Saldo bank sesuai buku dan mutasi.", "Bank balance matches the book and imported entries.")}</p>}
              {!matchingBank && diff !== null && delta(bank ? t("Selisih bank − buku", "Bank minus book")
                : t("Selisih kas fisik − buku", "Cash on hand minus book"), diff)}
              {!matchingBank && bank && actual != null && statement !== undefined &&
                delta(t("Selisih bank − mutasi", "Bank minus imported"), BigInt(actual) - BigInt(statement))}
            </div>
            {bank && month && !archived && !saving && <Link href={bankEntries(account.id, month)}
              prefetch={false} className={link} onClick={close}>
              {t("Telusuri mutasi", "Review entries")} · {account.account}
            </Link>}
          </div>;
        })}
      </div>;
    })}
    {!archived && !saving && <div className="flex flex-wrap gap-x-4">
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
