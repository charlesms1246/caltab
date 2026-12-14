"use client";

import { Connections } from "@/components/connections";
import { Holdings } from "@/components/dash/holdings";
import { Orders } from "@/components/dash/views";
import { SettingsView } from "@/components/settings";
import type { Section } from "@/lib/sections";

const VIEWS: Record<Section, () => React.ReactNode> = {
  overview: Holdings,
  connections: Connections,
  orders: Orders,
  settings: SettingsView,
};

export function View({ section }: { section: Section }) {
  const Body = VIEWS[section];
  return <Body />;
}
