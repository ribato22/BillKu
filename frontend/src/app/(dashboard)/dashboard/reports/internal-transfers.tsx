import { useEffect, useState } from "react";
import { useLocale } from "next-intl";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { authService } from "@/lib/auth";
import { generateId } from "@/lib/id";
import { jakartaDay } from "@/lib/jakarta-date";
import { formatMoney, reportUnits, toMinorUnits } from "@/lib/money";
import type { Book } from "./opening-cash";

export const transferEndpoint = "/reports/internal-transfers";
type Transfer = { sourceId: string; targetId: string; date: string; amount: number; fee: number };
type Pair = { outgoingId: string; incomingId: string; existingId?: string };
type References = { outgoingReference: string; incomingReference: string };
type Data = {
  suggestions: (Transfer & Pair & References)[];
  history: (Transfer & { id: string; paired: boolean })[];
};
export type TransferAttempt = {
  body: Transfer & Partial<Pair> & { requestId: string };
  references?: References;
};
type Props = {
  book: Book; saving: boolean; online: boolean; pending: TransferAttempt | null;
  back: () => void; save: (attempt: TransferAttempt) => void;
};

export function readTransfer(key: string): TransferAttempt | null {
  try {
    const item = JSON.parse(sessionStorage.getItem(key) ?? "null");
    return item?.body?.requestId ? item : null;
  } catch { return null; }
}

export function InternalTransfers({ book, saving, online, pending, back, save }: Props) {
  const id = useLocale() === "id";
  const t = (indonesian: string, english: string) => id ? indonesian : english;
  const [data, setData] = useState<Data | null>(null);
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  const [tab, setTab] = useState<"manual" | "pairs" | "history" | null>(null);
  const [limit, setLimit] = useState(20);
  const [sourceId, setSource] = useState("");
  const [targetId, setTarget] = useState("");
  const today = jakartaDay.format(new Date());
  const [date, setDate] = useState(today);
  const [nominal, setNominal] = useState("");
  const [charge, setCharge] = useState("");
  const [preview, setPreview] = useState<TransferAttempt | null>(null);
  const review = pending ?? preview;
  const { accounts, currencyCode, catalogMinorUnit: digits } = book;
  const get = (key: string) => accounts.find(row => row.id === key);
  const name = (key: string) => {
    const row = get(key);
    return row ? (row.kind === "bank" ? "Bank" : t("Kas", "Cash")) + " · " + row.account : "—";
  };
  const money = (value: number | string) => formatMoney(value, currencyCode, digits);
  const amount = toMinorUnits(nominal.trim().replace(",", "."), digits);
  const fee = charge.trim() ? toMinorUnits(charge.trim().replace(",", "."), digits) : 0;
  const validDate = !!date && date <= today && date >= (get(sourceId)?.date ?? "") && date >= (get(targetId)?.date ?? "");
  const validAmount = amount > 0 && Number.isSafeInteger(amount + fee);
  const valid = sourceId && targetId && sourceId !== targetId && validDate && validAmount;
  const mode = tab ?? (data?.suggestions.length ? "pairs" : "manual");
  const duplicate = preview && !preview.body.outgoingId && data?.history.some(row => row.sourceId === sourceId &&
    row.targetId === targetId && row.date === date && row.amount === amount && row.fee === fee);

  useEffect(() => {
    if (pending) return;
    const controller = new AbortController();
    async function load() {
      const response = await authService.fetchWithAuth(transferEndpoint + "?currencyCode=" + currencyCode,
        { signal: controller.signal });
      if (!response.ok) throw Error();
      const { data: result } = await response.json();
      if (!Array.isArray(result?.suggestions) || !Array.isArray(result.history)) throw Error();
      if (!controller.signal.aborted) setData(result);
    }
    void load().catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [currencyCode, pending, revision]);

  const select = (source: boolean) => <label className="block min-w-0 space-y-1 font-medium">
    {source ? t("Rekening asal", "From account") : t("Rekening tujuan", "To account")}
    <select className="block h-11 w-full min-w-0 rounded-md border bg-background px-2 text-base"
      value={source ? sourceId : targetId} onChange={event => {
        if (source) {
          setSource(event.target.value);
          if (event.target.value === targetId) setTarget("");
        } else setTarget(event.target.value);
      }}>
      <option value="">{t("Pilih rekening", "Choose account")}</option>
      {accounts.filter(a => source || a.id !== sourceId).map(a => <option key={a.id} value={a.id}>{name(a.id)}</option>)}
    </select>
  </label>;

  return <div className="flex min-h-0 min-w-0 flex-col text-sm [overflow-wrap:anywhere]">
    <div key={review ? "review" : mode} className="min-h-0 space-y-4 overflow-y-auto px-5 py-4">
      {review ? <>
        {pending && <p role="alert" className="font-medium">
          {t("Hasil transfer belum diketahui. Periksa kembali permintaan yang sama.", "Save status unknown. Retry the same request.")}
        </p>}
        <h3 className="font-semibold">{t("Periksa transfer", "Review transfer")}</h3>
        {duplicate && !pending && <p role="alert" className="rounded-lg border border-amber-400/60 p-3">
          {t("Transfer serupa sudah tercatat. Lanjutkan hanya jika ini transfer yang berbeda.",
            "A similar transfer was recorded. Continue only if this is a separate transfer.")}
        </p>}
        <p>{name(review.body.sourceId)} → {name(review.body.targetId)} · {review.body.date} WIB</p>
        {review.references && <p>{review.references.outgoingReference} → {review.references.incomingReference}</p>}
        <dl className="space-y-2 rounded-lg bg-muted p-3 tabular-nums">
          <div className="flex flex-wrap justify-between gap-x-2">
            <dt>{t("Nominal transfer", "Transfer amount")}</dt><dd>{money(review.body.amount)}</dd>
          </div>
          <div className="flex flex-wrap justify-between gap-x-2">
            <dt>{t("Biaya administrasi", "Bank fee")}</dt><dd>{money(review.body.fee)}</dd>
          </div>
          <div className="flex flex-wrap justify-between gap-x-2 border-t pt-2 font-semibold">
            <dt>{t("Total dari rekening asal", "Total debited")}</dt><dd>{money(review.body.amount + review.body.fee)}</dd>
          </div>
        </dl>
        {review.body.existingId ? <p>{t("Hanya tautkan mutasi ke transfer yang sudah tercatat. Saldo dan biaya tetap sama.",
          "Only link the statement entries to the recorded transfer. Balances and fees stay unchanged.")}</p> :
          !pending && <div className="space-y-2">
            <h4 className="font-medium">{t("Perkiraan saldo hari ini", "Estimated balances today")}</h4>
            {[review.body.sourceId, review.body.targetId].map((key, index) => {
              const account = get(key);
              if (!account?.book) return null;
              const delta = index ? review.body.amount : -(review.body.amount + review.body.fee);
              const after = BigInt(account.book.balance) + reportUnits(delta, digits, book.currencyMinorUnit);
              return <p key={key} className="tabular-nums">{name(key)}
                <b className="block">{formatMoney(account.book.balance, currencyCode, book.currencyMinorUnit)} → {formatMoney(after.toString(), currencyCode, book.currencyMinorUnit)}</b>
              </p>;
            })}
          </div>}
        <p className="text-muted-foreground">{t("BillKu hanya mencatat transfer yang sudah dilakukan. Kas total berkurang sebesar biaya administrasi saja.",
          "BillKu records completed transfers only. Only the fee reduces total cash.")}</p>
      </> : failed ? <>
        <p role="alert">{t("Data transfer belum dapat dimuat.", "Could not load transfer data.")}</p>
        <Button variant="outline" className="min-h-11" disabled={!online} onClick={() => { setFailed(false); setRevision(n => n + 1); }}>
          {t("Muat ulang", "Reload")}
        </Button>
      </> : !data ? <p role="status">{t("Memuat transfer…", "Loading transfers…")}</p> : <>
        <div className="flex flex-wrap gap-1">
          {(["manual", "pairs", "history"] as const).map(item => <Button key={item} size="sm" className="min-h-11 flex-1"
            aria-pressed={mode === item} variant={mode === item ? "default" : "outline"} onClick={() => { setTab(item); setLimit(20); }}>
            {item === "manual" ? t("Manual", "Manual") : item === "pairs" ? t("Mutasi", "Matches") + " (" + data.suggestions.length + ")" :
              t("Riwayat", "History")}
          </Button>)}
        </div>
        {mode === "manual" ? <>
          <p className="text-muted-foreground">{t("Catat perpindahan uang yang sudah dilakukan, termasuk setoran atau penarikan tunai.",
            "Record a completed transfer, cash deposit or withdrawal.")}</p>
          {select(true)}{select(false)}
          <label className="block space-y-1 font-medium">{t("Tanggal transfer (WIB)", "Transfer date (WIB)")}
            <Input type="date" className="h-11" value={date} max={today} onChange={event => setDate(event.target.value)} aria-invalid={!validDate} />
          </label>
          {!validDate && <p role="alert">{t("Pilih tanggal sejak kedua rekening aktif sampai hari ini.", "Use a date when both accounts are active, through today.")}</p>}
          <label className="block space-y-1 font-medium">{t("Nominal transfer", "Transfer amount")} ({currencyCode})
            <Input className="h-11" inputMode="decimal" maxLength={40} value={nominal} placeholder="0" onChange={event => setNominal(event.target.value)} />
          </label>
          <label className="block space-y-1 font-medium">{t("Biaya administrasi", "Bank fee")} ({currencyCode})
            <Input className="h-11" inputMode="decimal" maxLength={40} value={charge} placeholder="0" onChange={event => setCharge(event.target.value)} />
          </label>
          {nominal && !validAmount && <p role="alert">{t(
            "Nominal harus positif. Masukkan biaya mulai 0. Maksimal " + digits + " desimal tanpa pemisah ribuan.",
            "Use a positive transfer and a nonnegative fee. Up to " + digits + " decimals without thousands separators.")}</p>}
        </> : mode === "pairs" ? <>
          <p>{data.suggestions.length ? t("Pilih mutasi keluar dan masuk yang sesuai. Periksa kedua referensi sebelum menyetujui.",
            "Choose the matching debit and credit. Check both references before confirming.") :
            t("Belum ada pasangan mutasi yang sesuai.", "No matching statement entries yet.")}</p>
          {data.suggestions.slice(0, limit).map(({ outgoingReference, incomingReference, ...row }) => <section
            key={[row.outgoingId, row.incomingId, row.existingId].join(":")} className="space-y-2 rounded-lg border p-3"
            aria-label={outgoingReference + " → " + incomingReference}>
            <p className="font-semibold">{name(row.sourceId)} → {name(row.targetId)}</p>
            <p>{outgoingReference} → {incomingReference}</p>
            <p className="tabular-nums">{row.date} WIB · {money(row.amount)} · {t("Biaya", "Fee")} {money(row.fee)}</p>
            <p className="text-muted-foreground">{row.existingId ? t("Tautkan ke transfer ", "Link to transfer ") + row.existingId.slice(-8) :
              t("Catat transfer baru", "Record a new transfer")}</p>
            <Button variant="outline" className="min-h-11 w-full" onClick={() => setPreview({
              body: { ...row, requestId: generateId() }, references: { outgoingReference, incomingReference },
            })}>{t("Pilih pasangan", "Select match")}</Button>
          </section>)}
        </> : !data.history.length ? <p>{t("Belum ada transfer.", "No transfers yet.")}</p> :
          <ol className="divide-y">{data.history.slice(0, limit).map(row => <li key={row.id} className="space-y-1 py-3">
            <p className="font-semibold">{name(row.sourceId)} → {name(row.targetId)}</p>
            <p>{row.date} WIB · {money(row.amount)} · {t("Biaya", "Fee")} {money(row.fee)}</p>
            <p className="text-muted-foreground">{row.id.slice(-8)} · {row.paired ? t("Mutasi cocok", "Matched") : t("Manual", "Manual")}</p>
          </li>)}</ol>}
        {mode !== "manual" && limit < (mode === "pairs" ? data.suggestions.length : data.history.length) &&
          <Button className="min-h-11 w-full" variant="outline" onClick={() => setLimit(n => n + 20)}>
            {t("Lihat lebih banyak", "Show more")}
          </Button>}
      </>}
    </div>
    <div className="flex flex-wrap gap-2 border-t px-4 py-3">
      {!pending && <Button className="min-h-11" variant="outline" disabled={saving} onClick={() => preview ? setPreview(null) : back()}>
        {t("Kembali", "Back")}
      </Button>}
      {review ? <Button className="h-auto min-h-11 min-w-0 flex-1 whitespace-normal" disabled={saving || !online} onClick={() => save(review)}>
        {pending ? t("Periksa transfer", "Check transfer") : t("Konfirmasi transfer", "Confirm transfer")}
      </Button> : data && mode === "manual" && <Button className="h-auto min-h-11 min-w-0 flex-1 whitespace-normal" disabled={!online || !valid}
        onClick={() => setPreview({ body: { sourceId, targetId, amount, fee, date, requestId: generateId() } })}>
        {t("Tinjau transfer", "Review transfer")}
      </Button>}
    </div>
  </div>;
}
