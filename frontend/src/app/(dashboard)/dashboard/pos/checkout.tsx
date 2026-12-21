"use client";

import { useState, useRef } from "react";
import { useLocale } from "next-intl";
import { ArrowLeft, ArrowRight, Banknote, Check, Landmark, Minus, Plus, QrCode, ShoppingBag, Trash2 } from "lucide-react";
import { useAuth } from "@/components/auth-provider";
import { CashAccountPicker } from "@/components/cash-account-picker";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { generateId } from "@/lib/id";
import { jakartaDay } from "@/lib/jakarta-date";
import type { Attempt } from "./sale-attempt";
import { methodLabel, minor, money, type CartLine, type Register } from "./types";

const methods = [["cash", Banknote], ["qris", QrCode], ["transfer", Landmark]] as const;
type Method = typeof methods[number][0];

function unitInput(value: number, digits: number) {
  if (!digits) return String(value);
  const decimal = String(value).padStart(digits + 1, "0");
  return decimal.slice(0, -digits) + "." + decimal.slice(-digits);
}

export function Checkout({ shift, lines, adjust, submit, review, setReview, disabled }: {
  shift: Register; lines: CartLine[]; adjust: (id: string, qty: number) => void;
  submit: (item: Attempt) => void; review: boolean; setReview: (value: boolean) => void; disabled: boolean;
}) {
  const locale = useLocale();
  const { role } = useAuth();
  const t = (id: string, en: string) => locale === "id" ? id : en;
  const [tender, setTender] = useState("");
  const [discount, setDiscount] = useState("");
  const [tax, setTax] = useState("");
  const [account, setAccount] = useState("");
  const [method, setMethod] = useState<Method>("cash");
  const heading = useRef<HTMLHeadingElement>(null);
  const { currencyMinorUnit: digits, currencyCode } = shift;
  const count = lines.reduce((sum, line) => sum + line.qty, 0);
  const subtotal = lines.reduce((sum, line) => sum + line.qty * Number(line.product.price), 0);
  const reduction = minor(discount || "0", digits);
  const rate = minor(tax || "0", 0);
  const validDiscount = Number.isSafeInteger(reduction) && reduction <= subtotal;
  const validRate = Number.isSafeInteger(rate) && rate <= 100;
  const base = subtotal - reduction;
  const taxAmount = validRate && validDiscount && Number.isSafeInteger(subtotal)
    ? Number((BigInt(base) * BigInt(rate) + BigInt(50)) / BigInt(100)) : NaN;
  const total = base + taxAmount;
  const valid = Number.isSafeInteger(total);
  const cash = method === "cash" && total > 0;
  const received = cash ? minor(tender, digits) : 0;
  const payable = valid && (!cash || received >= total);
  const sum = valid ? money(shift, total) : "—";
  const label = t("Keranjang", "Cart") + " (" + count + ")";

  function pay() {
    if (!lines.length || disabled || !payable) return;
    submit({ sessionId: shift.id, currencyCode, currencyMinorUnit: digits, total,
      body: { requestId: generateId(), paymentMethod: total ? method : "cash", taxPercent: rate, discount: reduction,
        ...(cash && { cashReceived: received }), ...(account && total > 0 && { cashAccountId: account }),
        items: lines.map(({ product, qty }) => ({
          productId: product.id, productName: product.name, unitPrice: Number(product.price), qty,
        })),
      },
    });
  }

  const inputMode = digits ? "decimal" : "numeric";
  return <>
    {!review && !!lines.length &&
      <div className="fixed inset-x-0 bottom-0 z-20 border-t bg-card p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] md:left-auto md:w-md md:rounded-tl-lg lg:hidden">
        <Button className="w-full min-h-13 justify-between whitespace-normal" onClick={() => {
          setReview(true);
          requestAnimationFrame(() => {
            heading.current?.focus({ preventScroll: true });
            heading.current?.closest("section")?.scrollIntoView({ block: "start" });
          });
        }}>
          <span className="flex items-center gap-2"><ShoppingBag aria-hidden />{label}</span>
          <span className="bk-amount flex min-w-0 items-center gap-2">{sum}<ArrowRight aria-hidden /></span>
        </Button>
      </div>}
    <section className={(review ? "" : "hidden lg:block ") +
      "bk-paper min-w-0 scroll-mt-2 scroll-pb-24 self-start text-sm lg:sticky lg:top-3 lg:max-h-[max(26rem,calc(100dvh-15.5rem))] lg:overflow-y-auto [&_input]:scroll-mb-24 [&_select]:scroll-mb-24"}>
      <div className="bk-weave flex items-center gap-2 border-b bg-secondary/60 px-3 py-2 text-primary lg:px-4 lg:py-3">
        <Button size="icon" variant="ghost" className="lg:hidden" onClick={() => setReview(false)}
          aria-label={t("Kembali ke produk", "Back to products")}><ArrowLeft /></Button>
        <ShoppingBag aria-hidden className="hidden size-5 lg:block" />
        <h2 ref={heading} tabIndex={-1} className="text-base font-semibold outline-none">{label}</h2>
      </div>
      {!lines.length ? <p className="p-6 text-center leading-relaxed text-muted-foreground">
        {t("Pilih produk atau pindai barcode untuk mulai.", "Choose a product or scan a barcode to begin.")}
      </p> : <>
        <ul className="divide-y divide-dashed px-4">
          {lines.map(({ product, qty }) => <li className="flex items-center justify-between gap-2 py-2" key={product.id}>
              <div className="min-w-0 space-y-0.5">
                <p className="font-semibold wrap-anywhere">{product.name}</p>
                <p className="bk-amount font-medium">{money(shift, qty * Number(product.price))}</p>
                {qty > 1 && <p className="bk-amount text-xs text-muted-foreground">
                  {money(shift, product.price)} / {product.unit || t("unit", "item")}
                </p>}
              </div>
              <div className="flex shrink-0 items-center rounded-md border">
                <Button size="icon" variant="ghost" aria-label={t("Kurangi ", "Decrease ") + product.name}
                  onClick={() => adjust(product.id, qty - 1)}>{qty === 1 ? <Trash2 /> : <Minus />}</Button>
                <span className="bk-amount min-w-6 text-center">{qty}</span>
                <Button size="icon" variant="ghost" aria-label={t("Tambah satu ", "Increase ") + product.name}
                  disabled={product.trackStock && qty >= product.currentStock || qty >= 2147483647}
                  onClick={() => adjust(product.id, qty + 1)}><Plus /></Button>
              </div>
          </li>)}
        </ul>
        <div className="bk-perforation space-y-2 px-4 py-3">
          <div className="flex justify-between gap-3"><span>Subtotal</span><span className="bk-amount">{money(shift, subtotal)}</span></div>
          <div className="grid grid-cols-[3fr_2fr] gap-3">
            {role === "owner" && <label className="min-w-0 space-y-1 font-medium">{t("Diskon transaksi", "Sale discount")}
              <Input inputMode={inputMode} aria-invalid={!validDiscount} maxLength={24} value={discount}
                placeholder={currencyCode} onChange={event => setDiscount(event.target.value)} />
            </label>}
            <label className="min-w-0 space-y-1 font-medium">{t("Pajak (%)", "Tax (%)")}
              <Input inputMode="numeric" aria-invalid={!validRate} maxLength={3} value={tax}
                placeholder="0" onChange={event => setTax(event.target.value)} />
            </label>
          </div>
          {!valid ? <p role="alert" className="text-destructive">{!validDiscount ?
            t("Periksa diskon, maksimal sebesar subtotal.", "Discount cannot exceed subtotal.") : !validRate ?
            t("Pilih pajak bulat 0–100%.", "Enter a whole percentage from 0 to 100.") :
            t("Nilai terlalu besar.", "Amount too large.")}</p> :
            rate > 0 && <div className="flex justify-between gap-3 text-muted-foreground">
              <span>{t("Pajak", "Tax")} · {rate}%</span><span className="bk-amount">{money(shift, taxAmount)}</span>
            </div>}
          <div className="bk-total flex items-baseline justify-between gap-3 pt-3">
            <span>Total</span><span className="bk-amount text-xl text-primary">{sum}</span>
          </div>
          {valid && total > 0 && <>
            <div role="group" aria-label={t("Metode pembayaran", "Payment method")} className="grid grid-cols-3 gap-1.5">
              {methods.map(([key, Icon]) => <Button key={key} aria-pressed={key === method}
                className="min-w-0 flex-col gap-1 whitespace-normal px-1 text-xs has-[>svg]:px-1"
                onClick={() => { if (key !== method) { setAccount(""); setTender(""); setMethod(key); } }}
                variant={method === key ? "default" : "outline"}>
                <Icon aria-hidden />{methodLabel(key, t)}
              </Button>)}
            </div>
            {cash ? <>
              <div className="flex items-end gap-2">
                <label className="min-w-0 flex-1 space-y-1 font-medium">{t("Uang diterima", "Cash received")}
                  <Input inputMode={inputMode} maxLength={24} value={tender} placeholder={currencyCode}
                    aria-invalid={!!tender && !payable} onChange={event => setTender(event.target.value)} />
                </label>
                <Button variant="outline" onClick={() => setTender(unitInput(total, digits))}>{t("Uang pas", "Exact")}</Button>
              </div>
              {!!tender && !payable ? <p role="alert" className="text-destructive">{t("Uang belum cukup atau formatnya salah.", "Check amount and format.")}</p> :
                <div className="flex justify-between gap-2"><span>{t("Kembalian", "Change")}</span>
                  <span className="bk-amount font-semibold">{payable ? money(shift, received - total) : "—"}</span>
                </div>}
            </> : <p className="text-xs leading-relaxed text-muted-foreground">{t(
              "Pencatatan manual. Pastikan dana sudah masuk sebelum menekan Bayar.",
              "Manual entry. Confirm receipt of funds before selecting Pay.")}</p>}
            {cash && shift.drawerAccountId ? <p className="text-xs text-muted-foreground">
              {t("Tunai masuk ke akun kas laci sif ini.", "Cash goes to this shift’s drawer account.")}
            </p> : role === "owner" && <CashAccountPicker direction="incoming" currencyCode={currencyCode} date={jakartaDay.format(new Date())}
              value={account} onChange={setAccount} disabled={disabled} />}
          </>}
        </div>
        <div className="sticky bottom-0 border-t bg-card p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          <Button disabled={disabled || !payable} onClick={pay}
            className="bk-amount min-h-12 w-full whitespace-normal text-base">
            <Check aria-hidden />{total === 0 ? t("Simpan tanpa pembayaran", "Save free sale") : t("Bayar ", "Pay ") + sum}
          </Button>
        </div>
      </>}
    </section>
  </>;
}
