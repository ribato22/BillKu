import { useEffect, useRef, useState, type FormEvent } from "react";
import { useLocale } from "next-intl";
import { Landmark, Plus } from "lucide-react";
import { toast } from "sonner";
import { useAuth } from "@/components/auth-provider";
import { useSync } from "@/components/sync-provider";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { authService } from "@/lib/auth";
import { generateId } from "@/lib/id";
import { jakartaDay } from "@/lib/jakarta-date";
import { exactMinorUnits, formatMoney, reportUnits, toMinorUnits, type MinorAmount } from "@/lib/money";

const endpoint = "/reports/opening-balances";
type Props = { currencyCode: string; onChange: () => void };
type Entry = { kind: "cash" | "bank"; account: string; date: string; amount: number };
type Account = Entry & {
  id: string; version: number; currencyMinorUnit: number;
  history: (Entry & { reason: string | null; actorName: string; createdAt: string; version: number })[];
  statement?: { balance: MinorAmount; unmatched: number; count: number };
};
type Book = {
  currencyCode: string; currencyMinorUnit: number; catalogMinorUnit: number; cash: MinorAmount; accounts: Account[];
};
type Attempt = Entry & { requestId: string; currencyCode: string; id?: string; expectedVersion?: number; reason?: string };

function useCopy() {
  const id = useLocale() === "id";
  return (indonesian: string, english: string) => id ? indonesian : english;
}

function readAttempt(key: string, currency: string): Attempt | null {
  try {
    const item = JSON.parse(sessionStorage.getItem(key) ?? "null");
    return item?.requestId && item.currencyCode === currency ? item : null;
  } catch { return null; }
}

export function OpeningCash({ currencyCode, onChange }: Props) {
  const { role, user, business } = useAuth();
  if (role !== "owner" || !user || !business) return null;
  const key = ["opening-cash", business.id, user.id, currencyCode].join(":");
  return <Control key={key} storageKey={key} currencyCode={currencyCode} onChange={onChange} />;
}

function Control({ currencyCode, storageKey, onChange }: Props & { storageKey: string }) {
  const t = useCopy();
  const { isOnline } = useSync();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(() => readAttempt(storageKey, currencyCode));
  const [book, setBook] = useState<Book | null>(null);
  const [edit, setEdit] = useState<Account | "new" | null>(null);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [saving, setSaving] = useState(false);
  const sending = useRef(false);
  const title = useRef<HTMLHeadingElement>(null);
  const retry = t("Periksa penyimpanan saldo", "Check balance submission");
  const label = t("Saldo awal kas dan bank", "Cash and bank opening balances");
  const loadError = t("Saldo belum dapat dimuat.", "Could not load the balances.");

  useEffect(() => {
    if (!open || pending) return;
    const abort = new AbortController();
    async function load() {
      const res = await authService.fetchWithAuth(endpoint + "?currencyCode=" + currencyCode, { signal: abort.signal });
      if (!res.ok) throw Error();
      const { data } = await res.json();
      if (data?.currencyCode !== currencyCode) throw Error();
      if (!abort.signal.aborted) setBook(data);
    }
    void load().catch(() => { if (!abort.signal.aborted) setError(loadError); });
    return () => abort.abort();
  }, [open, currencyCode, loadError, revision, pending]);

  function reload() {
    setError("");
    setBook(null);
    setEdit(null);
    setRevision(n => n + 1);
  }

  async function save(body: Attempt) {
    if (sending.current || !navigator.onLine) return;
    sending.current = true;
    setSaving(true);
    try { sessionStorage.setItem(storageKey, JSON.stringify(body)); } catch { /* Retain in memory. */ }
    try {
      const res = await authService.fetchWithAuth(endpoint, { method: "POST", body: JSON.stringify(body) });
      const result = await res.json().catch(() => null);
      if (res.ok && result?.data?.id) {
        toast.success(t("Saldo awal tersimpan.", "Opening balance saved."));
        setOpen(false);
        onChange();
      } else if ([400, 403, 404, 409, 422].includes(res.status)) {
        const message = t("Periksa nama, tanggal dan periode terkunci.", "Reload and check the account name, date and closed months.");
        setError(typeof result?.message === "string" ? t(result.message, message) : message);
      } else throw Error();
      try { sessionStorage.removeItem(storageKey); } catch { /* Already handled in memory. */ }
      setPending(null);
    } catch { setPending(body); }
    finally { sending.current = false; setSaving(false); }
  }

  return <Dialog open={open} onOpenChange={value => {
    if (sending.current) return;
    if (value) reload();
    setOpen(value);
  }}>
    <DialogTrigger asChild><Button variant="outline" className="h-auto min-h-11 max-w-full whitespace-normal print:hidden">
      <Landmark aria-hidden />{pending ? retry : label}
    </Button></DialogTrigger>
    <DialogContent showCloseButton={!saving} className="flex max-h-[92dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-xl"
      onOpenAutoFocus={e => { e.preventDefault(); title.current?.focus(); }}>
      <DialogHeader className="border-b px-5 py-4 pr-10 text-left">
        <DialogTitle ref={title} tabIndex={-1} className="outline-none">{label}</DialogTitle>
        <DialogDescription>{currencyCode} · {t("Posisi hari ini (WIB)", "Current balances (WIB)")}</DialogDescription>
      </DialogHeader>
      {!isOnline && <p role="status" className="px-5 pt-3 text-sm">{t("Sambungkan internet untuk menyimpan.", "Reconnect to save.")}</p>}
      {pending ? <div className="space-y-3 overflow-y-auto p-5 text-sm">
        <p role="alert">{t("Hasil penyimpanan belum diketahui. Periksa kembali transaksi yang sama.", "Save status unknown. Retry the same request.")}</p>
        <p className="break-words">{pending.account} · {pending.date}</p>
        <Button className="min-h-11" disabled={saving || !isOnline} onClick={() => save(pending)}>{retry}</Button>
      </div> : error ? <div className="space-y-3 p-5 text-sm">
        <p role="alert">{error}</p><Button onClick={reload}>{t("Muat ulang", "Reload")}</Button>
      </div> : !book ? <p role="status" className="p-5 text-sm">{t("Memuat saldo…", "Loading balances…")}</p> :
        edit ? <Editor book={book} entry={edit === "new" ? null : edit} back={() => setEdit(null)}
          save={save} saving={saving} online={isOnline} /> :
          <Accounts book={book} edit={setEdit} />}
    </DialogContent>
  </Dialog>;
}

function Accounts({ book, edit }: { book: Book; edit: (account: Account | "new") => void }) {
  const t = useCopy();
  const dates = new Intl.DateTimeFormat(useLocale(), { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Jakarta" });
  const money = (value: MinorAmount, digits = book.currencyMinorUnit) => formatMoney(value, book.currencyCode, digits);
  const label = (kind: Entry["kind"]) => kind === "bank" ? t("Bank", "Bank") : t("Kas", "Cash");
  return <div className="min-h-0 space-y-4 overflow-y-auto p-5 text-sm">
    <div className="space-y-2 rounded-lg bg-muted/60 p-4">
      <p>{t("Saldo buku kas dan bank", "Cash and bank book total")}</p>
      <p className="break-all text-xl font-semibold tabular-nums">{money(book.cash)}</p>
      <Compare label={t("Total kas dan bank aktual", "Actual cash and bank total")} expected={book.cash} book={book} />
    </div>
    <p className="text-muted-foreground">{t("Perbandingan ini tidak mengubah pembukuan.", "These comparisons leave the books unchanged.")}</p>
    <Button className="min-h-11 w-full" onClick={() => edit("new")}><Plus aria-hidden />{t("Tambah saldo awal", "Add opening balance")}</Button>
    {book.accounts.map(row => <section key={row.id} aria-label={row.account} className="space-y-3 rounded-lg border p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0"><h3 className="break-words font-semibold">{row.account}</h3>
          <p className="text-xs text-muted-foreground">{label(row.kind)} · {row.date}</p>
        </div>
        <Button variant="outline" className="min-h-11" onClick={() => edit(row)}>{t("Koreksi", "Correct")}</Button>
      </div>
      <p className="break-words">{t("Saldo awal", "Opening balance")} · <b>{money(row.amount, row.currencyMinorUnit)}</b></p>
      {row.kind === "bank" && (row.statement ? <div className="space-y-2 border-t pt-3">
        <p className="break-words">{t("Mutasi neto", "Net movement")} · {money((BigInt(row.statement.balance) -
          reportUnits(row.amount, row.currencyMinorUnit, book.currencyMinorUnit)).toString())}</p>
        <p className="break-words">{t("Saldo menurut mutasi", "Statement balance")} · <b>{money(row.statement.balance)}</b></p>
        <p className="text-xs text-muted-foreground">{t(`${row.statement.count} mutasi diimpor sejak tanggal awal, ${row.statement.unmatched} belum dicocokkan.`,
          `${row.statement.count} imported entries since the opening date, ${row.statement.unmatched} unmatched.`)}</p>
        <Compare label={t("Saldo rekening aktual", "Actual bank balance")} expected={row.statement.balance} book={book} />
      </div> : <p>{t("Mutasi belum tersedia.", "No imported statement available.")}</p>)}
      {row.history.length > 0 && <details>
        <summary className="cursor-pointer py-3 font-medium">{t("Riwayat saldo", "Balance history")}</summary>
        <ol className="divide-y">{row.history.map(item => <li key={item.version} className="space-y-1 break-words py-2">
          <p>{item.account} · {label(item.kind)} · {money(item.amount, row.currencyMinorUnit)}</p>
          <p>{t("Berlaku", "Effective")} {item.date}</p>
          <p>{item.reason || t("Saldo awal dicatat", "Opening balance recorded")}</p>
          <p className="text-xs text-muted-foreground">{item.actorName} · {dates.format(new Date(item.createdAt))} WIB</p>
        </li>)}</ol>
      </details>}
    </section>)}
  </div>;
}

function Compare({ label, expected, book }: { label: string; expected: MinorAmount; book: Book }) {
  const t = useCopy();
  const [value, setValue] = useState("");
  const input = value.trim().replace(",", ".");
  const parsed = exactMinorUnits(input.replace(/^-/, ""), book.currencyMinorUnit);
  const diff = parsed === null ? null : BigInt((input.startsWith("-") ? "-" : "") + parsed) - BigInt(expected);
  return <div className="space-y-1">
    <label className="block space-y-1">{label}
      <Input type="text" inputMode="decimal" maxLength={40} value={value} onChange={e => setValue(e.target.value)}
        aria-invalid={!!value && diff === null} className="h-11 bg-background" placeholder="0" />
    </label>
    {value && <p role="status" className="break-words font-medium">
      {diff === null ? t("Periksa nominal.", "Check the amount.") : diff === BigInt(0) ? t("Saldo cocok", "Balances match") :
        t("Selisih aktual", "Actual difference") + " " + formatMoney(diff.toString(), book.currencyCode, book.currencyMinorUnit)}
    </p>}
  </div>;
}

function Editor({ book, entry, save, back, saving, online }: {
  book: Book; entry: Account | null; save: (body: Attempt) => void; back: () => void; saving: boolean; online: boolean;
}) {
  const t = useCopy();
  const today = jakartaDay.format(new Date());
  const digits = entry?.currencyMinorUnit ?? book.catalogMinorUnit;
  const [kind, setKind] = useState<Entry["kind"]>(entry?.kind ?? "cash");
  const [account, setAccount] = useState(entry?.account ?? "");
  const [date, setDate] = useState(entry?.date ?? today);
  const [reason, setReason] = useState("");
  const [value, setValue] = useState(() => {
    if (!entry) return "";
    const raw = String(entry.amount).padStart(digits + 1, "0");
    return digits ? raw.slice(0, -digits) + "." + raw.slice(-digits) : raw;
  });
  const amount = toMinorUnits(value.trim().replace(",", "."), digits);
  const validAmount = Number.isSafeInteger(amount);
  const validDate = /^[1-9]\d{3}-\d\d-\d\d$/.test(date) && date <= today;
  const changed = !entry || entry.account !== account.trim() || entry.date !== date || entry.amount !== amount || entry.kind !== kind;
  const valid = online && !saving && validAmount && validDate && !!account.trim() && (!entry || !!reason.trim()) && changed;
  function submit(event: FormEvent) {
    event.preventDefault();
    if (valid) save({
      requestId: generateId(), currencyCode: book.currencyCode, kind, account: account.trim(), date, amount,
      ...(entry && { id: entry.id, expectedVersion: entry.version, reason: reason.trim() }),
    });
  }

  return <form className="flex min-h-0 flex-col" onSubmit={submit}>
    <fieldset disabled={saving} className="min-h-0 min-w-0 space-y-3 overflow-y-auto p-5 text-sm">
      <p className="text-muted-foreground">{t("Gunakan saldo sebelum transaksi pertama pada tanggal ini. Hindari memasukkan uang yang sudah dibukukan.",
        "Use the balance before the first transaction on this date. Exclude money already recorded in BillKu.")}</p>
      <label className="block space-y-1 font-medium">{t("Jenis akun", "Account type")}
        <select className="block h-11 w-full rounded-md border bg-background px-3 text-base" value={kind}
          onChange={event => setKind(event.target.value === "bank" ? "bank" : "cash")}>
          <option value="cash">{t("Kas", "Cash")}</option><option value="bank">Bank</option>
        </select>
      </label>
      <label className="block space-y-1 font-medium">{t("Nama kas atau rekening", "Cash or bank account name")}
        <Input className="h-11" maxLength={80} value={account} required onChange={event => setAccount(event.target.value)} />
      </label>
      {kind === "bank" && <p className="text-xs text-muted-foreground">
        {t("Gunakan nama yang sama dengan saat mengimpor mutasi bank.", "Use the account name from your bank statement import.")}
      </p>}
      <label className="block space-y-1 font-medium">{t("Tanggal awal (WIB)", "Opening date (WIB)")}
        <Input type="date" className="h-11" required value={date} max={today} aria-invalid={!validDate}
          onChange={event => setDate(event.target.value)} />
      </label>
      {!validDate && <p role="alert">{t("Pilih tanggal hari ini atau sebelumnya.", "Choose today or an earlier date.")}</p>}
      <label className="block space-y-1 font-medium">{t("Nominal saldo awal", "Opening amount")} ({book.currencyCode})
        <Input className="h-11" inputMode="decimal" required value={value} maxLength={40} aria-invalid={!!value && !validAmount}
          onChange={event => setValue(event.target.value)} placeholder={digits ? "0." + "0".repeat(digits) : "0"} />
      </label>
      {value && !validAmount && <p role="alert">{t(`Gunakan angka mulai 0 dengan maksimal ${digits} desimal, tanpa pemisah ribuan.`,
        `Use a nonnegative amount with up to ${digits} decimal places and no thousands separators.`)}</p>}
      {entry && <label className="block space-y-1 font-medium">{t("Alasan koreksi", "Reason for correction")}
        <Textarea value={reason} required maxLength={500} rows={2} onChange={event => setReason(event.target.value)} />
      </label>}
      {validAmount && <p role="status" className="break-words rounded-md bg-muted p-3 tabular-nums">
        {entry && <>{formatMoney(entry.amount, book.currencyCode, digits)} → </>}
        <b>{formatMoney(amount, book.currencyCode, digits)}</b>
      </p>}
    </fieldset>
    <div className="flex flex-wrap items-center gap-2 border-t px-4 py-3">
      <Button type="button" variant="outline" className="min-h-11" disabled={saving} onClick={back}>{t("Batal", "Cancel")}</Button>
      <Button type="submit" className="min-h-11 flex-1" disabled={!valid}>
        {entry ? t("Simpan koreksi", "Save correction") : t("Simpan saldo", "Save balance")}
      </Button>
    </div>
  </form>;
}
