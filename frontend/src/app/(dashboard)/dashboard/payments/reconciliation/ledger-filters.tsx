import { useState, type FormEvent } from "react";
import { useLocale } from "next-intl";
import { ListFilter } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";

type Bank = { id: string; account: string; currencyCode: string };
export type Filters = Partial<Record<"accountId" | "from" | "to" | "q" | "amount" | "direction" | "duplicates", string>>;

export function LedgerFilters({ banks, filters, apply }: {
  banks: Bank[] | null; filters: Filters; apply: (filters: Filters) => void;
}) {
  const id = useLocale() === "id";
  const t = (indonesian: string, english: string) => id ? indonesian : english;
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<Filters>({});
  const amount = draft.amount?.trim().replace(",", ".");
  const badAmount = !!amount && (!/^\d{1,19}(\.\d{1,9})?$/.test(amount) || !/[1-9]/.test(amount));
  const badRange = !!draft.from && !!draft.to && draft.from > draft.to;
  const bank = banks?.find(b => b.id === filters.accountId);
  const bankLabel = (b: Bank) => b.account + " · " + b.currencyCode;
  const missing = t("Rekening tidak tersedia", "Account unavailable");
  const incoming = t("Masuk", "Incoming"), outgoing = t("Keluar", "Outgoing");
  const title = t("Filter mutasi", "Filter entries");
  const summary = [
    filters.accountId && (bank ? bankLabel(bank) : banks ? missing : t("Memuat rekening…", "Loading account…")),
    filters.from && t("Dari ", "From ") + filters.from, filters.to && t("Sampai ", "Through ") + filters.to,
    filters.q && "“" + filters.q + "”", filters.amount && t("Nominal ", "Amount ") + filters.amount,
    filters.direction && (filters.direction === "incoming" ? incoming : outgoing),
    filters.duplicates && t("Potensi duplikat", "Possible duplicates"),
  ].filter(Boolean);
  const select = "h-11 min-w-0 w-full rounded-md border bg-background px-2 text-base";
  function submit(event: FormEvent) {
    event.preventDefault();
    if (badAmount || badRange) return;
    const values = { ...draft, q: draft.q?.trim(), amount };
    apply(Object.fromEntries(Object.entries(values).filter(([, value]) => value)));
    setOpen(false);
  }

  return <div className="flex flex-wrap items-center gap-2 text-sm">
    <Dialog open={open} onOpenChange={value => { if (value) setDraft(filters); setOpen(value); }}>
      <DialogTrigger asChild><Button className="min-h-11" variant="outline">
        <ListFilter aria-hidden />{title}{summary.length > 0 && " (" + summary.length + ")"}
      </Button></DialogTrigger>
      <DialogContent className="flex max-h-[90dvh] flex-col gap-0 overflow-hidden p-0">
        <DialogHeader className="p-4 pr-10 text-left">
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{t("Pilih satu atau beberapa kriteria.", "Use one or more filters.")}</DialogDescription>
        </DialogHeader>
        <form className="flex min-h-0 flex-col" onSubmit={submit} autoComplete="off">
          <div className="grid min-h-0 gap-3 overflow-y-auto p-4 pt-1 text-sm">
            <label className="grid min-w-0 gap-1">{t("Rekening bank", "Bank account")}
              <select className={select} value={draft.accountId ?? ""} onChange={e => setDraft({ ...draft, accountId: e.target.value })}>
                <option value="">{t("Semua rekening", "All accounts")}</option>
                {draft.accountId && !banks?.some(b => b.id === draft.accountId) && <option disabled value={draft.accountId}>{missing}</option>}
                {banks?.map(b => <option key={b.id} value={b.id}>{bankLabel(b)}</option>)}
              </select>
            </label>
            <div className="grid grid-cols-1 gap-2 min-[400px]:grid-cols-2">
              <label className="grid min-w-0 gap-1">{t("Tanggal mulai (WIB)", "From (WIB)")}
                <Input className="h-11" type="date" value={draft.from ?? ""} onChange={e => setDraft({ ...draft, from: e.target.value })} />
              </label>
              <label className="grid min-w-0 gap-1">{t("Tanggal akhir (WIB)", "Through (WIB)")}
                <Input className="h-11" type="date" value={draft.to ?? ""} aria-invalid={badRange}
                  onChange={e => setDraft({ ...draft, to: e.target.value })} />
              </label>
            </div>
            {badRange && <p role="alert" className="text-destructive">{t("Tanggal akhir mendahului tanggal mulai.", "End date is earlier than start date.")}</p>}
            <label className="grid min-w-0 gap-1">{t("Referensi atau keterangan", "Reference or description")}
              <Input type="search" className="h-11" maxLength={128} value={draft.q ?? ""} onChange={e => setDraft({ ...draft, q: e.target.value })} />
            </label>
            <div className="grid grid-cols-2 gap-2">
              <label className="grid min-w-0 gap-1">{t("Nominal persis", "Exact amount")}
                <Input className="h-11" placeholder="6500" inputMode="decimal" maxLength={29} value={draft.amount ?? ""} aria-invalid={badAmount}
                  onChange={e => setDraft({ ...draft, amount: e.target.value })} />
              </label>
              <label className="grid min-w-0 gap-1">{t("Arah mutasi", "Direction")}
                <select className={select} value={draft.direction ?? ""} onChange={e => setDraft({ ...draft, direction: e.target.value })}>
                  <option value="">{t("Semua", "All")}</option>
                  <option value="incoming">{incoming}</option>
                  <option value="outgoing">{outgoing}</option>
                </select>
              </label>
            </div>
            <p role={badAmount ? "alert" : undefined} className={badAmount ? "text-destructive" : "text-xs text-muted-foreground"}>
              {t("Gunakan angka positif tanpa pemisah ribuan.", "Use a positive amount without thousands separators.")}
            </p>
            <label className="flex min-h-11 cursor-pointer items-center gap-2">
              <input type="checkbox" className="size-4 shrink-0 accent-primary" checked={draft.duplicates === "true"}
                onChange={e => setDraft({ ...draft, duplicates: e.target.checked ? "true" : "" })} />
              {t("Hanya potensi duplikat lintas rekening", "Only possible duplicates across accounts")}
            </label>
          </div>
          <div className="flex gap-2 border-t p-3">
            <Button type="button" variant="outline" className="min-h-11" onClick={() => setDraft({})}>{t("Kosongkan", "Clear")}</Button>
            <Button type="submit" disabled={badAmount || badRange} className="min-h-11 flex-1">{t("Terapkan filter", "Apply filters")}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
    {summary.length > 0 && <>
      <p className="min-w-0 flex-1 basis-48 break-words text-muted-foreground">{summary.join(" · ")}</p>
      <Button variant="ghost" className="min-h-11" onClick={() => apply({})}>{t("Hapus filter", "Reset filters")}</Button>
    </>}
  </div>;
}
