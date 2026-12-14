// `functions` prints the Named functions, `setup` prepares a shared sheet, `once` runs one tick, no argument serves POST /tick.
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { paste } from "../template/template.ts";
import { calendarTyped, notionTyped, open, paced, rowsNow, sheetTyped } from "./cadence.ts";
import { calendar } from "./calendar.ts";
import { fleet, realDeps } from "./fleet.ts";
import { oneTick, sheets, reason } from "./google.ts";
import { client, notion } from "./notion.ts";
import { notionSurface, setupNotion } from "./notion-surface.ts";
import { runSurface } from "./runner.ts";
import { ensure, setup } from "./setup.ts";
import { relayClient } from "./relay.ts";
import { tick } from "./sync.ts";

const need = (name: string) => {
  const v = process.env[name];
  if (!v) throw new Error(`set ${name}`);
  return v;
};

if (process.argv[2] === "functions") {
  console.log(paste());
  process.exit(0);
}

/** Serves POST /tick, one at a time, or runs `once`. Run with one instance only. */
async function serve(run: () => Promise<unknown>) {
  if (process.argv[2] === "once") return void (await run());
  // Ticks must not overlap: two at once would flip the same driver cell.
  let running = false;
  createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/tick") return res.writeHead(404).end();
    if (running) return res.writeHead(409).end();
    running = true;
    try {
      await run();
      res.writeHead(204).end();
    } catch (e) {
      console.error(reason(e));
      res.writeHead(502).end();
    } finally {
      running = false;
    }
  }).listen(Number(process.env.PORT || 8080));
}

// hosted: every owner's connections come from the relay
const hosted = process.env.WORKER_SERVICE_TOKEN;
if (hosted) {
  const run = fleet(realDeps(need("RELAY_URL"), hosted, process.env.NOTION_BOX_PRIVATE_KEY ?? ""));
  await serve(run);
}

// without a sheet, a Notion page is the whole workspace
const sheetless = !process.env.CALTAB_SHEET_ID && process.env.NOTION_PAGE_ID;
const sheet = hosted || sheetless ? null! : sheets(need("CALTAB_SHEET_ID"));

if (hosted) {
  // served above
} else if (sheetless) {
  const token = need("RELAY_TOKEN");
  const relay = relayClient(need("RELAY_URL"), token);
  const call = client(need("NOTION_TOKEN"));
  const secret = createHmac("sha256", token.trim()).update("caltab-notion-mark").digest("base64url");
  const owner = need("NOTION_OWNER_ID");
  const page = need("NOTION_PAGE_ID");
  const cal = process.env.CALTAB_CALENDAR_ID ? calendar(process.env.CALTAB_CALENDAR_ID, page, undefined, process.env.CALTAB_OWNER_EMAIL) : null;
  let surface: ReturnType<typeof notionSurface> | null = null;
  const calendarId = process.env.CALTAB_CALENDAR_ID;
  await serve(paced(
    async () => {
      surface ??= notionSurface(call, await setupNotion(call, page, secret), owner, secret);
      return runSurface(surface, relay, cal, Date.now());
    },
    async () => (await Promise.all([notionTyped(call, owner), calendarId ? calendarTyped(calendarId) : "", rowsNow(relay)])).join("|"),
    () => open(relay),
  ));
} else if (process.argv[2] === "setup") {
  await setup(sheet);
  console.log(`Named functions (Data > Named functions > Add new function), once per template:\n\n${paste()}`);
} else {
  const relay = relayClient(need("RELAY_URL"), need("RELAY_TOKEN"));
  const sheetUrl = `https://docs.google.com/spreadsheets/d/${need("CALTAB_SHEET_ID")}`;
  const { NOTION_TOKEN, NOTION_DATA_SOURCE_ID, NOTION_OWNER_ID } = process.env;
  const pages = NOTION_TOKEN && NOTION_DATA_SOURCE_ID && NOTION_OWNER_ID ? notion(NOTION_TOKEN, NOTION_DATA_SOURCE_ID, NOTION_OWNER_ID) : null;
  // set HIDE_ROW_LINKS=1 for a sheet that others can view
  const hide = process.env.HIDE_ROW_LINKS === "1";
  const cal = process.env.CALTAB_CALENDAR_ID ? calendar(process.env.CALTAB_CALENDAR_ID, need("CALTAB_SHEET_ID"), undefined, process.env.CALTAB_OWNER_EMAIL) : null;
  const calendarId = process.env.CALTAB_CALENDAR_ID;
  await serve(paced(
    async () => {
      // a sheet just shared, or left by an older worker, is set up first
      const once = oneTick(sheet);
      await ensure(once);
      return tick(once, relay, cal, hide, sheetUrl, pages);
    },
    async () =>
      (await Promise.all([
        sheetTyped(sheet),
        rowsNow(relay),
        calendarId ? calendarTyped(calendarId) : "",
        pages ? pages.pages().then((all) => all.find((p) => p.last_edited_by?.id === pages.owner)?.last_edited_time ?? "") : "",
      ])).join("|"),
    () => open(relay),
  ));
}
