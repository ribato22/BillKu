"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Plus,
  Search,
  CreditCard,
  Loader2,
  MoreHorizontal,
  Eye,
  Trash2,
  TrendingUp,
  Calendar,
  Landmark,
} from "lucide-react";
import { toast } from "sonner";
import { paymentService } from "@/lib/db/payments";
import { invoiceService } from "@/lib/db/invoices";
import { CurrencyPicker } from "@/components/report-currency";
import { CustomerDocumentLinks } from "@/components/customer-document-links";
import { formatMoney } from "@/lib/money";
import { authService } from "@/lib/auth";
import type { Payment, Invoice } from "@/lib/db";

type Receipt = Payment & { currencyCode?: string; gatewayLinkId?: string | null; receiptPublicId?: string | null };
type InvoiceRef = Pick<Invoice, "invoiceNumber" | "currencyCode" | "currencyMinorUnit">;

export default function PaymentsPage() {
  const t = useTranslations("payments");
  const tReceipt = useTranslations("paymentReceipt");
  const reconciliation = useTranslations("bankReconciliation");
  const tc = useTranslations("common");
  const [allPayments, setPayments] = useState<Receipt[]>([]);
  const [selectedCurrency, setCurrency] = useState("");
  const [onlineSource, setOnlineSource] = useState(false);
  const [invoices, setInvoices] = useState<Map<string, InvoiceRef>>(new Map());
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState("");
  const currencyFor = (p: Receipt) => p.currencyCode ?? invoices.get(p.invoiceId)?.currencyCode ?? "IDR";
  const currencies = [...new Set(allPayments.map(currencyFor))].sort();
  const currency = currencies.includes(selectedCurrency) ? selectedCurrency : (currencies.includes("IDR") ? "IDR" : currencies[0] ?? "IDR");
  const rows = allPayments.filter(row => currencyFor(row) === currency);
  const payments = rows.filter(row => !searchQuery.trim() || invoices.get(row.invoiceId)?.invoiceNumber.toLowerCase().includes(searchQuery.trim().toLowerCase()));
  const now = new Date();
  const monthly = rows.filter(row => { const date = new Date(row.paymentDate); return date.getMonth() === now.getMonth() && date.getFullYear() === now.getFullYear(); });
  const sum = (list: Receipt[]) => list.reduce((total, row) => total + Number(row.amount), 0);
  const stats = { total: rows.length, totalAmount: sum(rows), thisMonth: monthly.length, thisMonthAmount: sum(monthly) };
  const money = (amount: number) => formatMoney(amount, currency, rows.length ? invoices.get(rows[0].invoiceId)?.currencyMinorUnit : undefined);

  useEffect(() => {
    loadData();
  }, []);

  async function loadData() {
    try {
      setLoading(true);

      if (navigator.onLine) {
        const response = await authService.fetchWithAuth("/payments");
        if (response.ok) {
          type ServerReceipt = Receipt & { date: string; method: Payment["paymentMethod"]; note?: string; invoice: InvoiceRef };
          const { data } = await response.json() as { data: ServerReceipt[] };
          setInvoices(new Map(data.map(row => [row.invoiceId, row.invoice])));
          setPayments(data.map(row => ({ ...row, paymentDate: new Date(row.date), paymentMethod: row.method, notes: row.note })));
          setOnlineSource(true);
          return;
        }
        throw new Error(t("loadError"));
      }
      const [localPayments, localInvoices] = await Promise.all([paymentService.getAll(), invoiceService.getAll()]);
      setOnlineSource(false);
      setInvoices(new Map(localInvoices.map(row => [row.id!, row])));
      setPayments(localPayments);
    } catch (error) {
      console.error("Failed to load data:", error);
      toast.error(t("loadError"));
    } finally {
      setLoading(false);
    }
  }

  async function handleDelete(payment: Payment) {
    const invoice = invoices.get(payment.invoiceId);
    if (
      !confirm(
        t("deleteConfirm", { amount: money(payment.amount), invoice: invoice?.invoiceNumber || "invoice" })
      )
    )
      return;

    try {
      if (onlineSource) {
        const response = await authService.fetchWithAuth("/invoices/" + payment.invoiceId + "/payments/" + payment.id, { method: "DELETE" });
        if (!response.ok) throw new Error(t("deleteError"));
      } else {
        await paymentService.delete(payment.id!);
      }
      toast.success(t("deleteSuccess"));
      loadData();
    } catch (error) {
      console.error("Failed to delete payment:", error);
      toast.error(t("deleteError"));
    }
  }

  function getMethodBadge(method: Payment["paymentMethod"]) {
    const styles: Record<string, "default" | "secondary" | "outline"> = {
      cash: "default",
      transfer: "secondary",
      qris: "outline",
      other: "outline",
    };
    return (
      <Badge variant={styles[method] || "outline"}>
        {paymentService.getMethodLabel(method)}
      </Badge>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">{t("title")}</h1>
          <p className="text-muted-foreground">
            {t("subtitle")}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" asChild>
            <Link href="/dashboard/payments/reconciliation"><Landmark />{reconciliation("title")}</Link>
          </Button>
          <Button asChild>
            <Link href="/dashboard/payments/new"><Plus />{t("addPayment")}</Link>
          </Button>
        </div>
      </div>

      {currencies.length > 0 && <CurrencyPicker value={currency} options={currencies} onChange={setCurrency} />}
      {/* Stats */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">
              {t("totalPayments")}
            </CardTitle>
            <CreditCard className="h-4 w-4 text-muted-foreground" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{stats.total}</div>
            <p className="text-xs text-muted-foreground">
              {money(stats.totalAmount)}
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">
              {t("thisMonth")}
            </CardTitle>
            <Calendar className="h-4 w-4 text-green-600" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold text-green-600">
              {stats.thisMonth}
            </div>
            <p className="text-xs text-muted-foreground">
              {money(stats.thisMonthAmount)}
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">
              {t("average")}
            </CardTitle>
            <TrendingUp className="h-4 w-4 text-blue-600" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold text-blue-600">
              {money(
                stats.total > 0 ? Math.round(stats.totalAmount / stats.total) : 0
              )}
            </div>
            <p className="text-xs text-muted-foreground">{t("perTransaction")}</p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">
              {t("avgThisMonth")}
            </CardTitle>
            <TrendingUp className="h-4 w-4 text-purple-600" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold text-purple-600">
              {money(
                stats.thisMonth > 0
                  ? Math.round(stats.thisMonthAmount / stats.thisMonth)
                  : 0
              )}
            </div>
            <p className="text-xs text-muted-foreground">{t("perTransaction")}</p>
          </CardContent>
        </Card>
      </div>

      {/* Search */}
      <div className="relative max-w-sm">
        <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          placeholder={t("searchPlaceholder")}
          className="pl-10"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
        />
      </div>

      {/* Table */}
      <Card>
        <CardContent className="p-0">
          {loading ? (
            <div className="flex items-center justify-center py-12">
              <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
            </div>
          ) : payments.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-12 text-center">
              <CreditCard className="h-12 w-12 text-muted-foreground/50" />
              <h3 className="mt-4 text-lg font-semibold">
                {t("noPayments")}
              </h3>
              <p className="text-muted-foreground">
                {t("addFirst")}
              </p>
              <Link href="/dashboard/payments/new">
                <Button className="mt-4">
                  <Plus className="mr-2 h-4 w-4" /> {t("addPayment")}
                </Button>
              </Link>
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t("invoiceNumber")}</TableHead>
                  <TableHead>{t("paymentDate")}</TableHead>
                  <TableHead>{t("method")}</TableHead>
                  <TableHead className="text-right">{tc("amount")}</TableHead>
                  <TableHead>{tc("notes")}</TableHead>
                  <TableHead>{tReceipt("column")}</TableHead>
                  <TableHead className="w-[80px]">{tc("actions")}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {payments.map((payment) => {
                  const invoice = invoices.get(payment.invoiceId);
                  return (
                    <TableRow key={payment.id}>
                      <TableCell className="font-medium">
                        <Link
                          href={`/dashboard/invoices/${payment.invoiceId}`}
                          className="hover:underline text-primary"
                        >
                          {invoice?.invoiceNumber || "—"}
                        </Link>
                      </TableCell>
                      <TableCell>
                        {paymentService.formatDate(payment.paymentDate)}
                      </TableCell>
                      <TableCell>{getMethodBadge(payment.paymentMethod)}</TableCell>
                      <TableCell className="text-right font-medium">
                        {money(payment.amount)}
                      </TableCell>
                      <TableCell className="max-w-[200px] truncate text-muted-foreground">
                        {payment.notes || "—"}
                      </TableCell>
                      <TableCell>{payment.receiptPublicId
                        ? <CustomerDocumentLinks publicId={payment.receiptPublicId} kind="receipt" /> : "—"}</TableCell>
                      <TableCell>
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button variant="ghost" size="icon">
                              <MoreHorizontal className="h-4 w-4" />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            <DropdownMenuItem asChild>
                              <Link href={`/dashboard/invoices/${payment.invoiceId}`}>
                                <Eye className="mr-2 h-4 w-4" /> {t("viewInvoice")}
                              </Link>
                            </DropdownMenuItem>
                            {!payment.gatewayLinkId && <DropdownMenuItem
                              className="text-destructive"
                              onClick={() => handleDelete(payment)}
                            >
                              <Trash2 className="mr-2 h-4 w-4" /> {tc("delete")}
                            </DropdownMenuItem>}
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
