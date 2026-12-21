"use client";

import Link from "next/link";
import { redirect, usePathname } from "next/navigation";
import { useState } from "react";
import { DashboardNavigation, canOpen } from "@/components/dashboard-navigation";
import Image from "next/image";
import { dashboardHome, isRegisterRole } from "@/lib/auth";
import { useTranslations } from "next-intl";
import { useTheme } from "next-themes";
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
import { Settings, LogOut, ChevronUp, X, Sun, Moon } from "lucide-react";
import { useAuth } from "@/components/auth-provider";

function BusinessSwitcher() {
  const { business, role, memberships, switchBusiness } = useAuth();
  const t = useTranslations("team");
  const [switching, setSwitching] = useState(false);
  const [error, setError] = useState(false);
  if (!business || !role) return null;
  return <div className="min-w-0 flex-1">
    {memberships.length > 1 ? <select aria-label={t("activeBusiness")} value={business.id} disabled={switching}
      className="min-h-11 max-w-full truncate rounded-md border bg-card px-2 py-1 text-sm font-medium" onChange={async event => {
        setSwitching(true); setError(false);
        try { await switchBusiness(event.target.value); }
        catch { setError(true); setSwitching(false); }
      }}>
      {memberships.map(item => <option key={item.id} value={item.id}>{item.name} · {t(item.role)}</option>)}
    </select> : <p className="truncate text-sm font-semibold">
      {business.name}<span className="font-normal text-muted-foreground"> · {t(role)}</span>
    </p>}
    {error && <p role="alert" className="text-xs text-destructive">{t("switchError")}</p>}
  </div>;
}

function AppSidebar() {
  const { resolvedTheme, setTheme } = useTheme();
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
      <SidebarHeader className="mb-3 min-h-15 shrink-0 flex-row items-center justify-between border-b border-sidebar-border px-4 py-2">
        <Link href={dashboardHome(role)} onNavigate={() => setOpenMobile(false)} className="flex min-h-11 items-center gap-2.5 rounded-md focus-visible:outline-2">
          <Image
            src="/icons/icon-192x192.png"
            alt=""
            width={32}
            height={32}
            className="rounded-lg"
          />
          <span className="text-[1.375rem] font-extrabold tracking-[-0.04em]">BillKu</span>
        </Link>
        <button type="button" aria-label={t("closeMenu")} onClick={() => setOpenMobile(false)}
          className="grid size-11 place-items-center rounded-md hover:bg-sidebar-accent focus-visible:ring-2 md:hidden">
          <X aria-hidden className="size-5" />
        </button>
      </SidebarHeader>

      <DashboardNavigation key={pathname} role={role} pathname={pathname} />

      <SidebarFooter className="shrink-0 border-t border-sidebar-border px-3 py-2.5">
        <SidebarMenu>
          <SidebarMenuItem>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <SidebarMenuButton className="h-12 w-full gap-3 font-semibold">
                  <Avatar className="size-8">
                    <AvatarFallback className="bg-secondary text-secondary-foreground text-xs">
                      {initials}
                    </AvatarFallback>
                  </Avatar>
                  <span className="flex-1 text-left truncate">{businessName}</span>
                  <ChevronUp aria-hidden className="size-4 text-muted-foreground" />
                </SidebarMenuButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                side="top"
                align="start"
                className="w-(--radix-dropdown-menu-trigger-width) [&_[role=menuitem]]:min-h-11"
              >
                {role === "owner" && <DropdownMenuItem asChild>
                  <Link href="/dashboard/settings" onNavigate={() => setOpenMobile(false)}>
                    <Settings className="mr-2 h-4 w-4" />
                    {t("settings")}
                  </Link>
                </DropdownMenuItem>}
                <DropdownMenuItem onSelect={() => setTheme(resolvedTheme === "dark" ? "light" : "dark")}>
                  {resolvedTheme === "dark" ? <Sun aria-hidden /> : <Moon aria-hidden />}
                  {t(resolvedTheme === "dark" ? "lightTheme" : "darkTheme")}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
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
  if (role && role !== "owner" && pathname === "/dashboard") redirect(dashboardHome(role));
  return (
    <>
      <SidebarProvider>
        <AppSidebar />
        <SidebarInset className="bk-desk min-w-0 bg-(--desk)">
          <header className="flex min-h-15 items-center gap-2 border-b bg-card px-2 py-2 sm:gap-4 sm:px-5 print:hidden [&>button]:min-h-11">
            <SidebarTrigger aria-label={nav("toggleMenu")} className="size-11 text-primary [&_svg]:size-5" />
            <Separator orientation="vertical" className="data-[orientation=vertical]:h-6" />
            <BusinessSwitcher />
            <LanguageSwitcher />
          </header>
          <div className="bk-workspace min-w-0 flex-1 p-3 sm:p-6 print:p-0">{canOpen(role, pathname) ? children :
            <div className="bk-paper space-y-3 p-5"><p role="alert">{t("restricted")}</p>
              <Link className="text-primary underline" href={dashboardHome(role)}>{isRegisterRole(role) ? nav("pos") : t("returnArchive")}</Link></div>}</div>
        </SidebarInset>
      </SidebarProvider>
      {pathname !== "/dashboard/pos" && <PWAInstallPrompt />}
    </>
  );
}
