import { useLocale } from "next-intl";
import { toast } from "sonner";
import { useAuth } from "@/components/auth-provider";
import { authService } from "@/lib/auth";
import { generateId } from "@/lib/id";
import { bankAction, type BankAction } from "./bank-action";
import { recoverSettlement, settlementKey } from "./pos-attempt";
import { base, type BankEntry } from "./reconciliation";

export function useBankPost(entry: BankEntry) {
  const { role, business, user } = useAuth();
  const locale = useLocale();
  return async (action: BankAction["action"], body: object, preview = false) => {
    const { id, amount, date, currencyCode, currencyMinorUnit } = entry;
    if (preview) {
      return authService.fetchWithAuth(base + "/" + encodeURIComponent(id) + "/" + action + "/preview", {
        method: "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(30000),
      });
    }
    if (role !== "owner" || !business || !user) throw Error("Session changed");
    const key = settlementKey(business.id + ":" + user.id);
    const item = bankAction.parse({ entryId: id, date, amount, currencyCode, currencyMinorUnit,
      localId: generateId(), action, body });
    const result = await recoverSettlement(key, item, "new");
    if (!(result instanceof Response)) {
      toast.error(locale === "id" ? "Permintaan belum dikirim. Periksa tab lain dan ruang penyimpanan peramban."
        : "Request not sent. Check other tabs and available browser storage.");
      throw Error("Check pending bank action and browser storage");
    }
    return result;
  };
}
