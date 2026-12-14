"use client";

import { useCallback, useEffect, useState } from "react";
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
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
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
  Trash2,
  Users,
  Loader2,
  Link2,
} from "lucide-react";
import { toast } from "sonner";
import { authService } from "@/lib/auth";
import { getServerCustomers, refreshCustomerCatalog } from "@/lib/db/remote-cache";
import { useAuth } from "@/components/auth-provider";
import { CustomerStatementLink } from "@/components/customer-statement-link";
import { CatalogCsvImport } from "@/components/catalog-csv-import";
import { CustomerLinks } from "./customer-links";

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
  const [customers, setCustomers] = useState<CustomerData[]>([]);
  const canEdit = role === "owner" || role === "admin";
  const [loading, setLoading] = useState(true);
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

  const loadCustomers = useCallback(() => {
    return getServerCustomers().then(setCustomers).catch(error => {
      console.error("Failed to load customers:", error);
      toast.error(t("loadError"));
    }).finally(() => setLoading(false));
  }, [t]);

  useEffect(() => {
    if (!authLoading && isAuthenticated) void loadCustomers();
  }, [authLoading, isAuthenticated, loadCustomers]);

  function handleSearch(query: string) {
    setSearchQuery(query);
  }

  const filteredCustomers = customers.filter(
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
      loadCustomers();
    } catch (error) {
      console.error("Failed to save customer:", error);
      toast.error(t("saveError"));
    }
  }

  async function handleDelete(customer: CustomerData) {
    if (!confirm(t("deleteConfirm", { name: customer.name }))) return;

    try {
      const res = await authService.fetchWithAuth(`/customers/${customer.id}`, {
        method: "DELETE",
      });
      if (!res.ok) throw new Error("Failed");
      toast.success(t("deleteSuccess"));
      loadCustomers();
    } catch (error) {
      console.error("Failed to delete customer:", error);
      toast.error(t("deleteError"));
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
        {canEdit && <div className="flex flex-wrap gap-2">
          <CatalogCsvImport kind="customers" owner={role === "owner"} onImported={async () => {
            const rows = await refreshCustomerCatalog();
            setCustomers(rows);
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

      {/* Stats */}
      <div className="grid gap-4 sm:grid-cols-3">
        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-medium text-muted-foreground">
              {t("totalCustomers")}
            </CardTitle>
            <Users className="h-4 w-4 text-muted-foreground" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{customers.length}</div>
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
          onChange={(e) => handleSearch(e.target.value)}
        />
      </div>

      {/* Table */}
      <Card>
        <CardContent className="p-0">
          {loading ? (
            <div className="flex items-center justify-center py-12">
              <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
            </div>
          ) : filteredCustomers.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-12 text-center">
              <Users className="h-12 w-12 text-muted-foreground/50" />
              <h3 className="mt-4 text-lg font-semibold">
                {customers.length === 0 ? t("noCustomers") : t("noResults")}
              </h3>
              {(canEdit || customers.length > 0) && <p className="text-muted-foreground">
                {customers.length === 0
                  ? t("addFirst")
                  : t("changeSearch")}
              </p>}
              {canEdit && customers.length === 0 && (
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
                        {role === "owner" && <Button type="button" size="sm" variant="outline"
                          onClick={() => setLinkCustomer(customer)}><Link2 aria-hidden />{t("manageLinks")}</Button>}
                        {role === "owner" && <CustomerStatementLink customerId={customer.id} customerName={customer.name} />}
                        <Button
                          variant="ghost"
                          size="icon"
                          aria-label={tc("edit")}
                          onClick={() => openEditDialog(customer)}
                        >
                          <Pencil className="h-4 w-4" />
                          <span className="md:hidden">{tc("edit")}</span>
                        </Button>
                        {role === "owner" && <Button
                          aria-label={tc("delete")}
                          variant="ghost"
                          size="icon"
                          className="text-destructive"
                          onClick={() => handleDelete(customer)}
                        >
                          <Trash2 className="h-4 w-4" />
                          <span className="md:hidden">{tc("delete")}</span>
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
      {role === "owner" && linkCustomer && <CustomerLinks customer={linkCustomer} onClose={() => setLinkCustomer(null)} />}
    </div>
  );
}
