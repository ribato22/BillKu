"use client";

import { useEffect, useEffectEvent, useRef, useState } from "react";
import { useLocale } from "next-intl";
import { Barcode, Camera, CameraOff, ScanBarcode, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { authService } from "@/lib/auth";
import type { Product, Translate } from "./types";

type Detector = { detect(video: HTMLVideoElement): Promise<{ rawValue: string }[]> };

function cameraSupport() {
  const Detector = (window as Window & { BarcodeDetector?: new () => Detector }).BarcodeDetector;
  return window.isSecureContext && typeof navigator.mediaDevices?.getUserMedia === "function" ? Detector : undefined;
}

function CameraReader({ t, onCode, disabled }: { t: Translate; onCode: (code: string) => void; disabled: boolean }) {
  const [active, setActive] = useState(false);
  const [error, setError] = useState("");
  const video = useRef<HTMLVideoElement>(null);
  const receive = useEffectEvent(onCode);
  const Detector = cameraSupport();

  useEffect(() => {
    if (!active || !Detector || disabled) return;
    const BarcodeReader = Detector;
    const player = video.current!;
    let stream: MediaStream | undefined;
    let timer: number | undefined;
    let stopped = false;

    function stop() {
      stopped = true;
      clearTimeout(timer);
      stream?.getTracks().forEach(track => track.stop());
      stream = undefined;
      player.srcObject = null;
    }
    function pause() {
      if (document.hidden) {
        stop();
        setActive(false);
      }
    }
    async function read() {
      try {
        const detector = new BarcodeReader();
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false });
        // Permission may arrive after the dialog was dismissed.
        if (stopped) return stop();
        player.srcObject = stream;
        await player.play();
        async function scan() {
          if (stopped) return;
          try {
            const codes = await detector.detect(player);
            if (stopped) return;
            if (codes.length === 1 && codes[0].rawValue) {
              stop();
              setActive(false);
              receive(codes[0].rawValue);
            } else timer = window.setTimeout(scan, 210);
          } catch (reason) { fail(reason); }
        }
        await scan();
      } catch (reason) { fail(reason); }
    }
    function fail(reason: unknown) {
      if (stopped) return;
      stop();
      setActive(false);
      setError(reason instanceof Error && reason.name === "NotAllowedError" ? "denied" : "unavailable");
    }
    document.addEventListener("visibilitychange", pause);
    void read();
    return () => {
      document.removeEventListener("visibilitychange", pause);
      stop();
    };
  }, [active, Detector, disabled]);

  if (!Detector) return <p className="text-sm text-muted-foreground">
    {t("Kamera pemindai tidak tersedia di peramban ini. Ketik barcode secara manual atau gunakan pemindai USB.",
      "Camera scanning is unavailable in this browser. Enter a barcode manually or use a USB scanner.")}
  </p>;
  return <div className="space-y-2">
    {active && <div className="relative aspect-video overflow-hidden rounded-md bg-black">
      <video className="size-full object-cover" playsInline muted ref={video}
        aria-label={t("Pratinjau kamera", "Camera preview")} />
      <div className="pointer-events-none absolute inset-x-[10%] inset-y-[24%] rounded border-2 border-white shadow-[0_0_0_120px_#0006]" />
    </div>}
    {error && <p className="text-sm text-destructive" role="alert">{error === "denied"
      ? t("Izinkan kamera di pengaturan peramban atau ketik barcode.", "Allow camera access in your browser or enter the code.")
      : t("Kamera tidak siap. Coba lagi atau ketik barcode.", "Camera unavailable. Try again or enter the code.")}</p>}
    <Button type="button" variant="outline" className="w-full" disabled={disabled} onClick={() => {
      setError("");
      setActive(!active);
    }}>
      {active ? <><CameraOff aria-hidden />{t("Matikan kamera", "Stop camera")}</> :
        <><Camera aria-hidden />{t("Buka kamera", "Open camera")}</>}
    </Button>
  </div>;
}

type Action = { product: Product; onSaved: (barcode: string | null) => void; onScan?: never } |
  { product?: never; onSaved?: never; onScan: (code: string) => void };

const validCode = (value: string) => /^[ -~]{1,64}$/.test(value);

function BarcodeForm({ action, close, t }: { action: Action; close: () => void; t: Translate }) {
  const { product } = action;
  // A refreshed product list must not silently replace the revision being edited.
  const [expectedBarcode] = useState(product?.barcode ?? null);
  const [text, setText] = useState(expectedBarcode ?? "");
  const [remove, setRemove] = useState(false);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const code = text.trim();
  const invalid = t("Gunakan 1–64 huruf Latin tanpa aksen, angka, spasi atau simbol ASCII.",
    "Enter 1–64 printable ASCII characters.");

  async function submit(value: string | null) {
    if (saving) return;
    if (value !== null && !validCode(value)) {
      setError(invalid);
      return;
    }
    if (!product) {
      if (value) {
        close();
        action.onScan(value);
      }
      return;
    }
    setSaving(true);
    setError("");
    try {
      const response = await authService.fetchWithAuth("/pos/products/" + encodeURIComponent(product.id) + "/barcode", {
        method: "POST", body: JSON.stringify({ barcode: value, expectedBarcode }),
      });
      if (response.status === 409) {
        setError(t("Barcode sudah dipakai atau data berubah. Periksa juga produk yang diarsipkan, lalu muat ulang.",
          "Barcode already assigned or product changed. Check archived products too, then reload."));
        return;
      }
      if (response.status === 404) {
        setError(t("Produk sudah tidak tersedia. Muat ulang daftar.", "Product unavailable. Reload the list."));
        return;
      }
      if (!response.ok) throw Error();
      const updated = (await response.json()).data;
      if (updated.id !== product.id || updated.barcode !== value) throw Error();
      action.onSaved(value);
      close();
    } catch {
      setError(t("Barcode belum terkonfirmasi. Muat ulang untuk memeriksa hasilnya.",
        "Barcode change unconfirmed. Reload to check the result."));
    } finally { setSaving(false); }
  }

  return <>
    <div className="min-w-0 pr-6">
      <DialogTitle>{product ? t("Atur barcode", "Set barcode") : t("Pindai barcode", "Scan barcode")}</DialogTitle>
      <DialogDescription className="mt-2 wrap-anywhere">{product ? product.name :
        t("Pindai satu barcode untuk menambahkan produk ke keranjang.", "Scan one barcode to add the product to the cart.")}</DialogDescription>
    </div>
    {!remove && <>
      <CameraReader t={t} disabled={saving} onCode={value => {
        if (!validCode(value.trim())) return setError(invalid);
        if (!product) void submit(value.trim());
        else { setText(value.trim()); setError(""); }
      }} />
      <label className="space-y-2 text-sm font-medium">
        Barcode
        <Input className="mt-1 font-mono" autoComplete="off" autoCapitalize="none" spellCheck={false}
          value={text} disabled={saving} onChange={event => { setText(event.target.value); setError(""); }}
          onKeyDown={event => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
            event.preventDefault();
            if (!product) void submit(code);
          }} />
      </label>
      {expectedBarcode && <Button type="button" variant="ghost" className="justify-start text-destructive"
        disabled={saving} onClick={() => { setError(""); setRemove(true); }}>
        <Trash2 aria-hidden />{t("Hapus barcode", "Remove barcode")}
      </Button>}
    </>}
    {remove && <p className="text-sm wrap-anywhere">
      {t("Hapus barcode " + expectedBarcode + " dari produk ini?", "Remove barcode " + expectedBarcode + " from this product?")}
    </p>}
    {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
    <div className="flex flex-wrap justify-end gap-2">
      <Button type="button" variant="outline" disabled={saving} onClick={() => {
        if (remove) { setError(""); setRemove(false); } else close();
      }}>{t("Batal", "Cancel")}</Button>
      <Button type="button" variant={remove ? "destructive" : "default"} aria-busy={saving}
        disabled={saving || (!remove && (!code || code === expectedBarcode))}
        onClick={() => void submit(remove ? null : code)}>
        {remove ? t("Ya, hapus", "Yes, remove") : product ? t("Simpan barcode", "Save barcode") : t("Tambahkan", "Add item")}
      </Button>
    </div>
  </>;
}

function BarcodeDialog(action: Action) {
  const locale = useLocale();
  const t: Translate = (id, en) => locale === "id" ? id : en;
  const [open, setOpen] = useState(false);
  const label = action.product ? t("Atur barcode ", "Set barcode for ") + action.product.name : t("Pindai barcode", "Scan barcode");
  return <Dialog open={open} onOpenChange={setOpen}>
    <DialogTrigger asChild>
      <Button type="button" size="icon" variant={action.product ? "ghost" : "outline"} title={label} aria-label={label}>
        {action.product ? <Barcode aria-hidden /> : <ScanBarcode aria-hidden />}
      </Button>
    </DialogTrigger>
    <DialogContent className="max-h-[92dvh] overflow-y-auto p-5 sm:max-w-sm">
      {open && <BarcodeForm action={action} close={() => setOpen(false)} t={t} />}
    </DialogContent>
  </Dialog>;
}

export function BarcodeScanner(props: { onScan: (code: string) => void }) {
  return <BarcodeDialog onScan={props.onScan} />;
}

export function ProductBarcode(props: { product: Product; onSaved: (barcode: string | null) => void }) {
  return <BarcodeDialog {...props} />;
}
