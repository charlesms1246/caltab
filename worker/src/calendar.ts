// Mirrors order rows into the user's own calendar: the order as the title, "Caltab · status" under
// it, the private sign link in the body. No attendees, and nothing is ever read back from them.
import { createHash } from "node:crypto";
import { api, ApiError } from "./google.ts";
import { decimal } from "./decimal.ts";

export type Action = { id: string; status: string; link: string; receipt?: string; order?: { side: string; units: number; market: string; limitPrice: number }; notBefore: number; notAfter: number };

/** How recently another setup must have written on a calendar for it to count as serving it. */
const SERVED_MS = 7 * 86_400_000;
export const TAKEN = "this calendar looks served by another Caltab setup: someone with access wrote Caltab events here in the last week. If that setup is gone (an old sheet of your own), delete its Caltab events here; moving to a new sheet can be held up for up to 7 days by them";
export const UNCHECKED = "could not check whether another Caltab setup uses this calendar: using it anyway";

/** Shorter windows are too tight for a calendar reminder. */
const MIN_WINDOW_MS = 15 * 60_000;
// a calendar has no subtitle: the line under the title is the location
const SAYS: Record<string, string> = {
  pending: "due, sign", signed: "signed, waiting for its time", sent: "sent", filled: "filled", missed: "missed", cancelled: "cancelled",
  "ran on chain, fill not read": "done", "NEEDS FIX": "needs fix", REPEATS: "repeats", REMOVED: "removed", PENDING: "due, sign",
};
const subtitle = (state: string) => `Caltab · ${SAYS[state] ?? state}`;

/** `private`: events carry a code, the status and the signing page's address, never size or price. */
export type Calendar = ReturnType<typeof calendar> & { private?: boolean };

/** `owner` marks this sheet's events, so two sheets on one calendar leave each other's alone. */
/** `person` is the only author whose event titles are read as orders; without it none are. */
export function calendar(calendarId: string, owner: string, call = api, person = "", provedAfter = 0) {
  const events = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`;
  return {
    owner,
    /**
     * Whether another Caltab setup has been writing on this calendar lately. Two would each turn the
     * same event title into an order and rewrite each other's notes, so one is left alone. `after`: when
     * the owner proved this calendar to this setup (`provedAfter`): what an earlier setup wrote before then is history.
     */
    async taken(now = Date.now()) {
      const from = Math.max(now - SERVED_MS, provedAfter);
      const res = await call("GET", `${events}?updatedMin=${encodeURIComponent(new Date(from).toISOString())}&maxResults=250`);
      return (res.items as any[]).some((e) => {
        if (e.status === "cancelled" || Date.parse(e.updated) < from) return false;
        const p = e.extendedProperties?.private ?? {};
        // a sheet's or page's id: the very first versions marked events with a plain 1
        return [p.caltab, p.caltabAlert, p.caltabBy].some((by) => typeof by === "string" && /^[A-Za-z0-9_-]{20,}$/.test(by) && by !== owner);
      });
    },
    async list() {
      const out: any[] = [];
      let page = "";
      do {
        const res = await call("GET", `${events}?privateExtendedProperty=caltab%3D${encodeURIComponent(owner)}&maxResults=2500${page && `&pageToken=${page}`}`);
        out.push(...res.items);
        page = res.nextPageToken ?? "";
      } while (page);
      return out;
    },
    async put(draft: { id: string }) {
      const event = { ...draft, extendedProperties: { private: { caltab: owner } } };
      try {
        await call("POST", events, event);
      } catch (e) {
        // the id exists already, possibly as a deleted event: overwrite revives it
        if ((e as ApiError).status !== 409) throw e;
        await call("PUT", `${events}/${event.id}`, event);
      }
    },
    remove: (id: string) => call("DELETE", `${events}/${id}`),
    /** Events the person wrote on this calendar themselves, or null when none are read. */
    async written(since: number): Promise<Written[] | null> {
      if (!person) return null;
      const out: any[] = [];
      let page = "";
      do {
        const res = await call("GET", `${events}?maxResults=2500&timeMin=${new Date(since).toISOString()}${page && `&pageToken=${page}`}`);
        out.push(...res.items);
        page = res.nextPageToken ?? "";
      } while (page);
      const me = person.toLowerCase();
      const here = [me, calendarId.toLowerCase()];
      // invitations, other people's events and our own mirror events are not the person's words
      return out.filter(
        (e) =>
          e.status !== "cancelled" && !e.attendees?.length && !e.recurringEventId && !e.extendedProperties?.private?.caltab && !e.extendedProperties?.private?.caltabAlert &&
          e.creator?.email?.toLowerCase() === me && here.includes(String(e.organizer?.email).toLowerCase()),
      );
    },
    /** false only once the event is deleted: one that gained a guest is still there, though no longer read. */
    async exists(id: string) {
      try {
        return (await call("GET", `${events}/${encodeURIComponent(id)}`)).status !== "cancelled";
      } catch (e) {
        if ([404, 410].includes((e as ApiError).status)) return false;
        throw e;
      }
    },
    /** A one-off note about someone else's trade: never read as an order, and made once per `key`. */
    async propose(key: string, now: number, summary: string, description: string) {
      try {
        await call("POST", events, {
          id: `ca3${createHash("sha256").update(key).digest("hex").slice(0, 32)}`,
          summary,
          description,
          start: { dateTime: new Date(now + 60_000).toISOString() },
          end: { dateTime: new Date(now + 16 * 60_000).toISOString() },
          reminders: { useDefault: true },
          transparency: "transparent",
          extendedProperties: { private: { caltabAlert: owner } },
        });
      } catch (e) {
        if ((e as ApiError).status !== 409) throw e;
      }
    },
    change: (id: string, body: object) => call("PATCH", `${events}/${id}`, body),
    /** A one-off "something fired" event, starting now so the calendar's default notification rings. */
    async alert(key: string, now: number, link: string) {
      try {
        await call("POST", events, {
          id: `ca2${key}`,
          summary: "Caltab watch fired",
          description: link,
          start: { dateTime: new Date(now + 60_000).toISOString() },
          end: { dateTime: new Date(now + 16 * 60_000).toISOString() },
          reminders: { useDefault: true },
          transparency: "transparent",
          extendedProperties: { private: { caltabAlert: owner } },
        });
      } catch (e) {
        if ((e as ApiError).status !== 409) throw e;
      }
    },
  };
}

const eventId = (id: string) => `ca1${id}`;

const eventFor = (a: Action, hide = false) => ({
  id: eventId(a.id),
  status: "confirmed",
  summary: a.order && !hide ? `${a.order.side === "buy" ? "Buy" : "Sell"} ${a.order.units} ${a.order.market} at ${decimal(a.order.limitPrice)} or better` : `Caltab order ${a.id.slice(0, 4)}`,
  location: subtitle(a.status),
  // links only: the explorer page of the run is added once there is one (it shows the trade)
  description: a.receipt && !hide ? `${a.link}\n${a.receipt}` : a.link,
  start: { dateTime: new Date(a.notBefore).toISOString() },
  end: { dateTime: new Date(a.notAfter).toISOString() },
  // reminders are per person, so the user's own calendar defaults apply
  reminders: { useDefault: true },
  transparency: "transparent",
});

const same = (a: ReturnType<typeof eventFor>, b: any) =>
  a.summary === b.summary &&
  a.location === b.location &&
  a.description === b.description &&
  Date.parse(a.start.dateTime) === Date.parse(b.start?.dateTime) &&
  Date.parse(a.end.dateTime) === Date.parse(b.end?.dateTime);

/** `actions` and `keep` (ids whose events are left as they are) must be complete: other events are deleted. */
export async function mirror(cal: Calendar, actions: Action[], keep: string[] = []) {
  const existing = new Map((await cal.list()).map((e) => [e.id, e]));
  for (const id of keep) existing.delete(eventId(id));
  for (const a of actions) {
    if (a.notAfter - a.notBefore < MIN_WINDOW_MS) continue;
    const event = eventFor(a, cal.private);
    const old = existing.get(event.id);
    existing.delete(event.id);
    if (!old || !same(event, old)) await cal.put(event);
  }
  for (const id of existing.keys()) await cal.remove(id);
}

export type Written = {
  id: string;
  summary?: string;
  location?: string;
  description?: string;
  start?: { dateTime?: string; date?: string; timeZone?: string };
  end?: { dateTime?: string; date?: string };
  recurrence?: string[];
  extendedProperties?: { private?: Record<string, string> };
};

const MARK = "\n— Caltab —\n";

export const words = (title = "") => title.replace(/^\[[A-Z ]+\] /, "");

/**
 * The person's own event: their title stays, the status goes under it, our lines under their text.
 * With `hide`, of our lines only an order's signing page is kept.
 */
export function annotated(e: Written, state: string, all: string[], hide = false) {
  const lines = hide ? all.filter((l) => /^https?:\/\/\S+\/(r|stop)\//.test(l)) : all;
  const [theirs] = (e.description ?? "").split(MARK.trim());
  const summary = words(e.summary);
  // a place they typed themselves is kept after ours
  const place = (e.location ?? "").replace(/^Caltab · [^·]*(?:· |$)/, "").trim();
  const location = place ? `${subtitle(state)} · ${place}` : subtitle(state);
  const description = `${theirs.trimEnd()}${MARK}${lines.filter(Boolean).join("\n")}`;
  return summary === e.summary && description === e.description && location === e.location ? null : { summary, description, location };
}
