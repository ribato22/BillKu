"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Card, CardContent } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  Plus,
  Search,
  Pencil,
  Archive,
  ArchiveRestore,
  Users,
  Loader2,
  Link2,
} from "lucide-react";
import { toast } from "sonner";
import { authService } from "@/lib/auth";
import { getServerCustomers, refreshCustomerCatalog } from "@/lib/db/remote-cache";
import { useAuth } from "@/components/auth-provider";
import { useSync } from "@/components/sync-provider";
import { CustomerStatementLink } from "@/components/customer-statement-link";
import { CatalogCsvImport } from "@/components/catalog-csv-import";
import { CustomerLinks } from "./customer-links";
import { CustomerArchiveDialog } from "./archive-dialog";

const pageSize = 20;
interface CustomerData {
  id: string;
  name: string;
  email?: string;
  phone?: string;
  address?: string;
  notes?: string;
}

export default function CustomersPage() {
  const t = useTranslations("customers");
  const tc = useTranslations("common");
  const { isAuthenticated, isLoading: authLoading, role } = useAuth();
  const { isOnline } = useSync();
  const [tab, setTab] = useState("active");
  const archived = role === "owner" && tab === "archived";
  const [page, setPage] = useState(1);
  const [revision, setRevision] = useState(0);
  const [list, setList] = useState<{ key: string; rows: CustomerData[]; total: number; failed?: boolean }>();
  const [review, setReview] = useState<CustomerData | null>(null);
  const canEdit = role === "owner" || role === "admin";
  const [searchQuery, setSearchQuery] = useState("");
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [editingCustomer, setEditingCustomer] = useState<CustomerData | null>(null);
  const [linkCustomer, setLinkCustomer] = useState<CustomerData | null>(null);
  const [formData, setFormData] = useState({
    name: "",
    email: "",
    phone: "",
    address: "",
  });

  const reload = () => setRevision(n => n + 1);
  const search = archived ? searchQuery.trim() : "";
  const endpoint = archived ? "/customers?" + new URLSearchParams({
    archived: "true", page: String(page), pageSize: String(pageSize), search,
  }) : "";
  const key = endpoint + ":" + revision;

  useEffect(() => {
    if (authLoading || !isAuthenticated || !isOnline) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      if (!endpoint) {
        const rows = await getServerCustomers();
        if (!signal.aborted) setList({ key, rows, total: rows.length });
        return;
      }
      const response = await authService.fetchWithAuth(endpoint, { signal, cache: "no-store" });
      if (!response.ok) throw new Error();
      const { data, meta } = await response.json();
      if (!Array.isArray(data) || !Number.isSafeInteger(meta?.total) || meta.total < 0) throw new Error();
      if (signal.aborted) return;
      if (page > 1 && !data.length) setPage(Math.max(1, Math.ceil(meta.total / pageSize)));
      else setList({ key, rows: data, total: meta.total });
    }
    const timer = window.setTimeout(() => {
      load().catch(() => { if (!signal.aborted) setList({ key, rows: [], total: 0, failed: true }); });
    }, search ? 250 : 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [authLoading, isAuthenticated, isOnline, endpoint, key, page, search]);

  const result = list?.key === key ? list : undefined;
  const customers = result?.rows ?? [];
  const filteredCustomers = archived ? customers : customers.filter(
    (c) =>
      !searchQuery ||
      c.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
      c.email?.toLowerCase().includes(searchQuery.toLowerCase()) ||
      c.phone?.includes(searchQuery)
  );

  function openCreateDialog() {
    setEditingCustomer(null);
    setFormData({ name: "", email: "", phone: "", address: "" });
    setIsDialogOpen(true);
  }

  function openEditDialog(customer: CustomerData) {
    setEditingCustomer(customer);
    setFormData({
      name: customer.name,
      email: customer.email || "",
      phone: customer.phone || "",
      address: customer.address || "",
    });
    setIsDialogOpen(true);
  }

  async function handleSubmit() {
    if (!formData.name.trim()) {
      toast.error(t("nameRequired"));
      return;
    }

    try {
      const body = JSON.stringify({ ...formData, email: formData.email.trim() || null });
      if (editingCustomer) {
        const res = await authService.fetchWithAuth(`/customers/${editingCustomer.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body,
        });
        if (!res.ok) throw new Error("Failed");
        toast.success(t("updateSuccess"));
      } else {
        const res = await authService.fetchWithAuth("/customers", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body,
        });
        if (!res.ok) throw new Error("Failed");
        toast.success(t("addSuccess"));
      }
      setIsDialogOpen(false);
      reload();
    } catch (error) {
      console.error("Failed to save customer:", error);
      toast.error(t("saveError"));
    }
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">{t("title")}</h1>
          <p className="text-muted-foreground">
            {t("subtitle")}
          </p>
        </div>
        {canEdit && !archived && <div className="flex flex-wrap gap-2">
          <CatalogCsvImport kind="customers" owner={role === "owner"} onImported={async () => {
            await refreshCustomerCatalog();
            reload();
            setSearchQuery("");
          }} />
          <Dialog open={isDialogOpen} onOpenChange={setIsDialogOpen}>
          <DialogTrigger asChild>
            <Button onClick={openCreateDialog}>
              <Plus className="mr-2 h-4 w-4" /> {t("addCustomer")}
            </Button>
          </DialogTrigger>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>
                {editingCustomer ? t("editCustomer") : t("addNew")}
              </DialogTitle>
              <DialogDescription>
                {editingCustomer
                  ? t("editInfo")
                  : t("fillNew")}
              </DialogDescription>
            </DialogHeader>
            <div className="grid gap-4 py-4">
              <div className="space-y-2">
                <Label htmlFor="name">{t("nameLabel")}</Label>
                <Input
                  id="name"
                  placeholder={t("namePlaceholder")}
                  value={formData.name}
                  onChange={(e) =>
                    setFormData({ ...formData, name: e.target.value })
                  }
                />
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label htmlFor="email">{tc("email")}</Label>
                  <Input
                    id="email"
                    type="email"
                    placeholder="email@example.com"
                    value={formData.email}
                    onChange={(e) =>
                      setFormData({ ...formData, email: e.target.value })
                    }
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="phone">{tc("phone")}</Label>
                  <Input
                    id="phone"
                    placeholder={t("phonePlaceholder")}
                    value={formData.phone}
                    onChange={(e) =>
                      setFormData({ ...formData, phone: e.target.value })
                    }
                  />
                </div>
              </div>
              <div className="space-y-2">
                <Label htmlFor="address">{tc("address")}</Label>
                <Input
                  id="address"
                  placeholder={t("addressPlaceholder")}
                  value={formData.address}
                  onChange={(e) =>
                    setFormData({ ...formData, address: e.target.value })
                  }
                />
              </div>
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setIsDialogOpen(false)}>
                {tc("cancel")}
              </Button>
              <Button onClick={handleSubmit}>
                {editingCustomer ? tc("save") : tc("add")}
              </Button>
            </DialogFooter>
          </DialogContent>
          </Dialog>
        </div>}
      </div>

      <Tabs value={archived ? "archived" : "active"} onValueChange={value => {
        setTab(value); setPage(1); setSearchQuery("");
      }} className="gap-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          {role === "owner" && <TabsList aria-label={t("title")} className="min-h-11">
            <TabsTrigger value="active">{tc("active")}</TabsTrigger>
            <TabsTrigger value="archived"><Archive aria-hidden />{t("archived")}</TabsTrigger>
          </TabsList>}
          {result && !result.failed && <p className="text-sm text-muted-foreground">
            {t("totalCustomers")} · <strong className="tabular-nums text-foreground">{result.total}</strong>
          </p>}
        </div>
      <TabsContent value={archived ? "archived" : "active"} className="space-y-4">
      <div className="relative max-w-sm">
        <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          placeholder={t("searchPlaceholder")}
          aria-label={t("searchPlaceholder")}
          className="pl-10"
          value={searchQuery}
          onChange={e => { setSearchQuery(e.target.value); setPage(1); }}
        />
      </div>

      {!isOnline && role === "owner" && <p role="status" className="text-sm">{t("archiveOffline")}</p>}
      <Card>
        <CardContent className="p-0">
          {!isOnline && (archived || !result) ? <p className="p-5 text-sm">{t("offline")}</p> :
            result?.failed ? <div className="space-y-3 p-5">
              <p role="alert">{t("loadError")}</p>
              <Button variant="outline" onClick={reload}>{tc("tryAgain")}</Button>
            </div> : !result ? (
            <div className="flex items-center justify-center py-12">
              <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
            </div>
          ) : filteredCustomers.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-12 text-center">
              <Users className="h-12 w-12 text-muted-foreground/50" />
              <h3 className="mt-4 text-lg font-semibold">
                {archived ? t(search ? "noResults" : "noArchive") : t(customers.length === 0 ? "noCustomers" : "noResults")}
              </h3>
              {!archived && (canEdit || customers.length > 0) && <p className="text-muted-foreground">
                {customers.length === 0
                  ? t("addFirst")
                  : t("changeSearch")}
              </p>}
              {canEdit && !archived && customers.length === 0 && (
                <Button className="mt-4" onClick={openCreateDialog}>
                  <Plus className="mr-2 h-4 w-4" /> {t("addCustomer")}
                </Button>
              )}
            </div>
          ) : (
            <Table className="max-md:block">
              <TableHeader className="max-md:sr-only">
                <TableRow>
                  <TableHead>{tc("name")}</TableHead>
                  <TableHead>{t("contact")}</TableHead>
                  <TableHead>{tc("address")}</TableHead>
                  {canEdit && <TableHead className="w-[100px]">{tc("actions")}</TableHead>}
                </TableRow>
              </TableHeader>
              <TableBody className="max-md:block">
                {filteredCustomers.map((customer) => (
                  <TableRow key={customer.id} className="max-md:flex max-md:flex-col max-md:gap-1 max-md:p-3">
                    <TableCell className="font-medium max-md:whitespace-normal max-md:break-words max-md:p-0">
                      {customer.name}
                    </TableCell>
                    <TableCell className="max-md:whitespace-normal max-md:break-words max-md:p-0">
                      <div className="text-sm">
                        {customer.email && <div>{customer.email}</div>}
                        {customer.phone && (
                          <div className="text-muted-foreground">
                            {customer.phone}
                          </div>
                        )}
                      </div>
                    </TableCell>
                    <TableCell className="max-md:p-0 max-md:whitespace-normal max-md:break-words md:max-w-[200px] md:truncate">
                      {customer.address || "-"}
                    </TableCell>
                    {canEdit && <TableCell className="max-md:p-0 max-md:pt-2">
                      <div className="grid grid-cols-2 items-center gap-2 max-md:[&>button]:min-h-11 max-md:[&>button]:w-full md:flex">
                        {role === "owner" && <Button type="button" size="sm" variant="outline" disabled={!isOnline}
                          onClick={() => setLinkCustomer(customer)}><Link2 aria-hidden />{t("manageLinks")}</Button>}
                        {role === "owner" && !archived && <CustomerStatementLink customerId={customer.id} customerName={customer.name} />}
                        {!archived && <Button
                          variant="ghost"
                          size="icon"
                          aria-label={tc("edit")}
                          onClick={() => openEditDialog(customer)}
                        >
                          <Pencil className="h-4 w-4" />
                          <span className="md:hidden">{tc("edit")}</span>
                        </Button>}
                        {role === "owner" && <Button
                          variant={archived ? "default" : "ghost"}
                          size="sm"
                          disabled={!isOnline}
                          onClick={() => setReview(customer)}
                        >
                          {archived ? <ArchiveRestore aria-hidden /> : <Archive aria-hidden />}
                          {t(archived ? "restore" : "archive")}
                        </Button>}
                      </div>
                    </TableCell>}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
      {archived && isOnline && result && result.total > pageSize &&
        <nav aria-label={t("archived")} className="flex items-center justify-center gap-2">
          <Button variant="outline" size="sm" className="min-h-11" disabled={page === 1} onClick={() => setPage(page - 1)}>{tc("previous")}</Button>
          <span className="text-sm tabular-nums">{page} / {Math.ceil(result.total / pageSize)}</span>
          <Button variant="outline" size="sm" className="min-h-11" disabled={page * pageSize >= result.total}
            onClick={() => setPage(page + 1)}>{tc("next")}</Button>
        </nav>}
      </TabsContent>
      </Tabs>
      {role === "owner" && linkCustomer && <CustomerLinks archived={archived} customer={linkCustomer} onClose={() => setLinkCustomer(null)} />}
      {role === "owner" && review && <CustomerArchiveDialog customer={review} archived={archived}
        onClose={refresh => {
          setReview(null);
          if (refresh) {
            reload();
            void refreshCustomerCatalog().catch(() => toast.error(t("cacheError")));
          }
        }} />}
    </div>
  );
}
