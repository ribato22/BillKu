"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import {
  BanknoteArrowDown, BanknoteArrowUp, Boxes, Building2, CalendarClock, ChartNoAxesColumn, ChevronRight,
  ClipboardList, Clock, Coins, CreditCard, FileCheck, FileCode2, FileSpreadsheet,
  FileText, Landmark, LayoutDashboard, Mail, MessageCircle, Package, Receipt, Scale,
  ScanBarcode, ScrollText, Search, Settings, Settings2, ShoppingCart, Smartphone, Store, TrendingUp, Truck,
  Users, UsersRound, Wallet, X, type LucideIcon,
} from "lucide-react";
import { SidebarContent, SidebarInput, SidebarMenu, SidebarMenuButton, SidebarMenuItem, useSidebar } from "@/components/ui/sidebar";
import { isRegisterRole, type BusinessRole } from "@/lib/auth";
import { cn } from "@/lib/utils";

type Destination = { label: string; href: string; icon: LucideIcon };
type Section = { label: string; icon: LucideIcon; links: Destination[] };

const shortcuts: Destination[] = [
  { label: "nav.dashboard", href: "/dashboard", icon: LayoutDashboard },
  { label: "nav.invoices", href: "/dashboard/invoices", icon: FileText },
  { label: "nav.customers", href: "/dashboard/customers", icon: Users },
  { label: "nav.payments", href: "/dashboard/payments", icon: Wallet },
];

const sections: Section[] = [
  { label: "nav.sales", icon: Store, links: [
    { label: "nav.pos", href: "/dashboard/pos", icon: ScanBarcode },
    { label: "nav.quotations", href: "/dashboard/quotations", icon: FileCheck },
    { label: "nav.recurring", href: "/dashboard/recurring", icon: CalendarClock },
    { label: "nav.reminders", href: "/dashboard/reminders", icon: MessageCircle },
    { label: "nav.deliveryNotes", href: "/dashboard/delivery-notes", icon: Truck },
  ] },
  { label: "nav.operations", icon: ClipboardList, links: [
    { label: "nav.products", href: "/dashboard/products", icon: Package },
    { label: "nav.stock", href: "/dashboard/stock", icon: Boxes },
    { label: "nav.purchaseOrders", href: "/dashboard/purchase-orders", icon: ShoppingCart },
    { label: "nav.expenses", href: "/dashboard/expenses", icon: Receipt },
    { label: "bankReconciliation.title", href: "/dashboard/payments/reconciliation", icon: Landmark },
  ] },
  { label: "nav.reports", icon: ChartNoAxesColumn, links: [
    { label: "nav.receivables", href: "/dashboard/receivables", icon: BanknoteArrowDown },
    { label: "nav.payables", href: "/dashboard/payables", icon: BanknoteArrowUp },
    { label: "nav.profitLoss", href: "/dashboard/reports/profit-loss", icon: TrendingUp },
    { label: "nav.balanceSheet", href: "/dashboard/reports/balance-sheet", icon: Scale },
  ] },
  { label: "nav.settings", icon: Settings, links: [
    { label: "settings.profile.title", href: "/dashboard/settings/profile", icon: Building2 },
    { label: "nav.team", href: "/dashboard/team", icon: UsersRound },
    { label: "nav.templates", href: "/dashboard/settings/templates", icon: FileCode2 },
    { label: "nav.customFields", href: "/dashboard/settings/custom-fields", icon: Settings2 },
    { label: "settings.email.title", href: "/dashboard/settings/email", icon: Mail },
    { label: "settings.whatsapp.title", href: "/dashboard/settings/whatsapp", icon: Smartphone },
    { label: "nav.reminderSchedule", href: "/dashboard/settings/reminders", icon: Clock },
    { label: "nav.paymentGateway", href: "/dashboard/settings/payment-gateway", icon: CreditCard },
    { label: "settings.tax.title", href: "/dashboard/settings/tax", icon: FileSpreadsheet },
    { label: "settings.currency.title", href: "/dashboard/settings/currency", icon: Coins },
    { label: "nav.auditLogs", href: "/dashboard/audit-logs", icon: ScrollText },
  ] },
];

const allLinks = [...shortcuts, ...sections.flatMap(section => section.links)];

export function canOpen(role: BusinessRole | null, path: string): boolean {
  if (role === "owner") return true;
  if (!role) return false;
  if (isRegisterRole(role)) return path === "/dashboard/pos";
  if (path === "/dashboard/team") return role === "admin";
  return ["/dashboard/customers", "/dashboard/products", "/dashboard/invoices"].includes(path)
    || /^\/dashboard\/invoices\/(?!new(?:\/|$))[^/]+$/.test(path);
}

export function DashboardNavigation({ role, pathname }: { role: BusinessRole | null; pathname: string }) {
  const t = useTranslations();
  const { setOpenMobile } = useSidebar();
  const menuId = useId();
  const searchInput = useRef<HTMLInputElement>(null);
  const scrollArea = useRef<HTMLDivElement>(null);
  const selectedLink = useRef<HTMLAnchorElement>(null);
  const [query, setQuery] = useState("");
  const visibleLinks = allLinks.filter(link => canOpen(role, link.href));
  const current = visibleLinks.find(link => link.href === pathname) ?? visibleLinks.find(link =>
    link.href !== "/dashboard" && pathname.startsWith(link.href + "/")
  );
  const currentSection = sections.find(section => section.links.some(link => link === current));
  const [expanded, setExpanded] = useState(currentSection?.label);
  const grouped = role === "owner";
  const term = query.trim().toLocaleLowerCase();
  useEffect(() => {
    const area = scrollArea.current;
    const link = selectedLink.current;
    if (!area || !link || term || !currentSection || expanded !== currentSection.label) return;
    const item = link.getBoundingClientRect();
    const bounds = area.getBoundingClientRect();
    if (item.bottom > bounds.bottom) area.scrollTop += item.bottom - bounds.bottom;
    else if (item.top < bounds.top) area.scrollTop -= bounds.top - item.top;
  }, [current, currentSection, expanded, term]);
  const matches = visibleLinks.filter(link => {
    const routeName = link.href.split("/").pop()?.replaceAll("-", " ");
    const section = sections.find(group => group.links.includes(link));
    const keywords = [t(link.label), routeName, section && t(section.label)];
    if (link.label === "nav.invoices") keywords.push(t("nav.invoiceSearchTerms"));
    return keywords.join(" ").toLocaleLowerCase().includes(term);
  });

  function clearSearch() {
    setQuery("");
    searchInput.current?.focus();
  }

  function renderLink(link: Destination, nested = false) {
    const active = link === current;
    return (
      <SidebarMenuItem key={link.href}>
        <SidebarMenuButton asChild isActive={active}
          className={cn(
            "h-auto min-h-11 gap-3 px-3 font-medium motion-safe:transition-colors [&>span:last-child]:whitespace-normal [&>span]:wrap-anywhere",
            "data-[active=true]:bg-sidebar-primary data-[active=true]:font-semibold data-[active=true]:text-sidebar-primary-foreground",
            nested && "py-1.5 md:min-h-10"
          )}>
          <Link href={link.href} ref={active ? selectedLink : undefined}
            onNavigate={() => { setQuery(""); setOpenMobile(false); }}
            aria-current={active ? (pathname === link.href ? "page" : "location") : undefined}>
            <link.icon aria-hidden strokeWidth={active ? 2 : 1.7} />
            <span>{t(link.label)}</span>
          </Link>
        </SidebarMenuButton>
      </SidebarMenuItem>
    );
  }

  return (
    <>
      {grouped && <div className="relative mx-3 mb-3 shrink-0">
        <Search aria-hidden className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
        <SidebarInput type="search" ref={searchInput} value={query}
          aria-label={t("nav.search")} placeholder={t("nav.search")}
          onChange={event => setQuery(event.target.value)}
          onKeyDown={event => {
            if (event.key === "Escape" && query) { event.preventDefault(); event.stopPropagation(); clearSearch(); }
          }}
          className="h-11 rounded-md border-sidebar-border bg-card pl-9 pr-11 [&::-webkit-search-cancel-button]:hidden" />
        {query && <button type="button" aria-label={t("nav.clearSearch")} onClick={clearSearch}
          className="absolute inset-y-0 right-0 grid w-11 place-items-center rounded-md text-muted-foreground hover:text-foreground focus-visible:ring-2">
          <X aria-hidden className="size-4" />
        </button>}
      </div>}
      <SidebarContent ref={scrollArea} className="overscroll-contain scroll-py-2 px-3 pt-1 pb-4 [scrollbar-width:thin]">
        <nav aria-label={t("nav.main")} className="space-y-4">
          {grouped && term ? <>
            <p role="status" className={matches.length ? "sr-only" : "px-2 py-3 text-sm text-muted-foreground"}>
              {matches.length ? t("nav.resultCount", { count: matches.length }) : t("nav.noResults")}
            </p>
            <SidebarMenu>{matches.map(link => renderLink(link))}</SidebarMenu>
          </> : <>
            <SidebarMenu>{(grouped ? shortcuts : visibleLinks).map(link => renderLink(link))}</SidebarMenu>
            {grouped && <SidebarMenu className="border-t border-dashed border-sidebar-border pt-3">
              {sections.map(section => {
                const open = expanded === section.label;
                const panelId = menuId + section.label;
                return (
                  <SidebarMenuItem key={section.label}>
                    <SidebarMenuButton type="button" aria-expanded={open} aria-controls={panelId}
                      onClick={() => setExpanded(open ? undefined : section.label)}
                      className={cn("h-11 gap-3 px-3 font-medium motion-safe:transition-colors aria-expanded:bg-sidebar-accent aria-expanded:text-sidebar-accent-foreground", section === currentSection && "font-semibold text-sidebar-accent-foreground")}>
                      <section.icon aria-hidden strokeWidth={1.7} />
                      <span className="flex-1">{t(section.label)}</span>
                      <ChevronRight aria-hidden className={cn("size-3.5! text-muted-foreground motion-safe:transition-transform motion-safe:duration-150", open && "rotate-90")} />
                    </SidebarMenuButton>
                    <div id={panelId} hidden={!open}>
                      {open && <SidebarMenu className="bx-enter my-1 ml-5 w-auto gap-0.5 border-l border-sidebar-border pl-1.5">
                        {section.links.map(link => renderLink(link, true))}
                      </SidebarMenu>}
                    </div>
                  </SidebarMenuItem>
                );
              })}
            </SidebarMenu>}
          </>}
        </nav>
      </SidebarContent>
    </>
  );
}
