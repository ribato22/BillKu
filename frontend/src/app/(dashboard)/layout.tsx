"use client";

import Link from "next/link";
import { redirect, usePathname } from "next/navigation";
import { useState } from "react";
import { DashboardNavigation, canOpen } from "@/components/dashboard-navigation";
import Image from "next/image";
import { useTranslations } from "next-intl";
import { PWAInstallPrompt } from "@/components/pwa-install-prompt";
import { LanguageSwitcher } from "@/components/language-switcher";
import {
  Sidebar,
  SidebarFooter,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarInset,
  SidebarTrigger,
  useSidebar,
} from "@/components/ui/sidebar";
import { Separator } from "@/components/ui/separator";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Settings, LogOut, ChevronUp, X } from "lucide-react";
import { useAuth } from "@/components/auth-provider";

function BusinessSwitcher() {
  const { business, role, memberships, switchBusiness } = useAuth();
  const t = useTranslations("team");
  const [switching, setSwitching] = useState(false);
  const [error, setError] = useState(false);
  if (!business || !role) return null;
  return <div className="min-w-0 flex-1">
    {memberships.length > 1 ? <select aria-label={t("activeBusiness")} value={business.id} disabled={switching}
      className="max-w-full truncate rounded-md border bg-background px-2 py-1 text-sm" onChange={async event => {
        setSwitching(true); setError(false);
        try { await switchBusiness(event.target.value); }
        catch { setError(true); setSwitching(false); }
      }}>
      {memberships.map(item => <option key={item.id} value={item.id}>{item.name} · {t(item.role)}</option>)}
    </select> : <p className="truncate text-sm">{business.name} · {t(role)}</p>}
    {error && <p role="alert" className="text-xs text-destructive">{t("switchError")}</p>}
  </div>;
}

function AppSidebar() {
  const pathname = usePathname();
  const t = useTranslations("nav");
  const { business, role, logout } = useAuth();
  const { setOpenMobile } = useSidebar();
  const businessName = business?.name ?? "...";

  // Generate initials from business name
  const initials = businessName
    .split(" ")
    .map((w) => w[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();

  return (
    <Sidebar mobileTitle={t("main")}>
      <SidebarHeader className="flex-row items-center justify-between px-4 py-3">
        <Link href={role === "owner" ? "/dashboard" : "/dashboard/invoices"} onNavigate={() => setOpenMobile(false)} className="flex min-h-11 items-center gap-2">
          <Image
            src="/icons/icon-192x192.png"
            alt=""
            width={32}
            height={32}
            className="rounded-lg"
          />
          <span className="text-lg font-bold text-primary">BillKu</span>
        </Link>
        <button type="button" aria-label={t("closeMenu")} onClick={() => setOpenMobile(false)}
          className="grid size-11 place-items-center rounded-md hover:bg-sidebar-accent focus-visible:ring-2 md:hidden">
          <X aria-hidden className="size-5" />
        </button>
      </SidebarHeader>

      <DashboardNavigation key={pathname} role={role} pathname={pathname} />

      <SidebarFooter className="border-t">
        <SidebarMenu>
          <SidebarMenuItem>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <SidebarMenuButton className="h-11 w-full gap-3">
                  <Avatar className="h-6 w-6">
                    <AvatarFallback className="bg-primary text-primary-foreground text-xs">
                      {initials}
                    </AvatarFallback>
                  </Avatar>
                  <span className="flex-1 text-left truncate">{businessName}</span>
                  <ChevronUp className="h-4 w-4" />
                </SidebarMenuButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                side="top"
                align="start"
                className="w-[--radix-popper-anchor-width]"
              >
                {role === "owner" && <DropdownMenuItem asChild>
                  <Link href="/dashboard/settings" onNavigate={() => setOpenMobile(false)}>
                    <Settings className="mr-2 h-4 w-4" />
                    {t("settings")}
                  </Link>
                </DropdownMenuItem>}
                {role === "owner" && <DropdownMenuSeparator />}
                <DropdownMenuItem 
                  onClick={logout}
                  className="text-destructive cursor-pointer"
                >
                    <LogOut className="mr-2 h-4 w-4" />
                    {t("logout")}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
    </Sidebar>
  );
}

export default function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const { role } = useAuth();
  const pathname = usePathname();
  const t = useTranslations("team");
  const nav = useTranslations("nav");
  if (role && role !== "owner" && pathname === "/dashboard") redirect("/dashboard/invoices");
  return (
    <>
      <SidebarProvider>
        <AppSidebar />
        <SidebarInset className="min-w-0">
          <header className="flex h-14 items-center gap-2 border-b px-4">
            <SidebarTrigger aria-label={nav("toggleMenu")} className="size-11" />
            <Separator orientation="vertical" className="h-6" />
            <BusinessSwitcher />
            <LanguageSwitcher />
          </header>
          <div className="flex-1 p-4 sm:p-6">{canOpen(role, pathname) ? children :
            <div className="space-y-3"><p role="alert">{t("restricted")}</p>
              <Link className="text-primary underline" href="/dashboard/invoices">{t("returnArchive")}</Link></div>}</div>
        </SidebarInset>
      </SidebarProvider>
      <PWAInstallPrompt />
    </>
  );
}
