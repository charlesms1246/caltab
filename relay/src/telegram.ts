// Messages to a tenant's own Telegram chat: an order ready to sign, a fill or a miss, a watch that fired.
// Without a bot token none of this runs. The token is part of every request's address, so a request's
// error is never logged as it comes. Link previews are off: a preview would have Telegram open the link.
import { randomBytes } from "node:crypto";
import { plain } from "./plain.ts";
import type { DatabaseSync } from "node:sqlite";
import { RowError } from "./rows.ts";

const CODE_MS = 10 * 60_000;
type Link = { chat: number; event: number; fired: number; told: string[] };
export type Order = { id: string; status: string; mode: string; market: string; side: string; units: number; limitPrice: number; notBefore: number; notAfter: number; link: string };

export function telegram(db: DatabaseSync, token: string, name: string, request: typeof fetch = fetch) {
  const codes = new Map<string, { tenant: string; until: number }>();
  const read = (tenant: string) => {
    const hit = db.prepare("SELECT body FROM telegram WHERE tenant = ?").get(tenant) as { body: string } | undefined;
    return hit ? (JSON.parse(hit.body) as Link) : null;
  };
  const write = (tenant: string, link: Link) => db.prepare("INSERT OR REPLACE INTO telegram (tenant, body) VALUES (?, ?)").run(tenant, JSON.stringify(link));
  const unlink = (tenant: string) => db.prepare("DELETE FROM telegram WHERE tenant = ?").run(tenant);
  const linked = () => (db.prepare("SELECT tenant, body FROM telegram").all() as { tenant: string; body: string }[]).map((x) => ({ tenant: x.tenant, ...(JSON.parse(x.body) as Link) }));

  async function call(method: string, body: object, wait = 10_000): Promise<{ ok: boolean; status: number; result?: any }> {
    try {
      const res = await request(`https://api.telegram.org/bot${token}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(wait) });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: unknown };
      if (!data.ok) console.error(`telegram ${method}: ${res.status}`);
      return { ok: data.ok === true, status: res.status, result: data.result };
    } catch (e) {
      console.error(`telegram ${method}: ${(e as Error).name}`);
      return { ok: false, status: 0 };
    }
  }
  const say = (chat: number, text: string) => call("sendMessage", { chat_id: chat, text, link_preview_options: { is_disabled: true } });

  let offset = 0;
  return {
    state: (tenant: string) => ({ available: Boolean(token), linked: read(tenant) !== null, bot: token ? name : null }),
    code(tenant: string) {
      if (!token) throw new RowError(409, "Telegram is not set up on this relay");
      for (const [k, v] of codes) if (v.until < Date.now() || v.tenant === tenant) codes.delete(k);
      const code = randomBytes(9).toString("base64url");
      codes.set(code, { tenant, until: Date.now() + CODE_MS });
      return { code, url: `https://t.me/${name}?start=${code}` };
    },
    unlink: (tenant: string) => (unlink(tenant), { linked: false }),

    // What people said to the bot: /start <code> links this chat, /stop unlinks it.
    async receive(waitSeconds = 50) {
      const got = await call("getUpdates", { offset, timeout: waitSeconds, allowed_updates: ["message"] }, (waitSeconds + 10) * 1000);
      for (const update of got.result ?? []) {
        offset = update.update_id + 1;
        const { text, chat } = update.message ?? {};
        // only a person's own chat: in a group everyone would read the order links
        if (typeof text !== "string" || chat?.type !== "private") continue;
        const code = text.match(/^\/start ([A-Za-z0-9_-]{12})$/)?.[1];
        const claim = code ? codes.get(code) : undefined;
        if (claim && claim.until > Date.now()) {
          codes.delete(code!);
          // from now on: nothing that already happened is sent
          const last = (db.prepare("SELECT max(rowid) AS n FROM events").get() as { n: number | null }).n ?? 0;
          write(claim.tenant, { chat: chat.id, event: last, fired: Date.now(), told: [] });
          await say(chat.id, "Linked to Caltab. You will be told when an order is ready to sign, fills or is missed, and when a watch fires. Send /stop to end this.");
        } else if (text === "/stop") {
          for (const l of linked()) if (l.chat === chat.id) unlink(l.tenant);
          await say(chat.id, "Unlinked.");
        } else await say(chat.id, "Open the link shown in your Caltab dashboard to connect this chat.");
      }
      return got.ok;
    },

    // One pass: whatever is new for each linked tenant.
    async notify(orders: (tenant: string) => Order[], now = Date.now()) {
      for (const { tenant, ...link } of linked()) {
        const messages: string[] = [];
        const mine = orders(tenant);
        const words = (r: Order) => `${r.side} ${r.units} ${r.market} at ${plain(r.limitPrice)} or better`;
        const open = mine.filter((r) => r.mode === "sign" && r.status === "pending" && r.notBefore <= now && now < r.notAfter);
        for (const r of open) if (!link.told.includes(r.id)) messages.push(`Ready to sign: ${words(r)}\n${r.link}`);
        link.told = [...new Set([...link.told, ...open.map((r) => r.id)])].slice(-200);
        const events = db.prepare("SELECT rowid AS n, kind, ref, text FROM events WHERE tenant = ? AND rowid > ? AND kind IN ('filled', 'missed', 'stop-fired', 'stop-sold', 'stop-expired', 'stop-refunded') ORDER BY rowid LIMIT 20").all(tenant, link.event) as { n: number; kind: string; ref: string; text: string }[];
        for (const e of events) {
          const r = mine.find((x) => x.id === e.ref);
          if (e.kind.startsWith("stop-")) messages.push(`Stop on devnet: ${e.text}`);
          else if (r) messages.push(`${e.kind === "filled" ? "Filled" : "Missed"}: ${words(r)}\n${r.link}`);
          link.event = e.n;
        }
        const fired = db.prepare("SELECT at, watch, row FROM fired WHERE tenant = ? AND at > ? ORDER BY at LIMIT 20").all(tenant, link.fired) as { at: number; watch: string; row: string | null }[];
        for (const f of fired) {
          const w = db.prepare("SELECT body FROM watches WHERE tenant = ? AND id = ?").get(tenant, f.watch) as { body: string } | undefined;
          const { market, condition, value } = w ? JSON.parse(w.body) : { market: "?", condition: "", value: "" };
          const drafted = mine.find((x) => x.id === f.row);
          messages.push(`Watch fired: ${market} ${condition.replaceAll("_", " ")} ${value}${drafted ? `\nDrafted: ${words(drafted)}\n${drafted.link}` : ""}`);
          link.fired = f.at;
        }
        // marked before sending: a message lost is better than the same one every pass
        write(tenant, link);
        for (const text of messages) {
          const sent = await say(link.chat, text);
          // the person blocked the bot
          if (sent.status === 403) {
            unlink(tenant);
            break;
          }
        }
      }
    },
  };
}
