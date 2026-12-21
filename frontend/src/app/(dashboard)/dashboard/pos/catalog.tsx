"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { useLocale } from "next-intl";
import { Plus, Search, X } from "lucide-react";
import { authService } from "@/lib/auth";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAuth } from "@/components/auth-provider";
import { BarcodeScanner, ProductBarcode } from "./barcode";
import { money, type Product, type Register, type CartLine } from "./types";

async function products(q: string, signal: AbortSignal): Promise<Product[]> {
  const res = await authService.fetchWithAuth("/pos/products/search?q=" + encodeURIComponent(q), {
    cache: "no-store", signal,
  });
  if (!res.ok) throw Error("Search failed");
  return (await res.json()).data;
}

export function Catalog({ shift, add, lines, hidden }: {
  shift: Register; add: (product: Product) => void; lines: CartLine[]; hidden: boolean;
}) {
  const locale = useLocale();
  const { role } = useAuth();
  const t = (id: string, en: string) => locale === "id" ? id : en;
  const [term, setTerm] = useState("");
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ term: string; rows: Product[] | null }>();
  const [scanStatus, setScanStatus] = useState<"loading" | "missing" | "failed" | null>(null);
  const field = useRef<HTMLInputElement>(null);
  const scanning = useRef<AbortController | null>(null);
  const query = term.trim();
  const rows = result?.term === query ? result.rows : undefined;
  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      products(query, controller.signal).then(items => {
        if (!controller.signal.aborted) setResult({ term: query, rows: items });
      }).catch(() => {
        if (!controller.signal.aborted) setResult({ term: query, rows: null });
      });
    }, query ? 180 : 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [query, shift, revision]);
  useEffect(() => () => scanning.current?.abort(), []);

  const scan = useCallback(async (code: string) => {
    if (scanning.current || !code.trim()) return;
    const controller = new AbortController();
    scanning.current = controller;
    setScanStatus("loading");
    try {
      const matches = await products(code.trim(), controller.signal);
      if (controller.signal.aborted) return;
      const product = matches.find(p => p.barcode === code.trim());
      if (product) {
        add(product);
        setScanStatus(null);
        setTerm("");
      } else {
        setScanStatus("missing");
        setTerm(code.trim());
      }
    } catch {
      if (!controller.signal.aborted) setScanStatus("failed");
    } finally {
      scanning.current = null;
      field.current?.focus();
      field.current?.select();
    }
  }, [add]);

  const search = t("Cari produk atau barcode", "Search products or barcodes");
  return <section aria-label={t("Produk", "Products")} className={(hidden ? "hidden lg:block " : "") + "min-w-0 space-y-3 pb-24 lg:pb-0"}>
    <div className="flex items-center gap-2">
      <div className="relative min-w-0 flex-1">
        <Search aria-hidden className="absolute top-3.5 left-3 size-4 text-muted-foreground" />
        <Input ref={field} type="text" className="px-9" maxLength={500} value={term} autoComplete="off"
          onChange={event => { setTerm(event.target.value); setScanStatus(null); }}
          placeholder={search} aria-label={search} readOnly={scanStatus === "loading"}
          onKeyDown={event => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void scan(term);
            }
          }} />
        {term && <Button size="icon" variant="ghost" className="absolute top-0 right-0"
          aria-label={t("Hapus pencarian", "Clear search")}
          onClick={() => { setTerm(""); setScanStatus(null); field.current?.focus(); }}><X /></Button>}
      </div>
      <BarcodeScanner onScan={scan} />
    </div>
    {scanStatus && <p role="status" className="text-sm">{scanStatus === "missing" ?
      role !== "owner" ? t("Barcode belum terdaftar. Pilih produk.", "Unassigned barcode. Choose a product.") :
      t("Barcode belum terdaftar. Pilih produk atau atur barcode pada kartu produk.", "Unassigned barcode. Choose a product or set its barcode.") :
      scanStatus === "failed" ? t("Gagal membaca produk. Coba lagi.", "Unable to load this product. Try again.") :
      t("Memeriksa barcode…", "Checking barcode…")}</p>}
    {rows === undefined ? <p role="status" className="text-sm">{t("Mencari produk…", "Finding products…")}</p> :
      !rows ? <Button variant="outline" onClick={() => setRevision(v => v + 1)}>{t("Muat ulang produk", "Reload products")}</Button> :
      !rows.length ? <div className="bk-paper space-y-3 p-5 text-sm">
        <p>{query ? t("Produk tidak ditemukan.", "No matching products.") : t("Tambahkan produk pertama untuk mulai berjualan.", "Add your first product to begin.")}</p>
        <Button asChild variant="outline"><Link href="/dashboard/products">{t("Kelola produk", "Manage products")}</Link></Button>
      </div> : <>
        <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,9.25rem),1fr))] gap-2 sm:gap-3">
          {rows.map(product => {
            const qty = lines.find(line => line.product.id === product.id)?.qty ?? 0;
            const left = product.currentStock - qty;
            const empty = product.trackStock && left <= 0;
            return <article key={product.id} className={"bk-paper flex min-w-0 flex-col transition-colors " + (qty ? "ring-1 ring-primary" : "")}>
              <button type="button" aria-label={t("Tambah ", "Add ") + product.name}
                className="flex min-h-25 flex-1 flex-col items-start justify-between gap-3 p-3 text-left transition-colors enabled:hover:bg-secondary disabled:opacity-55"
                onClick={() => add(product)} disabled={empty || !Number.isSafeInteger(Number(product.price))}>
                <span className="flex w-full justify-between gap-1 text-sm font-semibold wrap-anywhere">
                  {product.name}
                  <span className="flex h-6 shrink-0 items-center justify-center gap-1 rounded-full bg-primary/10 px-1.5 text-xs text-primary">
                    {qty ? <span className="tabular-nums">{qty}</span> : null}
                    {!empty && <Plus aria-hidden className="size-3.5" />}
                    {empty && !qty ? "0" : null}
                  </span>
                </span>
                <span className="bk-amount text-base font-semibold text-primary">{money(shift, product.price)}</span>
              </button>
              <div className="bk-perforation flex min-h-11 items-center justify-between gap-1 pr-1 pl-3">
                <span className={"text-xs wrap-anywhere " + (empty ? "text-destructive" : "text-muted-foreground")}>
                  {empty ? t("Stok habis", "Sold out") : product.trackStock ?
                    t("Sisa ", "Left ") + left + " " + (product.unit || "") : product.unit || t("Tanpa stok", "Untracked")}
                </span>
                {role === "owner" && <ProductBarcode product={product} onSaved={() => setRevision(v => v + 1)} />}
              </div>
            </article>;
          })}
        </div>
        {rows.length >= 20 && <p className="text-sm text-muted-foreground">
          {t("Menampilkan 20 produk pertama. Cari nama atau barcode untuk produk lain.", "Showing the first 20 products. Search by name or barcode for more.")}
        </p>}
      </>}
    <p role="status" className="sr-only">{t("Isi keranjang", "Cart contents")} · {lines.map(line => line.product.name + " × " + line.qty).join(", ")}</p>
  </section>;
}
