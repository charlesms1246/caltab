export const SECTIONS = [
  { id: "overview", name: "Holdings" },
  { id: "orders", name: "Orders" },
  { id: "connections", name: "Connections" },
  { id: "settings", name: "Settings" },
] as const;
export type Section = (typeof SECTIONS)[number]["id"];

export const href = (id: Section) => (id === "overview" ? "/app" : `/app/${id}`);
