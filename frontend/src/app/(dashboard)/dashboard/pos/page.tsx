"use client";

import { useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useLocale } from "next-intl";
import { History as HistoryIcon, LockKeyhole, RefreshCcw } from "lucide-react";
import { useAuth } from "@/components/auth-provider";
import { useSync } from "@/components/sync-provider";
import { Button } from "@/components/ui/button";
import { DrawerControls, useDrawerRecovery } from "./drawer";
import { isCurrentPosScope } from "./pos-scope";
import { authService, isRegisterRole } from "@/lib/auth";
import { readSubmission } from "@/lib/submission-recovery";
import { Catalog } from "./catalog";
import { AdjustmentDialog, useAdjustmentRecovery } from "./adjustment";
import { Checkout } from "./checkout";
import { PosReceipt } from "./receipt";
import { saleKey } from "./sale-attempt";
import { Breakdown, CloseShift, History, OpenShift } from "./shift";
import { PendingSale, useSale } from "./use-sale";
import { money, shiftTime, type ActiveShift, type CartLine, type Product, type Register, type Sale, type Shift } from "./types";

export default function CashierPage() {
  const { business, user, role } = useAuth();
  if (!business || !user || (role !== "owner" && !isRegisterRole(role))) return null;
  const scope = business.id + ":" + user.id;
  return <Suspense><Cashier key={scope} scope={scope} name={business.name} /></Suspense>;
}

function Cashier({ scope, name }: { scope: string; name: string }) {
  const locale = useLocale();
  const t = (id: string, en: string) => locale === "id" ? id : en;
  const { isOnline } = useSync();
  const [shift, setShift] = useState<ActiveShift | null>();
  const [closed, setClosed] = useState<Shift | null>(null);
  const [receipt, setReceipt] = useState<Sale | null>(null);
  const [manage, setManage] = useState<string | null>(null);
  const recovery = useAdjustmentRecovery(scope);
  const drawer = useDrawerRecovery(scope);
  const { role } = useAuth();
  const canManage = role === "owner" || role === "supervisor";
  const review = useSearchParams().get("review") === "shifts";
  const [panel, setPanel] = useState<"close" | "history" | null>(review ? "history" : null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [cartVersion, setCartVersion] = useState(0);
  const [inCart, setInCart] = useState(false);
  const [notice, setNotice] = useState("");
  const writing = useRef(false);
  const current = useRef<AbortController | null>(null);
  const refresh = useCallback(() => setRevision(value => value + 1), []);
  const saved = useCallback((sale: Sale, ownCart: boolean) => {
    setPanel(null);
    setReceipt(sale);
    if (ownCart) {
      setCartVersion(v => v + 1);
      setInCart(false);
    }
    setNotice("");
    refresh();
  }, [refresh]);
  const sale = useSale(scope, saved, refresh);

  useEffect(() => {
    const controller = new AbortController();
    current.current = controller;
    async function load() {
      const res = await authService.fetchWithAuth("/pos/sessions/active", { cache: "no-store", signal: controller.signal });
      if (!res.ok && res.status !== 404) throw Error("Unavailable");
      const active = res.ok ? (await res.json()).data : null;
      if (controller.signal.aborted) return;
      setShift(active);
      setFailed(false);
      if (!active) setInCart(false);
    }
    void load().catch(() => { if (!controller.signal.aborted) setFailed(true); });
    const update = () => { if (!writing.current) refresh(); };
    const movementChanged = (event: Event) => {
      const id = (event as CustomEvent<string>).detail;
      setClosed(item => item?.id === id ? null : item);
      update();
    };
    window.addEventListener("billku:drawer-updated", movementChanged);
    window.addEventListener("online", update);
    window.addEventListener("focus", update);
    return () => {
      controller.abort();
      window.removeEventListener("billku:drawer-updated", movementChanged);
      window.removeEventListener("online", update);
      window.removeEventListener("focus", update);
    };
  }, [revision, refresh]);

  async function changeShift(cash?: number, drawerAccountId?: string, previousSessionId?: string,
    openingReason?: string, closingReason?: string) {
    if (writing.current || !isOnline || sale.pending || shift === undefined ||
        readSubmission(saleKey(scope)) || (canManage && readSubmission(recovery.key)) || readSubmission(drawer.key) ||
        readSubmission(drawer.changeKey) || !isCurrentPosScope(scope)) return;
    writing.current = true;
    current.current?.abort();
    setBusy(true);
    setNotice("");
    try {
      const res = await authService.fetchWithAuth(shift ? "/pos/sessions/" + shift.id + "/close" : "/pos/sessions/open", {
        method: "POST", signal: AbortSignal.timeout(30000),
        body: JSON.stringify(shift ? { closingCash: cash, closingReason, expectedTotalTx: shift.totalTx, expectedVersion: shift.shiftVersion }
          : { openingCash: cash, drawerAccountId, previousSessionId, openingReason }),
      });
      if (!res.ok) throw Error("Unconfirmed");
      const { data } = await res.json();
      if (!data?.id) throw Error("Unconfirmed");
      setShift(shift ? null : data);
      setClosed(shift ? data : null);
      setInCart(false);
    } catch {
      setNotice(t("Status sif berubah atau belum terkonfirmasi. Periksa riwayat sebelum mencoba lagi.",
        "Shift changed or not confirmed. Check history before trying again."));
      refresh();
    } finally {
      setPanel(null);
      setBusy(false);
      writing.current = false;
    }
  }

  const disabled = !isOnline || busy || !!sale.pending || (canManage && !!recovery.pending) || !!drawer.pending || !!drawer.change || drawer.corrupt || failed;
  const drawerControl = <DrawerControls scope={scope} shift={shift} disabled={disabled} recovery={drawer} refresh={refresh} />;
  return <div className="mx-auto max-w-7xl space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h1>{t("Kasir", "Register")}</h1>
      <div className="flex flex-wrap items-center gap-1.5">
        <Button variant="outline" onClick={() => setPanel("history")} disabled={busy}>
          <HistoryIcon aria-hidden />{t("Riwayat", "History")}
        </Button>
        {shift && <Button variant="outline" disabled={disabled || inCart} onClick={() => setPanel("close")}>
          <LockKeyhole aria-hidden />{t("Tutup sif", "Close shift")}
        </Button>}
      </div>
    </div>

    {!isOnline && <p role="status" className="bk-paper p-3 text-sm">{t("Hubungkan perangkat untuk menyimpan transaksi.",
      "Connect to the internet to save sales.")}</p>}
    {(notice || sale.error) && <p role="alert" className="bk-paper p-3 text-sm text-destructive">{notice || sale.error}</p>}
    {sale.pending && <PendingSale pending={sale.pending} online={isOnline} run={sale.run} />}
    {canManage && recovery.pending && <section role="status" className="bk-paper space-y-2 p-3 text-sm">
      <p>{t("Perubahan struk belum terkonfirmasi. Periksa statusnya sebelum melanjutkan.", "Receipt change unconfirmed. Check its status before continuing.")}</p>
      <Button variant="outline" disabled={!isOnline} onClick={() => setManage(recovery.pending!.saleId)}>
        {t("Periksa perubahan", "Check change")} · {recovery.pending.receiptNumber}
      </Button>
    </section>}
    {canManage && recovery.corrupt && <p role="alert">{t("Referensi perubahan rusak. Periksa riwayat.", "Invalid saved change. Check receipt history.")}</p>}
    {!(canManage && manage) && drawerControl}
    {failed && <Button variant="outline" onClick={refresh}>{t("Muat ulang sif", "Reload shift")}</Button>}
    {shift === undefined ? !failed && <p role="status">{t("Memeriksa sif…", "Checking shift…")}</p> : !shift ? <>
        {closed && <section aria-live="polite" className="bk-paper mx-auto max-w-md space-y-3 p-5">
          <h2 className="font-semibold text-primary">{t("Sif ditutup", "Shift closed")}</h2>
          <Breakdown shift={closed} />
        </section>}
        {!sale.pending && <OpenShift disabled={disabled} revision={revision} start={changeShift} />}
      </> : <>
        <div className="bk-paper flex items-center justify-between gap-2 px-3 py-2 text-xs sm:text-sm">
          <div className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-4 gap-y-1">
            <span className="font-medium">{t("Sif aktif", "Active shift")} · {shiftTime(shift.openedAt, locale)}</span>
            <span className="bk-amount">{shift.totalTx} {t("struk", "receipts")} · <strong>{money(shift, shift.totalSales)}</strong></span>
            <span className="bk-amount">{t("Di laci", "In drawer")} · <strong>{money(shift, shift.expectedCash)}</strong></span>
          </div>
          <Button variant="ghost" size="icon" aria-label={t("Muat ulang sif", "Reload shift")} onClick={refresh}><RefreshCcw /></Button>
        </div>
        {shift.currencyCode && shift.currencyMinorUnit != null ?
          <div hidden={!!sale.pending}>
            <Workspace key={shift.id + ":" + cartVersion} shift={{ ...shift, currencyCode: shift.currencyCode, currencyMinorUnit: shift.currencyMinorUnit }}
              disabled={disabled} submit={sale.submit} mark={setInCart} />
          </div> : <Breakdown shift={shift} />}
      </>}
    {panel === "close" && shift && <CloseShift key={shift.id + ":" + shift.shiftVersion} shift={shift} close={(cash, reason) => changeShift(cash, undefined, undefined, undefined, reason)}
      cancel={() => setPanel(null)} disabled={disabled} />}
    {panel === "history" && <History cancel={() => setPanel(null)} view={item => { setPanel(null); setReceipt(item); }} />}
    {receipt && <PosReceipt sale={receipt} businessName={name} onClose={() => setReceipt(null)}
      onManage={canManage ? () => { setReceipt(null); setManage(receipt.id); } : undefined} />}
    {canManage && manage && <AdjustmentDialog key={manage} shift={shift} drawerControl={drawerControl} saleId={manage} recovery={recovery} refresh={() => { setClosed(null); refresh(); }}
      close={item => { setManage(null); if (item) setReceipt(item); }} />}
  </div>;
}

function Workspace({ shift, disabled, submit, mark }: {
  shift: Register; disabled: boolean; submit: ReturnType<typeof useSale>["submit"]; mark: (inCart: boolean) => void;
}) {
  const locale = useLocale();
  const [lines, setLines] = useState<CartLine[]>([]);
  const [review, setReview] = useState(false);
  const [limit, setLimit] = useState(false);
  useEffect(() => { mark(lines.length > 0); }, [lines, mark]);
  const add = useCallback((product: Product) => {
    const line = lines.find(row => row.product.id === product.id);
    if (product.trackStock && product.currentStock <= (line?.qty ?? 0) || !line && lines.length >= 100 ||
        !Number.isSafeInteger(Number(product.price))) {
      setLimit(true);
      return;
    }
    setLimit(false);
    setLines(line ? lines.map(row => row === line ? { ...row, qty: row.qty + 1 } : row) : [...lines, { product, qty: 1 }]);
  }, [lines]);

  function adjust(id: string, qty: number) {
    setLimit(false);
    setLines(lines.map(line => line.product.id === id ? { ...line, qty } : line).filter(line => line.qty > 0));
    if (!qty && lines.length === 1) setReview(false);
  }

  return <>
    {limit && <p role="alert" className="mb-3 text-sm text-destructive">{locale === "id" ?
      "Periksa stok, harga, atau batas 100 jenis produk per struk." : "Check stock, price or the 100-product limit."}</p>}
    <div className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(20rem,24rem)]">
      <Catalog shift={shift} lines={lines} add={add} hidden={review} />
      <Checkout key={lines.length ? "items" : "empty"} shift={shift} lines={lines} adjust={adjust}
        submit={item => { setReview(false); submit(item); }} disabled={disabled} review={review} setReview={setReview} />
    </div>
  </>;
}
