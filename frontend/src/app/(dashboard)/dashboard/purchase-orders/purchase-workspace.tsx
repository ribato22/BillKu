"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { ChevronRight, PackageCheck, Plus, ShoppingCart } from "lucide-react";
import { toast } from "sonner";
import { useAuth } from "@/components/auth-provider";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { authService } from "@/lib/auth";
import { SubmissionActions } from "@/components/submission-actions";
import { checkSubmission, clearSubmission, readSubmission, retainSubmission } from "@/lib/submission-recovery";
import { refreshProducts } from "@/lib/db/remote-cache";
import { orderMoney, orderPath, orderRequestPath, type OrderAction, type Purchase, type PurchaseDetail } from "./order";
import { CreatePurchase } from "./create-purchase";
import { ReviewPurchase } from "./review-purchase";
import { SupplierBalances } from "./supplier-balances";
import { PendingReturns } from "./supplier-returns";

function readAttempt(storageKey: string): OrderAction | null {
  try {
    const saved = readSubmission(storageKey);
    if (!saved) return null;
    const action = JSON.parse(saved);
    if (typeof action?.label !== "string" || (!action.body?.requestId && !action.status)) return null;
    if (action.status && (!action.orderId || !["sent", "cancelled"].includes(action.status) || action.body)) return null;
    if (!action.status && typeof action.body?.requestId !== "string") return null;
    if (action.orderId && !/^[a-z0-9_-]+$/i.test(action.orderId)) return null;
    if (action.receiptItemId && !/^\d+$/.test(action.receiptItemId)) return null;
    if (action.payment && (!action.orderId || !action.body?.requestId || action.status || action.receiptItemId)) return null;
    if (action.paymentId !== undefined && (!action.payment || !/^[a-z0-9_-]+$/i.test(action.paymentId))) return null;
    if (action.settlementId !== undefined && (!action.settleReturnId || !/^[a-z0-9_-]+$/i.test(action.settlementId))) return null;
    if (action.returnReceiptId !== undefined || action.settleReturnId !== undefined) {
      if (!action.orderId || !action.body?.requestId || action.payment || action.status || action.receiptItemId ||
        (action.returnReceiptId && action.settleReturnId) || !/^[a-z0-9_-]+$/i.test(action.returnReceiptId || action.settleReturnId || "")) return null;
    }
    return action;
  } catch { return null; }
}

function pendingAction(action: OrderAction) {
  if (!action.orderId) return "new";
  if (action.status) return action.status === "sent" ? "markOrdered" : "cancel";
  if (action.receiptItemId) return "correct";
  if (action.payment && !action.paymentId) return "pay";
  if (action.settlementId && (action.body?.actualAmount === "0" || action.body?.actualQty === 0)) return "cancelSettlement";
  // Return and installment correction labels already include the action.
  if (action.paymentId || action.returnReceiptId || action.settleReturnId) return null;
  return "receive";
}

export function PurchaseWorkspace({ payables = false }: { payables?: boolean }) {
  const { business, user, role } = useAuth();
  if (!business || !user || role !== "owner") return null;
  const storageKey = `purchase:${business.id}:${user.id}`;
  return <Purchases key={storageKey} businessId={business.id} storageKey={storageKey} payables={payables} />;
}

function Purchases({ businessId, storageKey, payables }: { businessId: string; storageKey: string; payables: boolean }) {
  const t = useTranslations("purchaseOrders"), common = useTranslations("common");
  const locale = useLocale();
  const dates = new Intl.DateTimeFormat(locale, { timeZone: "Asia/Jakarta", dateStyle: "medium" });
  const [page, setPage] = useState(1);
  const [revision, setRevision] = useState(0);
  const [list, setList] = useState<{ data: Purchase[]; pagination: { totalPages: number } } | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [pending, setPending] = useState<OrderAction | null>(() => readAttempt(storageKey));
  const actionName = pending && pendingAction(pending);
  const [missing, setMissing] = useState(false);
  useEffect(() => {
    if (pending) retainSubmission(storageKey, pending, "resume");
  }, [storageKey, pending]);
  const [modal, setModal] = useState<"create" | "review" | "pending" | null>(pending ? "pending" : null);
  const [selected, setSelected] = useState<PurchaseDetail | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const sending = useRef(false);
  const reading = useRef<AbortController | null>(null);

  useEffect(() => () => reading.current?.abort(), []);

  useEffect(() => {
    if (payables) return;
    const controller = new AbortController();
    async function load() {
      const response = await authService.fetchWithAuth(`/purchase-orders?page=${page}&limit=20`, {
        cache: "no-store", signal: controller.signal,
      });
      if (!response.ok) throw Error();
      const result = await response.json();
      if (!controller.signal.aborted) {
        setList(result);
        setLoadError(false);
      }
    }
    load().catch(() => { if (!controller.signal.aborted) setLoadError(true); });
    return () => controller.abort();
  }, [page, revision, payables]);

  function close() {
    if (sending.current) return;
    reading.current?.abort();
    setModal(null);
    setError("");
    setMissing(false);
    setSelected(null);
  }

  async function openOrder(id: string) {
    reading.current?.abort();
    const controller = new AbortController();
    reading.current = controller;
    setModal("review");
    setSelected(null);
    setError("");
    try {
      const response = await authService.fetchWithAuth("/purchase-orders/" + encodeURIComponent(id), {
        cache: "no-store", signal: controller.signal,
      });
      if (!response.ok) throw Error();
      const result = await response.json();
      if (!controller.signal.aborted) setSelected(result.data);
    } catch {
      if (!controller.signal.aborted) setError(t("loadError"));
    }
  }

  function clearAttempt(action: OrderAction) {
    setPending(null);
    setMissing(false);
    clearSubmission(storageKey, action);
  }

  function refreshLedger(action: OrderAction) {
    if (!action.orderId) setPage(1);
    setRevision(value => value + 1);
    if (action.orderId && !action.status && !action.payment) {
      void refreshProducts(true).catch(() => toast.warning(t("cachePending")));
    }
  }

  async function check(discard: boolean) {
    if (sending.current || !pending) return;
    sending.current = true;
    setSaving(true);
    setMissing(false);
    setError("");
    try {
      // Status changes predate request keys. Inspect the order, without
      // replaying a PATCH or rolling a later receipt back to "sent".
      if (pending.status) {
        const response = await authService.fetchWithAuth(orderPath(pending), { method: "GET", cache: "no-store" });
        if (response.status === 404) {
          clearAttempt(pending);
          setModal(null);
          setRevision(value => value + 1);
          toast.info(t("unavailable"));
          return;
        }
        if (!response.ok) throw Error();
        const { data: current }: { data: PurchaseDetail } = await response.json();
        if (!current || current.id !== pending.orderId || !current.status) throw Error();
        const canSend = !current.history.length && (current.status === "draft" ||
          (current.status === "sent" && pending.status === "cancelled"));
        if (canSend && !discard) { setMissing(true); return; }
        clearAttempt(pending);
        refreshLedger(pending);
        setSelected(current);
        setModal("review");
        return;
      }
      const result = await checkSubmission(orderRequestPath(pending));
      if (result.status === "missing" && !discard) { setMissing(true); return; }
      if (result.status === "saved" && (!result.orderId || (pending.orderId && result.orderId !== pending.orderId))) throw Error();
      clearAttempt(pending);
      refreshLedger(pending);
      if (result.status === "saved" && result.orderId) {
        await openOrder(result.orderId);
      } else {
        if (result.status === "deleted") toast.info(t("unavailable"));
        setModal(null);
      }
    } catch {
      setError(t("checkError"));
    } finally {
      sending.current = false;
      setSaving(false);
    }
  }

  async function submit(action: OrderAction) {
    if (sending.current) return;
    if (!retainSubmission(storageKey, action, pending ? "resume" : "new")) {
      const existing = readAttempt(storageKey);
      setMissing(false);
      if (existing) { setPending(existing); setModal("pending"); }
      else if (pending) {
        setPending(null);
        close();
        refreshLedger(action);
        toast.info(t("stale"));
        return;
      }
      setError(t("storageError"));
      return;
    }
    sending.current = true;
    setSaving(true);
    setError("");
    setMissing(false);
    try {
      const response = await authService.fetchWithAuth(orderPath(action), {
        method: action.status ? "PATCH" : "POST",
        body: JSON.stringify(action.status ? { status: action.status } : action.body),
      });
      if ([400, 403, 404, 409, 422].includes(response.status)) {
        clearAttempt(action);
        const result = await response.json().catch(() => null);
        const message = locale === "id" && typeof result?.message === "string" ? result.message : null;
        if (response.status === 409 || modal === "pending") {
          setRevision(value => value + 1);
          if (action.orderId) void openOrder(action.orderId);
          else setModal(null);
          toast.error(message || t(action.payment ? "paymentChanged" : "stale"));
        } else {
          setError(message || t(action.payment ? "paymentInvalid" : "invalid"));
        }
        return;
      }
      if (!response.ok) throw Error();
      const { data } = await response.json();
      if (!data?.id) throw Error();
      clearAttempt(action);
      setSelected(data);
      setModal("review");
      refreshLedger(action);
      toast.success(t(action.returnReceiptId ? "returnSaved" : action.settlementId ? "settlementCorrected" : action.settleReturnId ? "settled" :
        action.paymentId ? "paymentCorrectionSaved" : action.payment ? "paymentSaved" : "saved"));
    } catch {
      setPending(action);
      setModal("pending");
    } finally {
      sending.current = false;
      setSaving(false);
    }
  }

  return <div className="space-y-5">
    <header className="flex flex-wrap items-center justify-between gap-3">
      <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">{t(payables ? "payables" : "title")}</h1>
      <div className="flex flex-wrap gap-2">
        <Button asChild variant="outline" className="h-11">
          <Link href={payables ? "/dashboard/purchase-orders" : "/dashboard/payables"}>{t(payables ? "title" : "payables")}</Link>
        </Button>
        {!payables && <Button className="h-11" disabled={!!pending} onClick={() => setModal("create")}><Plus />{t("new")}</Button>}
      </div>
    </header>
    {pending && <Button variant="outline" onClick={() => setModal("pending")}>{t("check")}</Button>}
    {payables ? <SupplierBalances key={revision} open={openOrder} pending={!!pending} /> : loadError ? <div role="alert" className="space-y-3">
      <p>{t("loadError")}</p><Button variant="outline" onClick={() => setRevision(value => value + 1)}>{common("tryAgain")}</Button>
    </div> : !list ? <p role="status">{common("loading")}</p> : !list.data.length ?
      <div className="rounded-xl border border-dashed px-5 py-12 text-center">
        <ShoppingCart className="mx-auto mb-4 size-8 text-muted-foreground" />
        <h2 className="font-semibold">{t("empty")}</h2>
        <p className="mx-auto mt-1 max-w-sm text-sm text-muted-foreground">{t("emptyHint")}</p>
      </div> : <>
        <ul className="bk-paper bk-amount divide-y overflow-hidden">
          {list.data.map(order => {
            const received = order.items.reduce((sum, item) => sum + item.receivedQty, 0);
            const ordered = order.items.reduce((sum, item) => sum + item.qty, 0);
            return <li key={order.id}>
              <button type="button" disabled={!!pending} onClick={() => openOrder(order.id)}
                className="flex w-full items-center gap-3 p-4 text-left transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                <div className="grid min-w-0 flex-1 gap-2 sm:grid-cols-[1fr_auto] sm:items-center">
                  <div className="min-w-0">
                    <p className="break-words font-semibold">{order.vendorName}</p>
                    <p className="text-sm text-muted-foreground"><span className="bk-code">{order.orderNumber}</span> · {dates.format(new Date(order.orderDate))}</p>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 sm:flex-col sm:items-end">
                    <Badge variant={order.status === "received" ? "default" : "secondary"}>
                      {order.status === "received" && <PackageCheck />}{t(order.partial ? "partial" : order.status)}
                    </Badge>
                    <span className="ml-auto text-right font-semibold">{orderMoney(order, order.total)}</span>
                  </div>
                  {order.partial && <p className="text-sm text-muted-foreground">{t("progress", { received, ordered })}</p>}
                  <PendingReturns summary={order} />
                  {BigInt(order.remainingAmount ?? 0) > 0 && <p className={`break-words text-sm font-medium sm:col-span-2 ${order.overdue ? "text-destructive" : ""}`}>
                    {t("balance")} · {orderMoney(order, order.remainingAmount)}
                    {order.dueDate && " · " + t(order.overdue ? "overdue" : "dueOn", { date: dates.format(new Date(order.dueDate)) })}
                  </p>}
                </div>
                <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
              </button>
            </li>;
          })}
        </ul>
        {list.pagination.totalPages > 1 && <div className="flex items-center justify-between gap-2 text-sm">
          <Button variant="outline" disabled={page === 1} onClick={() => { setList(null); setPage(page - 1); }}>{common("previous")}</Button>
          <span>{page} / {list.pagination.totalPages}</span>
          <Button variant="outline" disabled={page >= list.pagination.totalPages} onClick={() => { setList(null); setPage(page + 1); }}>{common("next")}</Button>
        </div>}
      </>}
    <Dialog open={!!modal} onOpenChange={open => { if (!open) close(); }}>
      <DialogContent className="flex max-h-[92dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-xl" showCloseButton={!saving}>
        {modal === "create" && <CreatePurchase businessId={businessId} close={close} submit={submit} saving={saving} error={error} />}
        {modal === "review" && selected && <ReviewPurchase key={revision} order={selected} close={close} submit={submit} saving={saving} error={error} />}
        {modal === "review" && !selected && <DialogHeader className="p-6">
          <DialogTitle>{t("detail")}</DialogTitle><DialogDescription>{error || common("loading")}</DialogDescription>
        </DialogHeader>}
        {modal === "pending" && pending && <>
          <DialogHeader className="p-6 pr-10"><DialogTitle>{t("uncertain")}</DialogTitle>
            {actionName && <p className="text-sm font-semibold">{t(actionName)}</p>}
            <DialogDescription className="break-words">{t(missing ? "missingRequest" : "checkHint", { label: pending.label })}</DialogDescription>
            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          </DialogHeader>
          <DialogFooter className="px-5 pb-5">
            <Button variant="outline" disabled={saving} onClick={close}>{common("close")}</Button>
            <SubmissionActions label={t("check")} disabled={saving} missing={missing} check={check} resend={() => submit(pending)} />
          </DialogFooter>
        </>}
      </DialogContent>
    </Dialog>
  </div>;
}
