"use client";

import { Activity, ArrowLeft, Bell, CandlestickChart, ChevronsUpDown, Gauge, LayoutDashboard, LogIn, Plug, Settings, Zap } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { askSignIn } from "@/components/dashboard";
import { Blob } from "@/components/landing/art";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Sidebar, SidebarContent, SidebarFooter, SidebarGroup, SidebarHeader, SidebarMenu, SidebarMenuButton, SidebarMenuItem, useSidebar } from "@/components/ui/sidebar";
import { api } from "@/lib/api";
import { useName } from "@/lib/name";
import { href, SECTIONS, type Section } from "@/lib/sections";
import { short } from "@/lib/site";
import { readMe, signOut, useAddress } from "@/lib/wallet";

const ICONS = { overview: LayoutDashboard, markets: CandlestickChart, connections: Plug, orders: Activity, quick: Zap, limits: Gauge, watches: Bell, settings: Settings };

function Item({ id, active }: { id: Section; active: Section }) {
  const { setOpenMobile } = useSidebar();
  const Icon = ICONS[id];
  return (
    <SidebarMenuItem>
      <SidebarMenuButton isActive={active === id} render={<Link href={href(id)} data-tour={`nav-${id}`} aria-current={active === id ? "page" : undefined} />} onClick={() => setOpenMobile(false)}>
        <Icon aria-hidden />
        <span>{SECTIONS.find((s) => s.id === id)!.name}</span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

function Account() {
  const address = useAddress();
  const name = useName(address);
  const [held, setHeld] = useState<{ wallet: string; lamports: number } | null>(null);
  const [problem, setProblem] = useState("");
  useEffect(() => {
    if (!address || api.sample) return;
    readMe().then((me) => me.balanceLamports != null && setHeld({ wallet: me.wallet, lamports: me.balanceLamports }), () => {});
  }, [address]);
  const out = (everywhere: boolean) => signOut(everywhere).then(() => setProblem(""), (e: Error) => setProblem(e.message));

  if (!address)
    return (
      <SidebarMenuButton size="lg" onClick={askSignIn}>
        <LogIn aria-hidden />
        <span>Sign in</span>
      </SidebarMenuButton>
    );
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger render={<SidebarMenuButton size="lg" />}>
          <Blob tone="purple" className="size-8 shadow-none" />
          <span className="grid flex-1 text-left leading-tight tabular-nums">
            <span className="truncate font-medium">{name || short(address)}</span>
            {(name || held?.wallet === address) && (
              <span className="truncate text-xs text-muted-foreground">
                {[name && short(address), held?.wallet === address && `${(held.lamports / 1e9).toLocaleString("en-US", { maximumFractionDigits: 3 })} SOL devnet`].filter(Boolean).join(" · ")}
              </span>
            )}
          </span>
          <ChevronsUpDown aria-hidden className="ml-auto" />
        </DropdownMenuTrigger>
        <DropdownMenuContent side="top" className="min-w-52">
          <DropdownMenuItem onClick={() => navigator.clipboard.writeText(address)}>Copy address</DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={() => out(false)}>Sign out</DropdownMenuItem>
          <DropdownMenuItem onClick={() => out(true)}>Sign out everywhere</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {problem && <p role="alert" className="px-2 text-xs text-destructive">{problem}</p>}
    </>
  );
}

export function AppSidebar({ active }: { active: Section }) {
  return (
    <Sidebar variant="floating">
      <SidebarHeader>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton size="lg" render={<Link href="/" />}>
              <span className="text-[1.75rem] leading-none font-semibold tracking-tight">caltab</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>
      <SidebarContent>
        <SidebarGroup>
          <SidebarMenu className="gap-1">
            {SECTIONS.filter((s) => s.id !== "settings").map((s) => <Item key={s.id} id={s.id} active={active} />)}
          </SidebarMenu>
        </SidebarGroup>
      </SidebarContent>
      <SidebarFooter>
        <SidebarMenu className="gap-1">
          <SidebarMenuItem>
            <SidebarMenuButton render={<Link href="/" />}>
              <ArrowLeft aria-hidden />
              <span>Back to home</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
          <Item id="settings" active={active} />
          <SidebarMenuItem>
            <Account />
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
    </Sidebar>
  );
}
