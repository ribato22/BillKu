import { useEffect, useState } from "react";
import { useLocale } from "next-intl";
import { z } from "zod";
import { useAuth } from "@/components/auth-provider";
import { authService } from "@/lib/auth";
import { formatMoney, reportUnits, type MinorAmount } from "@/lib/money";

const source = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("bank") }),
  z.object({ kind: z.literal("cash"), currencyCode: z.string().regex(/^[A-Z]{3}$/),
    currencyMinorUnit: z.int().min(0).max(9), available: z.union([z.int(), z.string().regex(/^-?\d+$/)]) }),
]);
type Props = { accountId?: string | null; amount?: MinorAmount | null; digits?: number; onBlocked?: (blocked: boolean) => void };

export function CashOutflowCheck({ accountId, amount, digits, onBlocked }: Props) {
  const { role, business, user } = useAuth();
  const en = useLocale() === "en";
  const id = role === "owner" && accountId && business && user ? accountId : null;
  const key = id ? [business?.id, user?.id, id].join(":") : "";
  const [attempt, retry] = useState(0);
  const [result, setResult] = useState<{ key: string; attempt: number; data?: z.infer<typeof source> }>();
  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    async function load() {
      const response = await authService.fetchWithAuth("/reports/cash-counts/" + encodeURIComponent(id!) + "/available",
        { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20000)]), cache: "no-store" });
      if (!response.ok) throw Error();
      const data = source.parse((await response.json()).data);
      if (!controller.signal.aborted) setResult({ key, attempt, data });
    }
    void load().catch(() => { if (!controller.signal.aborted) setResult({ key, attempt }); });
    return () => controller.abort();
  }, [id, key, attempt]);

  const loaded = result?.key === key && result.attempt === attempt;
  const account = loaded ? result.data : undefined;
  const cash = account?.kind === "cash" ? account : null;
  const units = cash?.currencyMinorUnit ?? 0;
  const input = digits ?? units;
  const precision = Math.max(units, input);
  const debit = amount != null && /^\d+$/.test(String(amount)) ? reportUnits(amount, input, precision) : BigInt(0);
  const available = cash ? reportUnits(cash.available, units, precision) : BigInt(0);
  const left = available - debit;
  const blocked = !!id && debit > BigInt(0) && (!account || (!!cash && left < BigInt(0)));
  useEffect(() => { onBlocked?.(blocked); }, [onBlocked, blocked]);
  useEffect(() => () => onBlocked?.(false), [onBlocked]);
  if (!id || debit <= BigInt(0) || account?.kind === "bank") return null;
  if (!loaded) return <p role="status" className="text-sm">{en ? "Checking funds…" : "Memeriksa saldo…"}</p>;
  const refresh = <button type="button" className="min-h-10 text-xs underline underline-offset-4"
    onClick={() => retry(n => n + 1)}>{en ? "Check again" : "Periksa lagi"}</button>;
  if (!cash) return <div role="alert" className="text-sm">
    {en ? "Review your connection and close any active shift on this account." :
      "Periksa koneksi dan tutup sif yang masih memakai akun ini."} {refresh}
  </div>;
  const money = (n: bigint) => formatMoney(n.toString(), cash.currencyCode, precision);
  const row = "flex flex-wrap justify-between gap-x-2";
  return <section aria-live="polite" className="border-l-2 border-primary pl-3 text-sm tabular-nums wrap-anywhere">
    <dl className="space-y-1">
      <div className={row}><dt>{en ? "Available cash" : "Kas tersedia"}</dt><dd>{money(available)}</dd></div>
      <div className={row}><dt>{en ? "Cash out" : "Kas keluar"}</dt><dd>{money(debit)}</dd></div>
      <div className={row + (left < BigInt(0) ? " font-semibold text-destructive" : " font-semibold")}>
        <dt>{left < BigInt(0) ? (en ? "Shortfall" : "Kurang") : (en ? "Cash remaining" : "Sisa kas")}</dt>
        <dd>{money(left < BigInt(0) ? -left : left)}</dd>
      </div>
    </dl>
    {left < BigInt(0) && <p className="mt-1">{en ? "Review the amount, account or physical count in the Cash Book." :
      "Periksa nominal, rekening, atau hitungan fisik di Buku Kas."}</p>}
    {refresh}
  </section>;
}
