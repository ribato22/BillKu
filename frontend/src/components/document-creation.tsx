"use client";

import { useEffect, useEffectEvent, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { z } from "zod";
import { useAuth } from "@/components/auth-provider";
import { Button } from "@/components/ui/button";
import { authService } from "@/lib/auth";
import { generateId } from "@/lib/id";
import { formatMoney } from "@/lib/money";

type Kind = "quotations" | "recurring-invoices";
const attemptSchema = z.object({
  customer: z.string(), total: z.int().nonnegative(), digits: z.int().min(0).max(20),
  payload: z.object({
    clientRequestId: z.uuidv4(), customerId: z.string(), currencyCode: z.string().regex(/^[A-Z]{3}$/),
    discountType: z.enum(["percent", "amount"]), discountValue: z.int().nonnegative(),
    taxEnabled: z.boolean(), taxRateBps: z.int().nonnegative(),
    issueDate: z.string().optional(), validUntil: z.string().optional(), notes: z.string().optional(),
    nextDueDate: z.string().optional(), frequency: z.enum(["weekly", "monthly", "quarterly", "yearly"]).optional(),
    dueDayOffset: z.int().optional(),
    items: z.array(z.object({
      productId: z.string().optional(), description: z.string(), qty: z.number().positive(), unitPrice: z.int().nonnegative(),
    })).min(1),
  }),
});
type Attempt = z.infer<typeof attemptSchema>;
type Pending = { raw: string; attempt: Attempt };
type State = { step: "idle" | "storage" } | { step: "recorded"; id: string }
  | (Pending & { step: "checking" | "missing" | "unknown" | "removed" | "sending" });

function read(key: string): State {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? { step: "idle" } : { step: "checking", raw, attempt: attemptSchema.parse(JSON.parse(raw)) };
  } catch { return { step: "storage" }; }
}

function clear(key: string, raw: string) {
  if (localStorage.getItem(key) === raw) localStorage.removeItem(key);
}

// The two parent pages mount per user and business. Never recreate a payload
// from the latest catalogue or tax settings while reconciling a lost reply.
export function useDocumentCreation(kind: Kind, onRecovered: () => void) {
  const { user, business } = useAuth();
  const key = "billku:create:v1:" + user?.id + ":" + business?.id + ":" + kind;
  const [state, setState] = useState<State>(() => read(key));
  const busy = useRef(false);
  const recovered = useEffectEvent(onRecovered);
  useEffect(() => {
    if (state.step === "recorded") recovered();
    if (state.step === "missing" || state.step === "unknown") {
      // A sibling may have saved this attempt or discarded it. Only the server
      // can tell which happened, so keep the original reference for the check.
      const { raw, attempt } = state;
      function onStorage(event: StorageEvent) {
        if (!busy.current && event.key === key && event.oldValue === raw) {
          setState({ step: "checking", raw, attempt });
        }
      }
      window.addEventListener("storage", onStorage);
      return () => window.removeEventListener("storage", onStorage);
    }
    if (state.step !== "checking") return;
    const controller = new AbortController();
    const { signal } = controller;
    const { raw, attempt } = state;
    async function check() {
      try {
        const hadCopy = localStorage.getItem(key) === raw;
        const res = await authService.fetchWithAuth("/" + kind + "/creation-attempts/" + attempt.payload.clientRequestId,
          { signal, cache: "no-store" });
        if (!res.ok) throw new Error();
        const { data } = await res.json();
        if (signal.aborted) return;
        if (data.state === "recorded" && data.id) {
          clear(key, raw);
          setState({ step: "recorded", id: data.id });
        } else if (data.state === "missing" || data.state === "removed") {
          if (localStorage.getItem(key) === raw) setState({ step: data.state, raw, attempt });
          // A response started before the other tab finished can be stale.
          else if (hadCopy) setState({ step: "checking", raw, attempt });
          else setState(read(key));
        } else throw new Error();
      } catch { if (!signal.aborted) setState({ step: "unknown", raw, attempt }); }
    }
    void check();
    return () => controller.abort();
  }, [state, kind, key]);

  async function send(pending: Pending, retry: boolean) {
    if (busy.current) return false;
    const { raw, attempt } = pending;
    try {
      if (localStorage.getItem(key) !== (retry ? raw : null)) {
        // A suspended tab may have missed the storage event.
        setState(retry ? { step: "checking", raw, attempt } : read(key));
        return false;
      }
      if (!retry) localStorage.setItem(key, raw);
    } catch {
      setState(retry ? { step: "unknown", raw, attempt } : { step: "storage" });
      return false;
    }
    busy.current = true;
    setState({ ...pending, step: "sending" });
    try {
      const res = await authService.fetchWithAuth("/" + kind, { method: "POST", body: JSON.stringify(attempt.payload) });
      if (!retry && res.status === 400) {
        clear(key, raw);
        setState({ step: "idle" });
        return false;
      }
      if (!res.ok) throw new Error();
      const { data } = await res.json();
      if (!data?.id) throw new Error();
      clear(key, raw);
      setState(retry ? { step: "recorded", id: data.id } : { step: "idle" });
      return true;
    } catch {
      setState({ ...pending, step: "checking" });
      return null;
    } finally { busy.current = false; }
  }

  const blocked = state.step !== "idle" && state.step !== "recorded";
  async function submit(payload: object, customer: string, total: number, digits: number) {
    if (blocked) return false;
    const attempt = attemptSchema.parse({ customer, total, digits, payload: { ...payload, clientRequestId: generateId() } });
    return send({ attempt, raw: JSON.stringify(attempt) }, false);
  }

  function discard() {
    if (busy.current || (state.step !== "missing" && state.step !== "removed")) return;
    try {
      if (localStorage.getItem(key) !== state.raw) {
        setState({ ...state, step: "checking" });
        return;
      }
      clear(key, state.raw);
      setState(read(key));
    } catch { setState({ ...state, step: "unknown" }); }
  }

  return {
    kind, state, submit, blocked, discard, recordedId: state.step === "recorded" ? state.id : null,
    recheck: () => setState(state.step === "unknown" ? { ...state, step: "checking" } : read(key)),
    retry: () => { if (state.step === "missing") void send(state, true); },
  };
}

export function CreationNotice({ creation, label }: {
  creation: ReturnType<typeof useDocumentCreation>; label?: string;
}) {
  const en = useLocale() === "en";
  const t = useTranslations();
  const { kind, state } = creation;
  if (state.step === "idle" || state.step === "sending") return null;
  if (state.step === "recorded") return <p role="status" className="rounded-md border bg-secondary p-3 text-sm font-semibold wrap-anywhere">
    {kind === "quotations" ? en ? "Quotation saved" : "Penawaran tersimpan" : en ? "Schedule saved" : "Jadwal tersimpan"}
    {label && " · " + label}
  </p>;
  if (state.step === "checking") return <p role="status">{en ? "Checking the saved document…" : "Memeriksa penyimpanan…"}</p>;
  const messages = {
    storage: en ? "Check your browser storage permissions before saving." : "Periksa izin penyimpanan browser sebelum menyimpan.",
    unknown: en ? "Could not confirm the save. Check again before continuing." : "Belum dapat memeriksa penyimpanan. Periksa lagi sebelum melanjutkan.",
    missing: en ? "Not yet recorded. Review these details before retrying." : "Belum tercatat. Periksa rincian sebelum mencoba lagi.",
    removed: en ? "This document was removed. The original request will not be repeated." : "Dokumen ini sudah dihapus. Penyimpanan tidak akan diulang.",
  };
  const attempt = "attempt" in state ? state.attempt : null;
  const payload = attempt?.payload;
  return <aside role="alert" className="space-y-2 rounded-md border bg-card p-4 text-sm wrap-anywhere">
    <p className="font-medium">{messages[state.step]}</p>
    {attempt && payload && <>
      <p className="font-semibold">{attempt.customer} · {formatMoney(attempt.total, payload.currencyCode, attempt.digits)}</p>
      <p>{payload.frequency
        ? t("recurring.frequency" + payload.frequency[0].toUpperCase() + payload.frequency.slice(1)) + " · " + payload.nextDueDate
        : payload.issueDate + " – " + payload.validUntil}</p>
      {payload.dueDayOffset !== undefined && <p>{t("recurring.dueDayLabel")} · {payload.dueDayOffset}</p>}
      <ul>{payload.items.map((item, i) => <li key={i}>{item.description} · {item.qty} × {formatMoney(item.unitPrice, payload.currencyCode, attempt.digits)}</li>)}</ul>
      <p>{t("invoiceDetail.discount")} {payload.discountType === "percent" ? payload.discountValue + "%"
        : formatMoney(payload.discountValue, payload.currencyCode, attempt.digits)}
        {" · "}{t("invoiceNew.tax")} {payload.taxEnabled ? payload.taxRateBps / 100 : 0}%</p>
      {payload.notes && <p className="whitespace-pre-wrap">{payload.notes}</p>}
    </>}
    <div className="flex flex-wrap gap-2">
      {state.step === "unknown" || state.step === "storage"
        ? <Button onClick={creation.recheck}>{en ? "Check again" : "Periksa lagi"}</Button>
        : <>
          {state.step === "missing" && <Button onClick={creation.retry}>{en ? "Retry save" : "Coba simpan lagi"}</Button>}
          <Button variant="outline" onClick={() => {
            if (confirm(en ? "Discard this attempt on this device?" : "Buang isian ini di perangkat ini?")) creation.discard();
          }}>{en ? "Discard" : "Buang isian"}</Button>
        </>}
    </div>
  </aside>;
}
