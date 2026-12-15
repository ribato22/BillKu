"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter,
  DialogHeader, DialogTitle, DialogTrigger,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import {
  Plus, Trash2, Loader2, Receipt, TrendingDown, PieChart,
} from "lucide-react";
import { toast } from "sonner";
import { authService } from "@/lib/auth";
import { jakartaDay } from "@/lib/jakarta-date";
import { formatMoney, toMinorUnits, type MinorAmount } from "@/lib/money";
import { CurrencyPicker, type ReportCurrency } from "@/components/report-currency";
import { CashAccountPicker } from "@/components/cash-account-picker";
import { useAuth } from "@/components/auth-provider";
import { generateId } from "@/lib/id";

interface Expense {
  id: string;
  categoryType: string;
  description: string;
  amount: MinorAmount;
  currencyCode: string;
  date: string;
  vendorName?: string;
  notes?: string;
  createdAt: string;
}

interface ExpenseSummary extends ReportCurrency {
  categories: { category: string; total: MinorAmount; count: number }[];
  grandTotal: MinorAmount;
  transactionCount: number;
}

function newExpenseForm() {
  return { categoryType: "operational", description: "", amount: "", date: jakartaDay.format(new Date()),
    cashAccountId: "", vendorName: "", notes: "" };
}

type ExpenseAttempt = {
  idempotencyKey: string;
  currencyCode: string;
  amount: number;
  form: ReturnType<typeof newExpenseForm>;
};

function readAttempt(key: string): ExpenseAttempt | null {
  try {
    const saved = sessionStorage.getItem(key);
    if (!saved) return null;
    const attempt: ExpenseAttempt = JSON.parse(saved);
    if (!attempt.idempotencyKey || !attempt.currencyCode || !Number.isSafeInteger(attempt.amount) ||
        typeof attempt.form?.description !== "string") return null;
    // Requests started before account selection should still retry without an account.
    return { ...attempt, form: { ...attempt.form, cashAccountId: attempt.form.cashAccountId ?? "" } };
  } catch { return null; }
}

export default function ExpensesPage() {
  const { business, user } = useAuth();
  if (!business || !user) return null;
  const storageKey = `billku:expense-attempt:${business.id}:${user.id}`;
  return <ExpenseLedger key={storageKey} storageKey={storageKey} />;
}

function ExpenseLedger({ storageKey }: { storageKey: string }) {
  const t = useTranslations("expenses");
  const tc = useTranslations("common");
  const tp = useTranslations("payments");

  const CATEGORIES = [
    { value: "operational", label: t("categoryOperational") },
    { value: "material", label: t("categoryMaterial") },
    { value: "salary", label: t("categorySalary") },
    { value: "utilities", label: t("categoryUtilities") },
    { value: "marketing", label: t("categoryMarketing") },
    { value: "other", label: t("categoryOther") },
  ];

  const [result, setResult] = useState<{ key: string; expenses: Expense[]; summary: ExpenseSummary; totalPages: number } | null>(null);
  const [failure, setFailure] = useState("");
  const [pending, setPending] = useState(() => readAttempt(storageKey));
  const [currency, setCurrency] = useState(pending?.currencyCode ?? "");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [page, setPage] = useState(1);
  const [revision, setRevision] = useState(0);
  const [saving, setSaving] = useState(false);
  const [isDialogOpen, setIsDialogOpen] = useState(!!pending);
  const [categoryFilter, setCategoryFilter] = useState<string>("all");
  const [formData, setFormData] = useState(() => pending?.form ?? newExpenseForm());
  const sending = useRef(false);

  const filters = new URLSearchParams();
  if (currency) filters.set("currencyCode", currency);
  if (from) filters.set("from", from);
  if (to) filters.set("to", to);
  if (categoryFilter !== "all") filters.set("categoryType", categoryFilter);
  const query = filters.toString();
  const key = [query, page, revision].join("|");
  const current = result?.key === key ? result : null;
  const summary = current?.summary;
  const expenses = current?.expenses ?? [];
  const loading = !current && failure !== key;
  const reload = () => setRevision(value => value + 1);
  const money = (amount: MinorAmount) => summary ? formatMoney(amount, summary.currencyCode, summary.currencyMinorUnit) : "—";

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      try {
        const response = await authService.fetchWithAuth("/expenses/summary?" + query, { signal });
        if (!response.ok) throw new Error("Expense summary unavailable");
        const { data: summary }: { data: ExpenseSummary } = await response.json();
        const listQuery = new URLSearchParams(query);
        listQuery.set("currencyCode", summary.currencyCode);
        listQuery.set("page", String(page));
        const rows = await authService.fetchWithAuth("/expenses?" + listQuery.toString(), { signal });
        if (!rows.ok) throw new Error("Expense list unavailable");
        const list = await rows.json();
        if (signal.aborted) return;
        const last = Math.max(1, list.pagination.totalPages);
        if (page > last) { setPage(last); return; }
        setResult({ key, summary, expenses: list.data, totalPages: last });
      } catch {
        if (!signal.aborted) setFailure(key);
      }
    }
    void load();
    return () => controller.abort();
  }, [key, query, page]);

  function openCreateDialog() {
    setFormData(pending?.form ?? newExpenseForm());
    setIsDialogOpen(true);
  }

  function clearAttempt() {
    setPending(null);
    try { sessionStorage.removeItem(storageKey); } catch { /* The in-memory attempt was cleared. */ }
  }

  async function handleSubmit() {
    if (sending.current) return;
    let attempt = pending;
    if (!attempt) {
      if (!summary) return;
      if (!formData.description.trim()) {
        toast.error(t("descriptionRequired"));
        return;
      }
      const amount = toMinorUnits(formData.amount.trim().replace(",", "."), summary.currencyMinorUnit);
      if (!Number.isSafeInteger(amount) || amount <= 0) {
        toast.error(t("amountRequired", { currency: summary.currencyCode, digits: summary.currencyMinorUnit }));
        return;
      }
      attempt = { idempotencyKey: generateId(), form: formData, amount, currencyCode: summary.currencyCode };
      setPending(attempt);
      try { sessionStorage.setItem(storageKey, JSON.stringify(attempt)); } catch { /* Keep this attempt in memory. */ }
    }
    sending.current = true;
    try {
      setSaving(true);
      const res = await authService.fetchWithAuth("/expenses", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...attempt.form, cashAccountId: attempt.form.cashAccountId || undefined,
          amount: attempt.amount, currencyCode: attempt.currencyCode, idempotencyKey: attempt.idempotencyKey }),
      });
      if (res.status === 400 || res.status === 409) {
        clearAttempt();
        if (res.status === 409) { setIsDialogOpen(false); reload(); }
        const detail = await res.json().catch(() => null);
        toast.error(typeof detail?.message === "string" ? detail.message : t("createError"));
        return;
      }
      if (!res.ok || !(await res.json()).data?.id) throw new Error("Expense not confirmed");
      clearAttempt();
      toast.success(t("createSuccess"));
      setIsDialogOpen(false);
      setCurrency(attempt.currencyCode);
      setPage(1);
      reload();
    } catch {
      toast.error(t("pendingSave"));
    } finally {
      sending.current = false;
      setSaving(false);
    }
  }

  async function handleDelete(e: Expense) {
    if (!confirm(t("deleteConfirm", { description: e.description }))) return;
    try {
      const response = await authService.fetchWithAuth(`/expenses/${e.id}`, { method: "DELETE" });
      if (!response.ok) throw new Error("Expense deletion failed");
      toast.success(t("deleteSuccess"));
      reload();
    } catch {
      toast.error(t("deleteError"));
    }
  }

  function getCategoryLabel(val: string) {
    return CATEGORIES.find((c) => c.value === val)?.label || val;
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">{t("title")}</h1>
          <p className="text-muted-foreground">{t("subtitle")}</p>
        </div>
        <Dialog open={isDialogOpen} onOpenChange={open => { if (!sending.current) setIsDialogOpen(open); }}>
          <DialogTrigger asChild>
            <Button onClick={openCreateDialog} disabled={!summary && !pending}>
              <Plus className="mr-2 h-4 w-4" /> {t(pending ? "retryExpense" : "addExpense")}
            </Button>
          </DialogTrigger>
          <DialogContent className="max-h-[92dvh] grid-cols-1 grid-rows-[auto_minmax(0,1fr)_auto] sm:max-w-md">
            <DialogHeader>
              <DialogTitle>{t("newExpense")}</DialogTitle>
              <DialogDescription>{t("newExpenseDesc")}</DialogDescription>
            </DialogHeader>
            <fieldset className="grid min-h-0 min-w-0 grid-cols-1 gap-4 overflow-y-auto p-1" disabled={saving || !!pending}>
              {pending && !saving && <p role="status" className="text-sm text-muted-foreground">{t("pendingSave")}</p>}
              <div className="space-y-2">
                <Label>{t("categoryLabel")}</Label>
                <Select value={formData.categoryType} onValueChange={(v) => setFormData({ ...formData, categoryType: v })}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {CATEGORIES.map((c) => (
                      <SelectItem key={c.value} value={c.value}>{c.label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label htmlFor="expense-description">{t("descriptionLabel")}</Label>
                <Input id="expense-description" placeholder={t("descriptionPlaceholder")} value={formData.description}
                  onChange={(e) => setFormData({ ...formData, description: e.target.value })} />
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label htmlFor="expense-amount">{t("amountLabel", { currency: pending?.currencyCode ?? summary?.currencyCode ?? "" })}</Label>
                  <Input id="expense-amount" inputMode="decimal" value={formData.amount}
                    onChange={(e) => setFormData({ ...formData, amount: e.target.value })} />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="expense-date">{t("dateLabel")}</Label>
                  <Input id="expense-date" type="date" value={formData.date}
                    onChange={(e) => setFormData({ ...formData, date: e.target.value })} />
                </div>
              </div>
              <CashAccountPicker direction="outgoing" currencyCode={pending?.currencyCode ?? summary?.currencyCode ?? ""}
                date={formData.date} value={formData.cashAccountId} disabled={saving || !!pending}
                onChange={cashAccountId => setFormData({ ...formData, cashAccountId })} />
              <div className="space-y-2">
                <Label>{t("vendorLabel")}</Label>
                <Input placeholder={t("vendorPlaceholder")} value={formData.vendorName}
                  onChange={(e) => setFormData({ ...formData, vendorName: e.target.value })} />
              </div>
              <div className="space-y-2">
                <Label>{t("notesLabel")}</Label>
                <Input placeholder={t("notesPlaceholder")} value={formData.notes}
                  onChange={(e) => setFormData({ ...formData, notes: e.target.value })} />
              </div>
            </fieldset>
            <DialogFooter>
              <Button variant="outline" disabled={saving} onClick={() => setIsDialogOpen(false)}>{tc(pending ? "close" : "cancel")}</Button>
              <Button onClick={handleSubmit} disabled={(!summary && !pending) || saving}>{pending && !saving ? t("retryExpense") : tc("save")}</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>

      <div className="flex flex-wrap items-end gap-4">
        {result && <CurrencyPicker value={currency || result.summary.currencyCode} options={result.summary.availableCurrencies}
          onChange={code => { setCurrency(code); setPage(1); }} />}
        <label className="min-w-0 text-sm">{tp("fromDate")}
          <Input type="date" value={from} max={to || undefined} onChange={e => { setFrom(e.target.value); setPage(1); }} />
        </label>
        <label className="min-w-0 text-sm">{tp("toDate")}
          <Input type="date" value={to} min={from || undefined} onChange={e => { setTo(e.target.value); setPage(1); }} />
        </label>
        <Select value={categoryFilter} onValueChange={value => { setCategoryFilter(value); setPage(1); }}>
          <SelectTrigger aria-label={t("categoryColumn")} className="w-[180px]"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{t("allCategories")}</SelectItem>
            {CATEGORIES.map(c => <SelectItem key={c.value} value={c.value}>{c.label}</SelectItem>)}
          </SelectContent>
        </Select>
      </div>

      <div className="grid gap-4 sm:grid-cols-3">
        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">{t("totalExpenses")}</CardTitle>
            <TrendingDown className="h-4 w-4 text-red-500" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold text-red-600">
              {summary ? money(summary.grandTotal) : "—"}
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">{t("transactionCount")}</CardTitle>
            <Receipt className="h-4 w-4 text-muted-foreground" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{summary?.transactionCount ?? "—"}</div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">{t("categories")}</CardTitle>
            <PieChart className="h-4 w-4 text-muted-foreground" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{summary?.categories.length ?? "—"}</div>
          </CardContent>
        </Card>
      </div>

      {summary && summary.categories.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle className="text-sm font-medium">{t("categoryBreakdown")}</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="space-y-2">
              {summary.categories.map((cat) => (
                <div key={cat.category} className="flex items-center justify-between">
                  <span className="text-sm">{getCategoryLabel(cat.category)} ({cat.count})</span>
                  <span className="font-medium">{money(cat.total)}</span>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardContent className="p-0">
          {loading ? (
            <div className="flex items-center justify-center py-12">
              <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
            </div>
          ) : !current ? (
            <div role="alert" className="space-y-3 p-6 text-center">
              <p>{t("loadError")}</p><Button variant="outline" onClick={reload}>{tc("tryAgain")}</Button>
            </div>
          ) : expenses.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-12 text-center">
              <Receipt className="h-12 w-12 text-muted-foreground/50" />
              <h3 className="mt-4 text-lg font-semibold">{t("noExpenses")}</h3>
              <p className="text-muted-foreground">{t("addFirst")}</p>
              <Button className="mt-4" onClick={openCreateDialog}>
                <Plus className="mr-2 h-4 w-4" /> {t("addExpense")}
              </Button>
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t("dateColumn")}</TableHead>
                  <TableHead>{t("categoryColumn")}</TableHead>
                  <TableHead>{t("descriptionColumn")}</TableHead>
                  <TableHead>{t("vendorColumn")}</TableHead>
                  <TableHead className="text-right">{t("amountColumn")}</TableHead>
                  <TableHead className="w-[80px]">{tc("actions")}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {expenses.map((e) => (
                  <TableRow key={e.id}>
                    <TableCell>{new Date(e.date).toLocaleDateString("id-ID", { timeZone: "Asia/Jakarta" })}</TableCell>
                    <TableCell>{getCategoryLabel(e.categoryType)}</TableCell>
                    <TableCell className="font-medium">{e.description}</TableCell>
                    <TableCell>{e.vendorName || "-"}</TableCell>
                    <TableCell className="text-right font-medium text-red-600">
                      {money(e.amount)}
                    </TableCell>
                    <TableCell>
                      <Button variant="ghost" size="icon" className="text-destructive"
                        onClick={() => handleDelete(e)}>
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
          {current && current.totalPages > 1 && (
            <div className="flex flex-wrap items-center justify-end gap-3 p-3">
              <Button variant="outline" disabled={page === 1} onClick={() => setPage(page - 1)}>{tc("previous")}</Button>
              <span className="text-sm tabular-nums">{page} / {current.totalPages}</span>
              <Button variant="outline" disabled={page >= current.totalPages} onClick={() => setPage(page + 1)}>{tc("next")}</Button>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
