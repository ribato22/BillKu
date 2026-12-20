import { useLocale } from "next-intl";
import { Button } from "@/components/ui/button";

type Props = {
  disabled: boolean;
  missing: boolean;
  label: string;
  check: (discard: boolean) => void;
  resend: () => void;
};

export function SubmissionActions({ disabled, missing, label, check, resend }: Props) {
  const id = useLocale() === "id";
  if (!missing) return <Button type="button" className="min-h-11" disabled={disabled} onClick={() => check(false)}>{label}</Button>;
  return <>
    <Button type="button" variant="outline" className="min-h-11" disabled={disabled} onClick={() => {
      if (window.confirm(id
        ? "Buang draf di peramban ini jika transaksi masih belum tercatat? Data yang sudah tersimpan tetap ada."
        : "Discard this draft if the transaction is still missing? Saved records will be kept.")) check(true);
    }}>{id ? "Buang draf" : "Discard draft"}</Button>
    <Button type="button" className="min-h-11" disabled={disabled} onClick={resend}>
      {id ? "Kirim ulang" : "Resend"}
    </Button>
  </>;
}
