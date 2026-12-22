// Relay API. It holds no key; orders are Phoenix's format, odds are read only.
import QRCode from "qrcode";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { address, createKeyPairSignerFromBytes, getBase64Encoder, getCompiledTransactionMessageDecoder, getSignatureFromTransaction, getTransactionDecoder, type Address, type KeyPairSigner, type Rpc, type Signature, type SolanaRpcApi } from "@solana/kit";
import { MEMO_PROGRAM_ADDRESS as MEMO } from "@solana-program/memo";
import { fetchSysvarClock } from "@solana/sysvars";
import { fetchMaybeNonce, getNonceSize } from "@solana-program/system";
import { buildTransaction, signedForRow, signedWithBudget, wire, type Venue } from "./order.ts";
import { describe, differences, page, STYLE } from "./review.ts";
import { sendIfSimulates } from "./send.ts";
import { nonceAddress, stepTransaction } from "./steps.ts";
import { ONCE_LAMPORTS, onceAddress } from "./once.ts";
import { endpoints, patientRpc } from "./rpc.ts";
import { icsFeed } from "./ics.ts";
import { pmReader } from "./pm.ts";
import { agentMay, workerMay, checkAgent, drafts, type Agent } from "./agent.ts";
import { watchStore } from "./watches.ts";
import { events, logEvent, openDb } from "./db.ts";
import { connections, tenants } from "./portal.ts";
import { telegram, type Order } from "./telegram.ts";
import { COLUMNS, Csv, csv } from "./export.ts";
import { accounts as userAccounts } from "./auth.ts";
import { hedgeStore } from "./hedges.ts";
import { handle as mcpHandle, type Deps as McpDeps } from "./mcp.ts";
import { Readable } from "node:stream";
import { accounts, carries, landTransaction, openTransaction } from "./bonded.ts";
import { DUTY_SIZE, poolAddress, readPool } from "./duty.ts";
import { keeperClient } from "./keeper-client.ts";
import { quickTrade } from "./quick.ts";
import { RowError, rowStore } from "./rows.ts";
import { dutyState, findFill, mainnetVenue, run, withCoin, type Bonded } from "./watch.ts";
import { account, markets } from "./state.ts";
import { price } from "./coingecko.ts";
import { AMM, type PumpMarket, type PumpVenue } from "./pump.ts";
import { expected, liveCoin, resolveCoin } from "./pump-read.ts";
import { describePump, pumpDifferences, pumpLines } from "./pump-review.ts";
import { scale, solBound } from "./pump.ts";
import { mintMarkets, pumpMarkets } from "./pump-market.ts";
import { holdings } from "./holdings.ts";
import { tokenCheck } from "./check.ts";
import { poolPrice } from "./pump-read.ts";
import { stopStore } from "./stop-store.ts";
import { stopPage } from "./stop-page.ts";
import type { StopsFile } from "./stops.ts";

const PHOENIX = process.env.PHOENIX_API_URL || "https://perp-api.phoenix.trade";
const ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="12" fill="#0a0a0a"/><path d="M42 22a14 14 0 1 0 0 20" fill="none" stroke="#fff" stroke-width="7"/></svg>';
const signShell = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Caltab signing</title>
<style>${STYLE}</style><h1 id="title">Loading</h1><p>Devnet</p><div id="out" aria-live="polite"></div><script type="module" src="/sign.js"></script></html>`;
const quickShell = signShell.replace("Caltab signing", "Caltab quick trade").replace("/sign.js", "/quick.js");
// served from here so no page asks another site for a font
const FONT = readFileSync(new URL(import.meta.resolve("@fontsource-variable/inter/files/inter-latin-wght-normal.woff2")));
type Role = "owner" | "worker" | "agent";
const SURFACES = ["sheet", "calendar", "notion", "excel", "dashboard"];
const sha = (s: string) => createHash("sha256").update(s).digest();

export function relay(
  token: string,
  get: (path: string) => Promise<any> = phoenix,
  {
    db = ":memory:",
    // Row links are keyed apart from the API token, so rotating the token keeps calendar links working.
    linkSecret = token,
    publicUrl = "http://localhost:8787",
    bandPct = 2,
    // The venue orders are signed for. Without one, rows can be reviewed but not signed.
    testVenue = null as Venue | null,
    // Coins only: the relay serves nothing of the Phoenix perps venue, and says so to anyone who asks for it.
    spotOnly = false,
    // pump.fun coins listed beside the venue; their orders carry a SOL limit frozen when the row is first accepted.
    pump = null as PumpVenue | null,
    // the coins listed on mainnet, read-only: users sign mainnet orders in their own wallets
    pumpMainnet = null as PumpVenue | null,
    // read-only mainnet connection; mainnet orders are signed and sent by the user's own wallet
    mainnetRpc = patientRpc(process.env.MAINNET_RPC_URL || "https://api.mainnet-beta.solana.com") as Rpc<SolanaRpcApi>,
    // Phoenix builder code, for Phoenix orders only; the test venue never carries it.
    builder = "",
    // The one other origin allowed to call /v1 from a browser (the Excel add-in). Closed when empty.
    addinOrigin = "",
    blockhash = null as null | (() => Promise<{ blockhash: string; lastValidBlockHeight: bigint }>),
    rpc = null as null | Rpc<SolanaRpcApi>,
    // Seconds on the clock the order's time check reads. It trails wall time by a second or more.
    chainTime = null as null | (() => Promise<number>),
    odds = pmReader(),
    icsFeedVersion = "1",
    quickKeyVersion = "1",
    // requests a minute for one row's pages; each can cost the RPC the watcher also needs
    rowLimit = 120,
    // requests a minute from one address, whatever they ask for
    ipLimit = 1200,
    // a second, narrower token for an AI agent's tools
    agent = null as Agent | null,
    // the keeper service, when bonded rows are offered
    bonded = null as Bonded | null,
    // the tenant RELAY_TOKEN and RELAY_AGENT_TOKEN stand for: "" when self-hosted
    home = "",
    // the hosted worker's and MCP server's own tokens; each names the tenant it acts for
    workerToken = "",
    mcpToken = "",
    // other tenants allowed a keeper's bond, which ties up the keeper's money; "*" is all of them
    bondedTenants = [] as string[],
    // the keeper's own cap, repeated here only so it can be shown
    maxBondsPerWallet = 0,
    // where people sign in with their wallet; without it there are no sessions or user tokens
    site = "",
    // the address AI apps connect to, for the site to show
    mcpUrl = "",
    // a Telegram bot for notifications; nothing of it runs without the token
    bot = { token: "", name: "", request: fetch as typeof fetch },
    // accounts a hosted relay takes
    tenantCap = 200,
    // the site's own proxy proves itself with this, and then its word on the caller's address counts
    proxySecret = "",
    // the stop program and its rollup; without it there are no stop orders
    stops = null as StopsFile | null,
    stopsEr = null as null | Rpc<SolanaRpcApi>,
    // pays the network fee of a stop's sale; it has no say over coins, prices or where the SOL goes
    stopFeeKey = null as KeyPairSigner | null,
  } = {},
) {
  if (token.length < 32) throw new Error("RELAY_TOKEN must be at least 32 characters");
  // Every address handed to a person is the site's where there is one: its proxy passes those paths
  // on, and the relay's own host need not be given out. Addresses handed out before keep working.
  publicUrl = site.replace(/\/$/, "") || publicUrl;
  const want = sha(`Bearer ${token}`);
  if (agent) checkAgent(agent, token);
  if (agent && home && agent.wallet !== home) throw new Error("AGENT_WALLET must be the HOME_TENANT wallet");
  const wantAgent = agent && sha(`Bearer ${agent.token}`);
  if (builder) address(builder); // refuse to start with a malformed code
  const services = [workerToken, mcpToken].filter(Boolean);
  const tokens = [token, ...(agent ? [agent.token] : []), ...services];
  if (services.some((t) => t.length < 32) || new Set(tokens).size !== tokens.length)
    throw new Error("service tokens must be at least 32 characters and differ from every other token");
  const wantWorker = workerToken ? sha(`Bearer ${workerToken}`) : null;
  const wantMcp = mcpToken ? sha(`Bearer ${mcpToken}`) : null;
  const store = openDb(db, home);
  const users = site ? userAccounts(store, linkSecret, site) : null;
  if (proxySecret && proxySecret.length < 32) throw new Error("PROXY_SECRET must be at least 32 characters");
  const settings = tenants(store, tenantCap);
  const docs = connections(store);
  const chats = telegram(store, bot.token, bot.name, bot.request);
  const solUsd = () => price("So11111111111111111111111111111111111111112").catch(() => null);
  const stopOrders = stops && pump && rpc ? stopStore({ db: store, linkSecret, publicUrl, home, file: stops, pump, rpc, er: stopsEr ?? (patientRpc(stops.er) as Rpc<SolanaRpcApi>), solUsd, feeKey: stopFeeKey }) : null;
  const theStops = () => {
    if (!stopOrders) throw new RowError(409, "stops are not turned on here");
    return stopOrders;
  };
  const version = (base: string, raised?: number) => (raised ? `${base}.${raised}` : base);
  // every tenant's rows, for the watcher and for pages that carry a row's own key
  const rows = rowStore(store, linkSecret, publicUrl, bandPct, bonded !== null, null, home);
  // who may bond an order: the home tenant, those named, or everyone once "*" is
  const mayBond = (own: string) => bonded !== null && (!own || bondedTenants.includes(own) || bondedTenants.includes("*"));

  // What a bonded order costs and pays, for showing before anything is signed. The keeper's pool is
  // the authority for the fee and for how much it can still promise, so both are read from chain.
  // the pool is the same for everyone, so it is read at most every few seconds however many ask
  let pool: { until: number; read: Promise<{ fee: bigint; free: bigint } | null> } | null = null;
  async function readBondPool() {
    const account = await rpc!.getAccountInfo(await poolAddress(bonded!.program as Address, bonded!.keeper as Address, bonded!.venue as Address), { encoding: "base64", commitment: "confirmed" }).send();
    if (!account.value) return null;
    const data = getBase64Encoder().encode(account.value.data[0]) as Uint8Array;
    const { fee, maxReserved, reserved } = readPool(data);
    const rent = await rpc!.getMinimumBalanceForRentExemption(BigInt(data.length)).send();
    const payable = account.value.lamports - rent < maxReserved ? account.value.lamports - rent : maxReserved;
    return { fee, free: payable > reserved ? payable - reserved : 0n };
  }
  async function bondTerms(tenant: string) {
    const available = mayBond(tenant === home ? "" : tenant);
    if (!bonded || !rpc || !available) return { available: false };
    if (!pool || pool.until < Date.now()) {
      pool = { until: Date.now() + 5_000, read: readBondPool() };
      pool.read.catch(() => (pool = null)); // a failed read is not kept
    }
    const read = await pool.read;
    if (!read) return { available: false };
    const { fee, free } = read;
    return {
      available: free >= BigInt(bonded.payout),
      keeper: bonded.keeper,
      payoutLamports: bonded.payout,
      feeLamports: String(fee),
      // how many more such bonds the pool could promise right now
      room: Number(free / BigInt(bonded.payout)),
      maxPerWallet: maxBondsPerWallet || null,
      minWindowSeconds: 300,
    };
  }

  // Made for each request and not kept: a URL can name any tenant.
  function of(tenant: string) {
    const own = tenant === home ? "" : tenant;
    const mine = rowStore(store, linkSecret, publicUrl, bandPct, mayBond(own), tenant, home, own !== "" && site !== "");
    // a tenant's AI has the same limits as the owner's, and drafts only for the tenant's own wallet
    const kept = settings.read(tenant);
    const theirs = tenant === home ? agent : { token: "", maxNotionalUsd: agent?.maxNotionalUsd, draftsPerDay: agent?.draftsPerDay, markets: agent?.markets, wallet: tenant };
    const agentDrafts = drafts(mine, theirs && { ...theirs, ...Object.fromEntries(Object.entries(kept?.agent ?? {}).filter(([, v]) => v !== undefined)) });
    return {
      rows: mine,
      agentDrafts,
      watches: watchStore(mine, agentDrafts, own && site ? 20 : Infinity),
      hedges: hedgeStore(mine, agentDrafts),
      ics: icsFeed(linkSecret, publicUrl, mine.schedule, version(icsFeedVersion, kept?.ics), own),
      quick: quickTrade(linkSecret, publicUrl, mine, version(quickKeyVersion, kept?.quick), own),
    };
  }
  // a tenant named in a URL, or the home tenant when none is
  const named = (tenant: string | null) => {
    if (tenant === null || tenant === "") return home;
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(tenant)) throw new RowError(404, "not found");
    return tenant;
  };
  const cache = new Map<string, { until: number; value: Promise<any> }>();
  // Shared cache for exchange-wide data, so refreshes do not run into Phoenix rate limits.
  const cached = (path: string, ms: number) => {
    const hit = cache.get(path);
    if (hit && hit.until > Date.now()) return hit.value;
    for (const [k, v] of cache) if (v.until <= Date.now()) cache.delete(k);
    const value = get(path);
    cache.set(path, { until: Date.now() + ms, value });
    value.catch(() => cache.delete(path));
    return value;
  };

  // read only: balances for the holdings page when the app is switched to mainnet

  const venue = async (): Promise<Venue> => {
    if (spotOnly) throw new RowError(400, "we only trade the coins listed here");
    if (testVenue) return { ...testVenue, builder: undefined };
    const snapshot = await cached("/v1/exchange/snapshot", 60_000);
    return { exchange: snapshot.exchange, builder: builder || undefined, markets: Object.values(snapshot.markets) as Venue["markets"] };
  };

  // Builds the row's transaction and reads it back.
  // A coin order waiting for its signature: the pool has moved past the worst case in it, so a wallet's own check would fail.
  const MOVED = "The price has moved past your worst case since this order was made. Make a new order.";
  async function movedPast(row: ReturnType<typeof rows.open>): Promise<boolean> {
    const reader = row.network === "mainnet" ? mainnetRpc : rpc;
    const mint = row.coin?.mint ?? pump?.markets.find((m) => m.symbol === row.market)?.mint;
    if (!reader || !mint || !row.limitSol) return false;
    const est = await expected(reader, mint, row.side, scale(row.units, 6)!).catch(() => null);
    if (!est) return false;
    return row.side === "buy" ? est.sol > solBound(row) : est.sol < solBound(row);
  }

  async function prepare(id: string, k: string, given?: { blockhash: string; lastValidBlockHeight: bigint }) {
    const row = rows.open(id, k);
    // a mainnet row is built and read on mainnet; everything else on devnet
    const onMain = row.network === "mainnet";
    const reader = onMain ? mainnetRpc : rpc;
    const listed = onMain ? null : pump?.markets.find((m) => m.symbol === row.market);
    const lifetime = given ? (given as never) : onMain ? (await mainnetRpc.getLatestBlockhash().send()).value : blockhash ? await blockhash() : { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 0n };
    let tx, view: any, problems: string[], coin: PumpVenue | null = null;
    if (onMain || listed) {
      if (onMain && !pumpMainnet) throw new RowError(409, "mainnet isn't open yet");
      // a mainnet coin is named by its mint and read fresh; a devnet coin is checked against its listing
      const live = reader ? await (onMain ? resolveCoin(reader, row.market).catch(() => null) : listed!.program === AMM ? null : liveCoin(reader, listed!.mint).catch(() => null)) : null;
      if (onMain && !live) throw new RowError(409, "we can't find where this coin trades any more (no launch curve and no pool against SOL), so we can't place this order");
      // the creator vault depends on the coin's creator, so a changed creator would fail on chain: refresh and say so
      if (!onMain && live && "complete" in live && live.complete) throw new RowError(409, "this coin has finished its launch phase and now trades somewhere else, so we can't place this order");
      if (!onMain && live && "creator" in live && live.creator !== listed!.creator) {
        listed!.creator = live.creator;
        throw new RowError(409, "this coin's details changed since the order was made. We've refreshed them: open the link again");
      }
      // what this page builds is what the wallet will sign, so the row keeps the coin as it was built: its fill is read against that
      if (onMain && JSON.stringify(row.coin) !== JSON.stringify(live)) rows.save(row.id, row.status, { coin: live as PumpMarket }, row.v, row.tenant);
      coin = onMain ? { ...pumpMainnet!, markets: [live as PumpMarket] } : pump!;
      tx = await buildTransaction(row, coin, lifetime);
      view = await describePump(tx, coin);
      problems = pumpDifferences(view, row);
    } else {
      const v = await venue();
      tx = await buildTransaction(row, v, lifetime);
      view = await describe(tx, v);
      const market = v.markets.find((m) => m.symbol === row.market)!;
      problems = differences(view, row, (market.tickSize * 10 ** market.baseLotsDecimals) / 1e6);
    }
    const now = Date.now() / 1000;
    const clock = onMain ? async () => Number((await fetchSysvarClock(mainnetRpc, { commitment: "confirmed" })).unixTimestamp) : (chainTime ?? (rpc && (async () => Number((await fetchSysvarClock(rpc, { commitment: "confirmed" })).unixTimestamp))));
    // only needed near the start: offered early, the wallet's simulation would fail
    const early = now < row.notBefore || (clock !== null && now < row.notBefore + 60 && (await clock()) < row.notBefore);
    const closed =
      (onMain ? !pumpMainnet : !(testVenue || pump) || !blockhash) ? "Signing opens when the relay has its venue."
      : row.mode !== "sign" ? "This row is signed ahead of time."
      : row.status !== "pending" ? `This row is ${row.status}.`
      : early ? "The window has not opened yet. Try again in a few seconds, or at the time above."
      : now > row.notAfter ? "The window is over."
      : "";
    const open = closed === "" && coin !== null && row.mode === "sign" && row.status === "pending";
    return { row, tx, view, problems, closed: open && (await movedPast(row)) ? MOVED : closed, coin, lifetime };
  }

  // Solana Pay transaction request: GET names the app, POST returns the unsigned transaction.
  async function pay(id: string, k: string, method: string, req: IncomingMessage) {
    if (method === "GET") {
      rows.open(id, k);
      return { label: "Caltab testnet", icon: `${publicUrl}/icon.svg` };
    }
    if (method !== "POST") throw new RowError(405, "method not allowed");
    const { account } = (await json(req)) ?? {};
    const { row, tx, problems, closed, lifetime } = await prepare(id, k);
    if (account !== row.wallet) throw new RowError(400, "this order is for another wallet");
    if (problems.length) throw new RowError(409, "transaction does not match the row");
    if (closed) throw new RowError(409, closed);
    if (!rows.offered(id, row.v, row.tenant)) throw new RowError(409, "the order changed while it was being prepared; open it again");
    return { transaction: wire(tx), blockhash: lifetime.blockhash, lastValidBlockHeight: String(lifetime.lastValidBlockHeight), message: `Caltab ${row.side} ${row.units} ${row.market}. Includes a ${Number(ONCE_LAMPORTS) / 1e9} SOL deposit, returned from the order link after the window.` };
  }

  // The wallet hands back a pre-signed order. It is stored only if it is exactly this row's.
  async function accept(id: string, k: string, method: string, req: IncomingMessage) {
    if (method !== "POST") throw new RowError(405, "method not allowed");
    const row = rows.open(id, k);
    if (row.mode === "sign" || row.status !== "pending") throw new RowError(409, `a ${row.mode} row that is ${row.status}`);
    if (row.mode === "bonded") return open(row, await json(req));
    const { transaction, nonceAccount, nonce } = (await json(req)) ?? {};
    if (!testVenue) throw new RowError(409, "no testnet venue");
    if (![transaction, nonceAccount, nonce].every((v) => typeof v === "string")) throw new RowError(400, "transaction, nonceAccount and nonce are required");
    // only the row's own nonce account at its current value, or the deposit and the cancel pages lose track of it
    if (nonceAccount !== (await nonceAddress(row.wallet, row.id))) throw new RowError(400, "not this row's nonce account");
    if (rpc) {
      const held = await fetchMaybeNonce(rpc, nonceAccount as Address, { commitment: "confirmed" });
      if (!held.exists || held.data.blockhash !== nonce) throw new RowError(409, "the nonce account does not hold this nonce");
    }
    const lifetime = { nonceAccount: nonceAccount as Address, nonce };
    const good = await signedForRow(transaction, row, testVenue, lifetime).catch(() => false);
    if (!good) throw new RowError(400, "not this row's order signed by its wallet");
    const signature = getSignatureFromTransaction(getTransactionDecoder().decode(getBase64Encoder().encode(transaction)));
    if (!rows.save(id, "pending", { status: "signed", signed: { wire: transaction, nonceAccount, nonce, signature } }, row.v, row.tenant)) throw new RowError(409, "row changed");
    return { status: "signed" };
  }

  // A bonded order: the relay checks both transactions, then asks the keeper to accept the duty.
  async function open(row: ReturnType<typeof rows.open>, body: any) {
    if (!testVenue || !bonded || !rpc) throw new RowError(409, "bonded orders are not offered here");
    const { open: opening, landing, nonceAccount, nonce, blockhash: hash, lastValidBlockHeight } = body ?? {};
    const latest = { blockhash: hash, lastValidBlockHeight };
    const good = async () => {
      if (nonceAccount !== (await nonceAddress(row.wallet, row.id))) return false;
      const decode = (wire: string) => getTransactionDecoder().decode(getBase64Encoder().encode(wire));
      return (await carries(decode(opening), await openTransaction(row, testVenue, bonded, nonceAccount, nonce, latest), row.wallet)) &&
        (await carries(decode(landing), await landTransaction(row, testVenue, bonded, nonceAccount, nonce), row.wallet));
    };
    if (!(await good().catch(() => false))) throw new RowError(400, "not this row's bonded order signed by its wallet");
    const { duty } = await accounts(row, bonded, nonceAccount, nonce);
    // When the opening can no longer land, by this relay's own reading: the request's word is not signed.
    const openUntil = String((await rpc!.getBlockHeight({ commitment: "confirmed" }).send()) + 160n);
    // stored first: if the keeper's answer is lost, the duty on chain is still followed
    const stored = { status: "signed", duty: { account: duty as string, payout: bonded.payout, state: "open", openUntil }, signed: { wire: landing, nonceAccount, nonce, signature: "" as Signature } };
    if (!rows.save(row.id, "pending", stored, row.v, row.tenant)) throw new RowError(409, "row changed");
    try {
      await bonded.ask("/accept", { row, nonceAccount, open: opening, landing, blockhash: hash, lastValidBlockHeight });
    } catch (e) {
      // Only the keeper's own refusal means nothing was sent. After a timeout or a lost answer the duty
      // may be opening, and dropping the order then would let it be claimed as never sent.
      const status = (e as { status?: number }).status;
      if (!status || status < 400 || status >= 500) return { status: "signed", note: "waiting to see the bond on chain" };
      rows.save(row.id, "signed", { status: "pending", duty: undefined, signed: undefined }, row.v, row.tenant);
      throw new RowError(409, `the keeper did not accept: ${(e as Error).message}`);
    }
    return { status: "signed" };
  }

  // What the signing page should do next for a pre-signed row.
  async function nextStep(id: string, k: string) {
    const row = rows.open(id, k);
    if (row.network === "mainnet" ? !pumpMainnet : !(testVenue || pump) || !rpc) throw new RowError(409, "nothing to sign here");
    // a sign-now order, while its window is open: the browser wallet signs what /pay builds
    if (row.mode === "sign" && row.status === "pending" && Date.now() / 1000 < row.notAfter)
{
      const payLink = `solana:${encodeURIComponent(`${publicUrl}/pay/${id}?k=${k}`)}`;
      const moved = (row.coin || pump?.markets.some((m) => m.symbol === row.market)) && (await movedPast(row)) ? { moved: MOVED } : {};
      return { row: { ...row, signed: undefined, fill: undefined }, venue: testVenue ?? mainnetVenue(null), nonceAccount: await onceAddress(row.wallet, row.id), step: "order" as const, payLink, qr: await QRCode.toString(payLink, { type: "svg", margin: 1 }), ...moved };
    }
    if (row.mode === "sign") return refundStep(row);
    const nonceAccount = await nonceAddress(row.wallet, row.id);
    const bond = row.mode === "bonded" && bonded ? { program: bonded.program, keeper: bonded.keeper, venue: bonded.venue, payout: row.duty?.payout ?? bonded.payout } : undefined;
    const base = { row: { ...row, signed: undefined, fill: undefined }, venue: testVenue ?? mainnetVenue(null), nonceAccount, ...(bond && { bond, nonce: row.signed?.nonce }) };
    const open = row.status === "pending" && Date.now() / 1000 < row.notAfter;
    const live = row.status === "signed" || row.status === "sent";
    const account = await fetchMaybeNonce(rpc, nonceAccount, { commitment: "confirmed" });
    if (!open && !live && !account.exists) return { ...base, step: "done" as const };
    const { value } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
    const latest = { blockhash: value.blockhash, lastValidBlockHeight: String(value.lastValidBlockHeight) };
    // a payout comes first: returning the deposit would destroy the proof that the order was never sent
    if (bond && !live && !open && row.duty && row.signed && (await claimable(row))) return { ...base, ...latest, step: "claim" as const };
    if (bond && open && account.exists) {
      const pool = await rpc.getAccountInfo(await poolAddress(bond.program as Address, bond.keeper as Address, bond.venue as Address), { encoding: "base64", commitment: "confirmed" }).send();
      if (!pool.value) throw new RowError(409, "the keeper has no bond pool");
      const fee = readPool(getBase64Encoder().encode(pool.value.data[0]) as Uint8Array).fee;
      const rent = await rpc.getMinimumBalanceForRentExemption(DUTY_SIZE).send();
      return { ...base, ...latest, step: "bond" as const, nonce: account.data.blockhash as string, feeLamports: String(fee), dutyRentLamports: String(rent) };
    }
    if (live) return { ...base, ...latest, step: "cancel" as const };
    // An open bond whose nonce is still unspent may yet be claimed: the chain's clock, which decides
    // that, can trail ours. Closing the nonce account now would destroy the proof for good.
    if (!open && row.duty && row.signed && account.exists && account.data.blockhash === row.signed.nonce && (await dutyState(rpc, row.duty.account))?.state === "open")
      return { ...base, step: "done" as const };
    // the row is over: its nonce account still holds the user's deposit
    if (!open) {
      const { value: lamports } = await rpc.getBalance(nonceAccount, { commitment: "confirmed" }).send();
      // a finished bond's account is closed in the same step, returning its deposit too
      const state = bond && row.duty ? (await dutyState(rpc, row.duty.account))?.state : undefined;
      const closes = state && ["landed", "claimed", "cancelled", "released"].includes(state) ? row.duty!.account : undefined;
      return { ...base, ...latest, step: "reclaim" as const, lamports: String(lamports), ...(closes && { closes }) };
    }
    if (account.exists) return { ...base, step: "order" as const, nonce: account.data.blockhash as string };
    const lamports = await rpc.getMinimumBalanceForRentExemption(BigInt(getNonceSize())).send();
    return { ...base, ...latest, step: "setup" as const, lamports: String(lamports) };
  }

  // Late or early on record, or never sent: the window is over and the nonce still unspent.
  async function claimable(row: ReturnType<typeof rows.open>) {
    const duty = await dutyState(rpc!, row.duty!.account);
    if (!duty) return false;
    if (duty.state === "late" || duty.state === "early") return true;
    if (duty.state !== "open" || (await rpc!.getAccountInfo(address(row.signed!.nonceAccount), { encoding: "base64", commitment: "confirmed" }).send()).value === null) return false;
    const held = await fetchMaybeNonce(rpc!, address(row.signed!.nonceAccount), { commitment: "confirmed" });
    const clock = chainTime ? await chainTime() : Number((await fetchSysvarClock(rpc!, { commitment: "confirmed" })).unixTimestamp);
    return held.exists && held.data.blockhash === row.signed!.nonce && clock > Number(duty.instant + duty.sla);
  }

  // A sign-at-time row's run-once deposit goes back once nothing offered for it can run.
  async function refundStep(row: ReturnType<typeof rows.open>) {
    const nonceAccount = await onceAddress(row.wallet, row.id);
    const base = { row: { ...row, signed: undefined, fill: undefined }, venue: testVenue ?? mainnetVenue(null), nonceAccount };
    const onMain = row.network === "mainnet";
    const chain = onMain ? mainnetRpc : rpc!;
    const { value: lamports } = await chain.getBalance(nonceAccount, { commitment: "confirmed" }).send();
    // the time check refuses every offered transaction after the window; the chain clock trails
    // nor while one just offered may still land: with the deposit back it could run a second time
    if (!lamports || Date.now() / 1000 < row.notAfter + 60 || Date.now() < (row.offeredUntil ?? 0)) return { ...base, step: "done" as const };
    // The account is there because a transaction for this row ran. Once the deposit is back nothing on
    // chain would stop a second one, so the row is closed to re-arming first.
    if (row.status !== "filled") rows.ran(row.id, (await findFill(row, chain, withCoin(onMain ? mainnetVenue(pumpMainnet) : testVenue ? { ...testVenue, pump: pump ?? undefined } : mainnetVenue(pump), row))).fill, nonceAccount, row.tenant);
    const { value } = await chain.getLatestBlockhash({ commitment: "confirmed" }).send();
    return { ...base, step: "refund" as const, lamports: String(lamports), blockhash: value.blockhash as string, lastValidBlockHeight: String(value.lastValidBlockHeight) };
  }

  // The order the browser wallet signed: it must be exactly what /pay builds for this row, then it is sent after a simulation.
  async function sendOrder(id: string, k: string, transaction: unknown, hash: unknown, lastValid: unknown) {
    if (typeof transaction !== "string" || typeof hash !== "string" || !/^\d+$/.test(String(lastValid))) throw new RowError(400, "transaction, blockhash and lastValidBlockHeight are required");
    const { row, tx, problems, closed } = await prepare(id, k, { blockhash: hash, lastValidBlockHeight: BigInt(String(lastValid)) });
    if (problems.length) throw new RowError(409, "transaction does not match the row");
    if (closed) throw new RowError(409, closed);
    if (!(await signedWithBudget(transaction, tx.messageBytes, row.wallet).catch(() => false))) throw new RowError(400, "not this row's order signed by its wallet");
    if (!rows.offered(id, row.v, row.tenant)) throw new RowError(409, "the order changed while it was being prepared; open it again");
    // the user's own wallet signed this; the relay only passes it on, to the network the row is on
    const result = await sendIfSimulates(row.network === "mainnet" ? mainnetRpc : rpc!, transaction);
    if (!result.sent) throw new RowError(409, "the network refused it in simulation");
    return { signature: result.signature };
  }

  // The wallet signed and sent the order itself (so it may have added its own fee instructions) and reports the signature.
  // It is accepted only once the chain shows a transaction of this row's wallet that carries this row's memo.
  async function reported(row: ReturnType<typeof rows.open>, signature: string) {
    if (!/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(signature)) throw new RowError(400, "that is not a transaction signature");
    const chain = row.network === "mainnet" ? mainnetRpc : rpc!;
    let found: Awaited<ReturnType<ReturnType<typeof chain.getTransaction>["send"]>> | null = null;
    // the wallet reports it as soon as it is sent: give the network a few seconds to confirm
    for (let i = 0; i < 25 && !found; i++) {
      found = await chain.getTransaction(signature as Signature, { commitment: "confirmed", encoding: "base64", maxSupportedTransactionVersion: 0 }).send().catch(() => null);
      if (!found) await new Promise((r) => setTimeout(r, 1000));
    }
    if (!found) throw new RowError(409, "the network has not confirmed that transaction yet; it will show up in your orders once it does");
    if (found.meta?.err) throw new RowError(409, "the network ran that transaction and it failed");
    const message = getCompiledTransactionMessageDecoder().decode(getTransactionDecoder().decode(getBase64Encoder().encode(found.transaction[0])).messageBytes);
    const memo = `caltab:${row.id}`;
    const carries = message.instructions.some((ix) => message.staticAccounts[ix.programAddressIndex] === MEMO && Buffer.from(ix.data ?? []).toString("utf8") === memo);
    if (message.staticAccounts[0] !== row.wallet || !carries) throw new RowError(400, "that transaction is not this row's order signed by its wallet");
    return { signature };
  }

  // A signed nonce setup, cancel or deposit return comes back: it must be exactly what the page was given.
  async function submit(id: string, k: string, req: IncomingMessage) {
    const next = await nextStep(id, k);
    const body = (await json(req)) ?? {};
    const { transaction, blockhash, lastValidBlockHeight } = body;
    // the wallet sent it itself and says which transaction: believed only once the chain shows it
    if (next.step === "order" && next.row.mode === "sign" && typeof body.signature === "string") return reported(next.row, body.signature);
    if (next.step === "order" && next.row.mode === "sign") return sendOrder(id, k, transaction, blockhash, lastValidBlockHeight);
    if (next.step === "order" || next.step === "bond" || next.step === "done") throw new RowError(409, `nothing to submit, next is ${next.step}`);
    const good = async () => {
      const asked = { ...next, blockhash, lastValidBlockHeight };
      const expected = await stepTransaction(asked);
      return signedWithBudget(transaction, expected.messageBytes, next.row.wallet);
    };
    if (!(await good().catch(() => false))) throw new RowError(400, "not this row's transaction signed by its wallet");
    // the user's own wallet signed this; the relay only passes it on, to the network the row is on
    const result = await sendIfSimulates(next.row.network === "mainnet" ? mainnetRpc : rpc!, transaction);
    if (!result.sent) throw new RowError(409, "the network refused it in simulation");
    return { signature: result.signature };
  }

  // Re-reads a filled row's transaction from the chain; nothing here comes from the stored fill but its signature.
  async function audit(id: string, mine: typeof rows) {
    const row = mine.get(id);
    if (!row?.fill) throw new RowError(404, "no filled row with this id");
    // a pump.fun coin is read on the row's own network, against the coin the row was built for
    const onMain = row.network === "mainnet";
    const coins: PumpVenue | null = onMain ? (row.coin && pumpMainnet ? { ...pumpMainnet, markets: [row.coin] } : null) : pump?.markets.some((m) => m.symbol === row.market) ? pump : null;
    const chain = onMain ? mainnetRpc : rpc;
    if (!chain || (!coins && !testVenue)) throw new RowError(409, "no testnet venue");
    const signature = row.fill.signature as Signature;
    const found = await chain.getTransaction(signature, { commitment: "confirmed", encoding: "base64", maxSupportedTransactionVersion: 0 }).send();
    if (!found) throw new RowError(404, "the network does not return this transaction");
    if (coins) {
      const view = await describePump(getTransactionDecoder().decode(getBase64Encoder().encode(found.transaction[0])), coins).catch(() => null);
      return {
        signature, rowId: id, memo: view?.memo ?? null,
        matches: !found.meta?.err && view !== null && pumpDifferences(view, row).length === 0,
        // the worst price the transaction itself allows, in SOL per token, as the order says it
        order: view && { wallet: view.wallet, market: row.market, side: view.side, units: view.units, limitPrice: Number(view.bound) / 1e9 / view.units, reduceOnly: false, currency: "SOL" },
        time: Number(found.blockTime) * 1000,
      };
    }
    const tx = getTransactionDecoder().decode(getBase64Encoder().encode(found.transaction[0]));
    const view = await describe(tx, testVenue!).catch(() => null);
    const market = testVenue!.markets.find((m) => m.symbol === row.market)!;
    return {
      signature,
      rowId: id,
      memo: view?.memo ?? null,
      matches: !found.meta?.err && view !== null && differences(view, row, (market.tickSize * 10 ** market.baseLotsDecimals) / 1e6).length === 0,
      order: view && { wallet: view.wallet, market: view.market, side: view.side, units: view.units, limitPrice: view.limit, reduceOnly: view.reduceOnly },
      time: Number(found.blockTime) * 1000,
    };
  }

  async function testnetAccount(wallet: string, stats: any[], mine: typeof rows) {
    const positions = mine.positions(wallet).map(({ market, size, entry }) => {
      const mark: number | null = stats.find((s) => s.symbol === market)?.mark_price ?? null;
      return { subaccount: 0, market, size, entry, mark, unrealizedPnl: mark === null ? null : size * (mark - entry), initialMargin: null, maintenanceMargin: null, liquidationPrice: null };
    });
    return { wallet, slot: null, subaccounts: [], positions };
  }

  // A row's deposit can only be returned from its own page, so the row stays as it is while one is held.
  async function holdsDeposit(mine: typeof rows, id: string, change?: { wallet?: unknown; mode?: unknown }) {
    const old = mine.get(id);
    if (!old || !rpc) return; // without an RPC no deposit was ever made here
    if (change && change.wallet === old.wallet && change.mode === old.mode) return;
    const account = await (old.mode === "sign" ? onceAddress : nonceAddress)(old.wallet, id);
    const { value } = await rpc.getBalance(account, { commitment: "confirmed" }).send();
    if (value) throw new RowError(409, "get this row's deposit back first, from its link");
  }

  // Counted only for requests that carry the row's key, so nobody else can use up a row's allowance.
  const used = new Map<string, { minute: number; count: number }>();
  let counting = 0;
  function limit(id: string, k: string) {
    count(`${rows.open(id, k).tenant}:${id}`);
  }
  function count(id: string, max = rowLimit) {
    const minute = Math.floor(Date.now() / 60_000);
    // keyed by addresses and wallets too, so it is emptied rather than left to grow
    if (minute !== counting) used.clear();
    counting = minute;
    const seen = used.get(id);
    if (!seen || seen.minute !== minute) used.set(id, { minute, count: 1 });
    else if (++seen.count > max) throw new RowError(429, "too many requests; try again in a minute");
  }

  // Orders the chain still knows about stay: signed ones, ones holding a deposit, and what has traded.
  async function deleteData(tenant: string) {
    const { rows: mine } = of(tenant);
    const kept: { id: string; why: string }[] = [];
    let removed = 0;
    for (const { id, status, ran } of mine.list() as { id: string; status: string; ran?: boolean }[]) {
      if (status === "filled" || ran) kept.push({ id, why: "it traded: a public record on chain" });
      else if (status === "signed" || status === "sent") kept.push({ id, why: "signed and live: cancel it from its page first" });
      else {
        try {
          await holdsDeposit(mine, id);
          mine.delete(id);
          removed++;
        } catch (e) {
          if ((e as RowError).status !== 409) throw e;
          kept.push({ id, why: (e as Error).message });
        }
      }
    }
    for (const table of ["watches", "fired", "drafts", "hedges", "policy", "connections", "events", "tokens", "sessions", "telegram"])
      store.prepare(`DELETE FROM ${table} WHERE tenant = ?`).run(tenant);
    settings.retire(tenant);
    if (stopOrders) {
      const done = stopOrders.clear(tenant);
      removed += done.removed;
      kept.push(...done.kept);
    }
    return { removed, kept };
  }

  // The signed-in wallet's SOL, for the site's header: read at most every 30 s a wallet, null if unknown.
  const balances = new Map<string, { until: number; value: Promise<number | null> }>();
  function balance(wallet: string) {
    const hit = balances.get(wallet);
    if (hit && hit.until > Date.now()) return hit.value;
    for (const [k, v] of balances) if (v.until <= Date.now()) balances.delete(k);
    const value = rpc
      ? rpc.getBalance(address(wallet), { commitment: "confirmed" }).send().then((r) => Number(r.value), () => (balances.delete(wallet), null))
      : Promise.resolve(null);
    balances.set(wallet, { until: Date.now() + 30_000, value });
    return value;
  }

  // A tenant's recent fills, public to whoever has the address: what traded and when, nothing else.
  const feedKey = (tenant: string) => createHmac("sha256", linkSecret).update(`fills-feed:${tenant || "self"}:${settings.read(tenant)?.feed ?? 0}`).digest("base64url");
  const feedState = (tenant: string) => {
    const on = settings.read(tenant)?.feedOn === true;
    return { on, url: on ? `${publicUrl}/v1/feed/${tenant || "self"}/${feedKey(tenant)}.json` : null };
  };
  function fillsFeed(segment: string, key: string) {
    const tenant = segment === "self" ? "" : segment;
    if (settings.read(tenant)?.feedOn !== true || !timingSafeEqual(sha(key), sha(feedKey(tenant)))) throw new RowError(404, "no such feed");
    const since = Date.now() - 7 * 86_400_000;
    const fills = (of(tenant).rows.list() as any[])
      .filter((r) => r.status === "filled" && r.fill && r.fill.time >= since)
      .sort((a, b) => b.fill.time - a.fill.time)
      .slice(0, 50)
      .map((r) => ({ id: r.id, market: r.market, side: r.side, units: r.fill.units, price: r.fill.price, time: r.fill.time, reduceOnly: r.reduceOnly }));
    return { asOf: Date.now(), fills };
  }

  async function exported(tenant: string, url: URL) {
    const what = url.searchParams.get("what") ?? "rows";
    const format = url.searchParams.get("format") ?? "json";
    if (!Object.hasOwn(COLUMNS, what) || (format !== "json" && format !== "csv")) throw new RowError(400, "what is rows, fills or positions; format is json or csv");
    const { rows: mine } = of(tenant);
    const all = mine.list() as any[];
    let records: Record<string, unknown>[];
    if (what === "rows") records = all;
    else if (what === "fills") records = all.filter((r) => r.fill).sort((a, b) => b.fill.time - a.fill.time).map((r) => ({ id: r.id, market: r.market, side: r.side, ...r.fill }));
    else {
      const stats = (await cached("/v1/markets/stats/latest", 2_000)).markets;
      const wallets = [...new Set(all.map((r) => r.wallet as string))];
      records = (await Promise.all(wallets.map((w) => testnetAccount(w, stats, mine)))).flatMap((a) => a.positions);
    }
    const columns = COLUMNS[what as keyof typeof COLUMNS];
    const only = records.map((r) => Object.fromEntries(columns.map((c) => [c, r[c] ?? null])));
    return format === "csv" ? new Csv(csv(columns, only)) : { [what]: only };
  }

  // What happened to the orders that traded or were bonded, newest first.
  async function receipts(tenant: string) {
    const { rows: mine } = of(tenant);
    const done = (mine.list() as any[]).filter((r) => r.fill || r.ran || r.duty);
    done.sort((a, b) => (b.fill?.time ?? b.notAfter) - (a.fill?.time ?? a.notAfter));
    return {
      receipts: await Promise.all(
        done.slice(0, 100).map(async (r) => {
          const full = mine.get(r.id)!;
          // only the chain can say whether a bond still pays; if it cannot be read, nothing is offered
          const unsettled = full.duty && full.signed && !["landed", "claimed", "cancelled", "released", "closed"].includes(full.duty.state ?? "open");
          const owed = unsettled && rpc ? await claimable(full).catch(() => false) : false;
          return {
            id: r.id, market: r.market, side: r.side, units: r.units, status: r.status, surface: r.surface, notAfter: r.notAfter,
            fill: r.fill,
            memo: `caltab:${r.id}`,
            tx: r.fill?.url ?? (r.account ? `https://explorer.solana.com/address/${r.account}?cluster=devnet` : null),
            duty: r.duty ? { state: r.duty.state ?? "open", payout: r.duty.payout, claimable: owed } : null,
            link: r.link,
            claimLink: owed ? r.link.replace("/r/", "/sign/") : null,
          };
        }),
      ),
    };
  }

  // what the dashboard shows first, in one answer
  function overview(tenant: string) {
    const { rows, watches } = of(tenant);
    const all = rows.list() as any[];
    const tally = (key: (r: any) => string) => all.reduce((n: Record<string, number>, r) => ((n[key(r)] = (n[key(r)] ?? 0) + 1), n), {});
    const brief = ({ id, market, side, units, limitPrice, notBefore, notAfter, status, mode, surface, link }: any) => ({ id, market, side, units, limitPrice, notBefore, notAfter, status, mode, surface, link });
    const watching = watches.list();
    return {
      asOf: Date.now(),
      rows: { total: all.length, byStatus: tally((r) => r.status), bySurface: tally((r) => r.surface ?? "unknown") },
      limits: rows.policy(),
      next: all.filter((r) => ["pending", "signed", "sent"].includes(r.status) && r.notAfter > Date.now()).sort((a, b) => a.notBefore - b.notBefore).slice(0, 5).map(brief),
      fills: all.filter((r) => r.fill).sort((a, b) => b.fill.time - a.fill.time).slice(0, 5).map((r) => ({ ...brief(r), fill: r.fill })),
      connections: docs.list(tenant).map(({ id, kind, status, note, lastTickAt, error }) => ({ id, kind, status, note, lastTickAt, error })),
      watches: { total: watching.length, paused: watching.filter((w) => w.paused).length },
    };
  }

  const terms = async () => {
    const [v, stats] = await Promise.all([venue(), cached("/v1/markets/stats/latest", 2_000)]);
    return [v, (m: string) => stats.markets.find((s: any) => s.symbol === m)?.mark_price] as const;
  };

  // What the AI connector may do for one tenant: reads, and drafts of its own, through the same paths as the dashboard.
  function mcpDeps(tenant: string): McpDeps {
    const ask = (method: string, path: string, body?: object, draft = false) =>
      route(method, new URL(path, "http://relay"), Readable.from(body === undefined ? [] : [JSON.stringify(body)]) as unknown as IncomingMessage, tenant, "owner", "ai", draft);
    const mine = () => of(tenant).rows;
    return {
      wallet: tenant,
      holdings: (network, fiat) => ask("GET", `/v1/holdings?wallet=${tenant}&network=${network}&fiat=${fiat}`),
      markets: async (names, network) => {
        // a devnet coin named by its mint is found in the whole list
        const all = network === "devnet" && names.some((n) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(n));
        return (await ask("GET", `/v1/state?network=${network}${all ? "" : `&markets=${names.map(encodeURIComponent).join(",")}`}`)).markets;
      },
      solUsd: () => price("So11111111111111111111111111111111111111112").catch(() => null),
      check: (mint, network) => ask("GET", `/v1/check?mint=${mint}&network=${network}`),
      // every order's terms, but a review link only for what the connector drafted itself
      rows: async () => mine().list(false).map((r: any) => (mine().get(r.id)?.own ? r : { ...r, link: undefined })),
      put: (id, body) => ask("PUT", `/v1/rows/${id}`, body, true),
      remove: (id) => ask("DELETE", `/v1/rows/${id}`),
      own: (id) => {
        const r = mine().get(id);
        return r?.own === true && r.status === "pending";
      },
      draftsToday: () => (mine().db.prepare("SELECT count(*) AS n FROM drafts WHERE tenant = ? AND at > ?").get(tenant, Date.now() - 86_400_000) as { n: number }).n,
      recordDraft: () => void mine().db.prepare("INSERT INTO drafts (at, tenant) VALUES (?, ?)").run(Date.now(), tenant),
    };
  }

  // `as`: the surface a session or a user's own token stands for; workers say theirs in the row.
  async function route(method: string, url: URL, req: IncomingMessage, tenant: string, role: Role, as?: "dashboard" | "excel" | "ai", draft = false) {
    const { rows, agentDrafts, watches, hedges, ics, quick } = of(tenant);
    const byAgent = role === "agent";
    if (byAgent && !agentMay(method, url.pathname)) throw new RowError(403, "not allowed for the agent token");
    // the hosted worker reads and keeps orders; limits and capability links are the owner's alone
    if (role === "worker" && !workerMay(method, url.pathname)) throw new RowError(403, "not allowed for the worker token");
    const surface = url.pathname.match(/^\/v1\/hedges\/([a-z]{1,16})$/);
    if (surface && method === "PUT") return hedges.put(surface[1], await json(req, 200_000));
    if (url.pathname === "/v1/policy" && method === "PUT") return rows.setPolicy(await json(req, 16_000));
    if (url.pathname === "/v1/telegram/code" && method === "POST") return chats.code(tenant);
    if (url.pathname === "/v1/telegram" && method === "DELETE") return chats.unlink(tenant);
    if (url.pathname === "/v1/feed" && method === "PUT") {
      settings.setFeed(tenant, await json(req));
      return feedState(tenant);
    }
    const watched = url.pathname.match(/^\/v1\/watches\/([0-9a-f]{12})(\/fired)?$/);
    if (watched) {
      const [, id, fired] = watched;
      if (fired && method === "POST") {
        const body = await json(req);
        return watches.fired(id, body, ...(await terms()));
      }
      if (!fired && method === "PUT") return watches.put(id, await json(req), byAgent ? "mcp" : "sheet");
      if (!fired && method === "DELETE") return watches.delete(id, byAgent ? "mcp" : "sheet");
    }
    async function putRow(id: string) {
      const body = await json(req);
      if (byAgent) return body?.hedge === undefined ? agentDrafts.put(id, body, ...(await terms())) : hedges.draft(id, body, ...(await terms()));
      // a pump.fun coin is priced by its pool and CoinGecko, so a coin row never waits on Phoenix
      const isCoin = body?.network === "mainnet" || pump?.markets.some((m) => m.symbol === body?.market);
      if (spotOnly && !isCoin) throw new RowError(400, "we only trade the coins listed here");
      const [v, stats] = isCoin ? [mainnetVenue(null), { markets: [] as any[] }] : await Promise.all([venue(), cached("/v1/markets/stats/latest", 2_000)]);
      const { surface: said, connection, ...order } = body ?? {};
      const surface = said ?? as; // a client may only name a surface of its own; the connector's is set here
      if (said !== undefined && !SURFACES.includes(said)) throw new RowError(400, `surface is one of ${SURFACES.join(", ")}`);
      // a connection since removed is simply not recorded
      const known = docs.list(tenant).some((c) => c.id === connection) ? (connection as string) : undefined;
      await holdsDeposit(rows, id, order);
      const SOL_MINT = "So11111111111111111111111111111111111111112";
      let coins = pump ? { venue: pump, solUsd: null as number | null } : undefined;
      if (order.network === "mainnet") {
        // a mainnet coin is named by its mint, read from the chain, and its price checked against CoinGecko
        if (!pumpMainnet) throw new RowError(409, "mainnet isn't open yet");
        if (order.mode !== "sign") throw new RowError(400, "on mainnet you sign each order in your wallet");
        if (typeof order.market !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(order.market)) throw new RowError(400, "name the coin by its address");
        const [coin, usd] = await Promise.all([resolveCoin(mainnetRpc, order.market).catch(() => null), price(order.market).catch(() => null)]);
        if (!coin) throw new RowError(400, "we can't find where this coin trades (no launch curve and no pool against SOL), so we can't place this order");
        if (!usd) throw new RowError(400, "we couldn't price this token, so we won't guess");
        if (typeof order.limitPrice !== "number" || Math.abs(order.limitPrice / usd - 1) > 0.1) throw new RowError(400, "CoinGecko's price is far from your limit, so we won't send this");
        coins = { venue: { ...pumpMainnet, markets: [coin] }, solUsd: null };
      }
      if (coins && coins.venue.markets.some((m) => m.symbol === order.market)) coins.solUsd = await price(SOL_MINT).catch(() => null);
      return rows.put(id, order, v, (m) => stats.markets.find((s: any) => s.symbol === m)?.mark_price, draft ? "agent" : undefined, draft, { surface, connection: known }, coins);
    }
    const row = url.pathname.match(/^\/v1\/rows\/([0-9a-f]{12})$/);
    if (row && method === "PUT") {
      try {
        return await putRow(row[1]);
      } catch (e) {
        const { status, message } = e as RowError;
        if (status && status < 500) logEvent(store, tenant, "refused", row[1], message);
        throw e;
      }
    }
    if (row && method === "DELETE") {
      if (byAgent && !rows.get(row[1])?.own) throw new RowError(403, "an agent can only remove its own drafts");
      await holdsDeposit(rows, row[1]);
      return rows.delete(row[1]);
    }
    const stop = url.pathname.match(/^\/v1\/stops\/([0-9a-f]{12})$/);
    if (stop && method === "PUT") {
      const body = await json(req);
      const said = body?.surface ?? as;
      if (said !== undefined && said !== as && !SURFACES.includes(said)) throw new RowError(400, `surface is one of ${SURFACES.join(", ")}`);
      return theStops().put(tenant === home ? "" : tenant, stop[1], body, said ?? null);
    }
    if (stop && method === "DELETE") return theStops().delete(tenant === home ? "" : tenant, stop[1]);
    if (method !== "GET") throw new RowError(405, "method not allowed");
    if (url.pathname === "/v1/stops") return theStops().list(tenant === home ? "" : tenant);
    if (url.pathname === "/v1/ics") return { url: ics.url, note: ics.note };
    if (url.pathname === "/v1/rows") return { rows: rows.list(byAgent) };
    if (url.pathname === "/v1/policy") return rows.policy();
    if (url.pathname === "/v1/settings") return settings.prefs(tenant);
    if (url.pathname === "/v1/hedges") return { hedges: hedges.list() };
    if (url.pathname === "/v1/overview") return overview(tenant);
    if (url.pathname === "/v1/bond") return bondTerms(tenant);
    if (url.pathname === "/v1/receipts") return receipts(tenant);
    if (url.pathname === "/v1/export") return exported(tenant, url);
    if (url.pathname === "/v1/feed") return feedState(tenant);
    if (url.pathname === "/v1/telegram") return chats.state(tenant);
    if (url.pathname === "/v1/markets/history") {
      const several = url.searchParams.get("markets")?.split(",") ?? null;
      const asked = several ?? [url.searchParams.get("market") ?? ""];
      const span = url.searchParams.get("span") ?? "2h";
      if (asked.length > 10 || !asked.every((m) => /^[A-Z0-9]{1,16}$/.test(m)) || (span !== "2h" && span !== "24h"))
        throw new RowError(400, "market is a symbol, or markets up to 10 of them, and span is 2h or 24h");
      const [timeframe, count] = span === "2h" ? (["1m", 120] as const) : (["5m", 288] as const);
      const points = async (market: string) => ((await cached(`/v1/candles/${market}?timeframe=${timeframe}&limit=${count}`, 30_000)) as any[]).map((c) => [c.time, c.markClose]);
      if (!several) return { market: asked[0], span, points: await points(asked[0]) };
      return { span, series: Object.fromEntries(await Promise.all(asked.map(async (m) => [m, await points(m)]))) };
    }
    if (url.pathname === "/v1/watches") return { watches: watches.list() };
    if (url.pathname === "/v1/watches/fired") return { fired: watches.since(Number(url.searchParams.get("since") ?? 0)) };
    if (url.pathname === "/v1/quick") return { url: quick.url, note: quick.note };
    const audited = url.pathname.match(/^\/v1\/rows\/([0-9a-f]{12})\/audit$/);
    if (audited) return audit(audited[1], rows);
    if (url.pathname === "/v1/check") {
      const mint = url.searchParams.get("mint") ?? "";
      const network = url.searchParams.get("network") ?? "devnet";
      if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) throw new RowError(400, "say which token, by its address");
      if (network !== "devnet" && network !== "mainnet") throw new RowError(400, "network is devnet or mainnet");
      return tokenCheck(mint, network);
    }
    if (url.pathname === "/v1/holdings") {
      const wallet = url.searchParams.get("wallet") ?? (as === "dashboard" ? tenant : null);
      if (!wallet || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(wallet)) throw new RowError(400, "say which wallet");
      const fiat = (url.searchParams.get("fiat") ?? "usd").toLowerCase();
      if (!/^[a-z]{3}$/.test(fiat)) throw new RowError(400, "currency is a 3-letter code, like EUR");
      const network = url.searchParams.get("network") ?? "devnet";
      if (network !== "devnet" && network !== "mainnet") throw new RowError(400, "network is devnet or mainnet");
      const reader = network === "mainnet" ? mainnetRpc : rpc;
      if (!reader) throw new RowError(409, "holdings need the relay's devnet connection");
      const names = Object.fromEntries(((network === "mainnet" ? pumpMainnet : pump)?.markets ?? []).map((m) => [m.mint, m.symbol]));
      return holdings(reader, wallet, fiat, network, (m) => poolPrice(reader, m), names).catch((e) => {
        throw new RowError(e.message.startsWith("we don't have a rate") ? 400 : 502, e.message.startsWith("we don't") ? e.message : "we couldn't value your holdings right now; try again in a minute");
      });
    }
    if (url.pathname === "/v1/state") {
      // the site's session already says who: its address need not travel in the URL
      const wallet = url.searchParams.get("wallet") ?? (as === "dashboard" ? tenant : null);
      if (wallet && !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(wallet)) throw new RowError(400, "bad wallet");
      const network = url.searchParams.get("network") ?? "mainnet";
      if (network !== "mainnet" && network !== "testnet" && network !== "devnet") throw new RowError(400, "network is mainnet or testnet");
      const symbols = url.searchParams.get("markets")?.split(",") ?? null;
      // pump.fun coins of this network, valued in USD by CoinGecko's SOL price; a mark is null while SOL cannot be priced
      const coins = network === "mainnet" ? pumpMainnet : pump;
      const coinRpc = network === "mainnet" ? mainnetRpc : rpc;
      // a mainnet coin named by its mint is looked up on the chain, whether or not it is listed (at most 10 at a time)
      const asked = network === "mainnet" ? (symbols ?? []).filter((m) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(m) && !coins?.markets.some((x) => x.symbol === m)).slice(0, 10) : [];
      const [list, stats, state, listed, named] = await Promise.all([
        // a coins-only relay asks Phoenix nothing: its markets are the coins and its account is empty
        spotOnly ? [] : cached("/v1/view/exchange/markets", 60_000),
        spotOnly ? { markets: [] } : cached("/v1/markets/stats/latest", 2_000),
        wallet && network === "mainnet" && !spotOnly ? cached(`/v1/trader/state/${wallet}`, 2_000) : null,
        coins && coinRpc ? price("So11111111111111111111111111111111111111112").then((solUsd) => pumpMarkets(coinRpc, coins, solUsd, Date.now(), symbols)).catch(() => ({})) : {},
        asked.length ? mintMarkets(mainnetRpc, asked, Date.now()).catch(() => ({})) : {},
      ]);
      return {
        asOf: Date.now(),
        network,
        markets: { ...markets(list, stats.markets, symbols, Date.now()), ...listed, ...named },
        account: state ? account(state, list, stats.markets) : wallet && network === "testnet" && !spotOnly ? await testnetAccount(wallet, stats.markets, rows) : null,
      };
    }
    const book = url.pathname.match(/^\/v1\/book\/([A-Za-z0-9]{1,16})$/);
    if (book) {
      if (spotOnly) throw new RowError(404, "there is no order book: a coin trades against its pool");
      const { symbol, slot, bids, asks } = await cached(`/v1/view/orderbook/${book[1]}`, 2_000);
      return { asOf: Date.now(), market: symbol, slot, bids, asks };
    }
    const pm = url.pathname.match(/^\/v1\/pm\/([A-Za-z0-9_-]{1,64})$/);
    if (pm) return odds(pm[1]);
    throw new RowError(404, "not found");
  }

  const server = createServer(async (req, res) => {
    // for every answer, pages included until they set their own: load nothing, be framed by nothing
    res.setHeader("content-security-policy", "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    res.setHeader("x-frame-options", "DENY");
    const reply = (status: number, type: string, body: string | Buffer) => {
      res.writeHead(status, { "content-type": type, "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff", "strict-transport-security": "max-age=31536000" });
      res.end(body);
    };
    const send = (status: number, body: unknown) =>
      body instanceof Csv ? reply(status, "text/csv; charset=utf-8", body.text) : reply(status, "application/json", JSON.stringify(body));
    try {
      const url = new URL(req.url ?? "/", "http://relay");
      // the proxy's word on the address counts only with its secret; otherwise Cloud Run's own entry
      const caller = () => {
        const given = String(req.headers["x-caltab-proxy"] ?? "");
        if (proxySecret && timingSafeEqual(sha(given), sha(proxySecret))) return String(req.headers["x-client-ip"] ?? "");
        return String(req.headers["x-forwarded-for"] ?? "").split(",").at(-1)!.trim() || (req.socket.remoteAddress ?? "");
      };
      // one address cannot take the whole relay; the operator's own services are not counted
      const bearer = sha(req.headers.authorization ?? "");
      if (url.pathname !== "/health" && ![want, wantAgent, wantWorker, wantMcp].some((t) => t !== null && timingSafeEqual(bearer, t))) count(`all:${caller()}`, ipLimit);
      if (url.pathname === "/inter.woff2") return reply(200, "font/woff2", FONT);
      const open = url.pathname.match(/^\/(r|pay|signed|sign)\/([0-9a-f]{12})(\/step)?$/);
      if (addinOrigin && url.pathname.startsWith("/v1/")) {
        res.setHeader("vary", "Origin");
        // set before anything can fail, so the add-in can read errors too
        if (req.headers.origin === addinOrigin) {
          res.setHeader("access-control-allow-origin", addinOrigin);
          res.setHeader("access-control-allow-headers", "authorization, content-type");
          res.setHeader("access-control-allow-methods", "GET, PUT, DELETE, OPTIONS");
        }
        // a preflight carries no token
        if (req.method === "OPTIONS") return reply(204, "text/plain", "");
      }
      const followed = url.pathname.match(/^\/v1\/feed\/([1-9A-HJ-NP-Za-km-z]{32,44}|self)\/([A-Za-z0-9_-]{43})\.json$/);
      if (followed && req.method === "GET") {
        count(`feed:${caller()}`, 60);
        return send(200, fillsFeed(followed[1], followed[2]));
      }
      if (url.pathname === "/health") return send(200, { ok: true, network: "devnet", signing: Boolean((testVenue || pump) && rpc) });
      if (url.pathname === "/sign.js" || url.pathname === "/quick.js" || url.pathname === "/stop.js") return reply(200, "text/javascript; charset=utf-8", readFileSync(new URL(`../public${url.pathname}`, import.meta.url), "utf8"));
      if (url.pathname === "/icon.svg") return reply(200, "image/svg+xml", ICON);
      const feed = url.pathname.match(/^\/v1\/ics\/(?:([1-9A-HJ-NP-Za-km-z]{32,44})\/)?([A-Za-z0-9_-]{1,64})\.ics$/);
      if (feed && (req.method === "GET" || req.method === "HEAD")) return reply(200, "text/calendar; charset=utf-8", of(named(feed[1] ?? null)).ics.read(feed[2]));
      const quickPath = url.pathname.match(/^\/quick(\/rows|\/tap\/([0-9a-f]{12}))?$/);
      if (quickPath) {
        const k = url.searchParams.get("k") ?? "";
        const [, what, id] = quickPath;
        const { quick } = of(named(url.searchParams.get("t")));
        if (id) {
          if (req.method !== "POST") throw new RowError(405, "method not allowed");
          quick.check(k);
          count(`tap:${url.searchParams.get("t") ?? ""}:${id}`);
          return send(200, await quick.tap(k, id, testVenue ? rpc : null));
        }
        quick.check(k);
        if (what) {
          const stats = await cached("/v1/markets/stats/latest", 2_000);
          return send(200, { rows: quick.list(k, (m) => stats.markets.find((s: any) => s.symbol === m)?.mark_price) });
        }
        res.setHeader("content-security-policy", "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; font-src 'self'; img-src data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
        res.setHeader("x-frame-options", "DENY");
        return reply(200, "text/html; charset=utf-8", quickShell);
      }
      const stopAt = url.pathname.match(/^\/stop\/([0-9a-f]{12})(\/state|\/tx|\/send)?$/);
      if (stopAt) {
        const [, id, what] = stopAt;
        const mine = theStops();
        const s = mine.open(id, url.searchParams.get("k") ?? "");
        // the state is read once a second at most, however many pages ask; what goes to the chain is counted apart
        count(`stop:${what === "/state" ? "state:" : ""}${s.tenant}:${id}`, what === "/state" ? 600 : rowLimit);
        if (what === "/tx" || what === "/send") {
          if (req.method !== "POST") throw new RowError(405, "method not allowed");
          const body = await json(req);
          return send(200, await (what === "/tx" ? mine.tx(s, body) : mine.send(s, body)));
        }
        if (req.method !== "GET") throw new RowError(405, "method not allowed");
        const state = await mine.state(s);
        if (what) return send(200, state);
        res.setHeader("content-security-policy", "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; font-src 'self'; img-src data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
        return reply(200, "text/html; charset=utf-8", stopPage(state));
      }
      if (open) {
        const [, kind, id, step] = open;
        const k = url.searchParams.get("k") ?? "";
        if (step && kind !== "sign") throw new RowError(404, "not found");
        if (req.method !== "OPTIONS") limit(id, k);
        if (step) return send(200, await nextStep(id, k));
        if (kind === "sign") {
          if (req.method === "POST") return send(200, await submit(id, k, req));
          const row = rows.open(id, k);
          if (!(testVenue || pump) || !rpc) throw new RowError(409, "nothing to sign here");
          res.setHeader("content-security-policy", "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; font-src 'self'; img-src data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
          res.setHeader("x-frame-options", "DENY");
          return reply(200, "text/html; charset=utf-8", signShell);
        }
        if (kind === "signed") return send(200, await accept(id, k, req.method ?? "GET", req));
        if (kind === "pay") {
          // wallets call this from their own origin
          res.setHeader("access-control-allow-origin", "*");
          res.setHeader("access-control-allow-headers", "content-type, accept-encoding");
          res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
          if (req.method === "OPTIONS") return reply(204, "text/plain", "");
          return send(200, await pay(id, k, req.method ?? "GET", req));
        }
        const { row, view, problems, closed, coin } = await prepare(id, k);
        const link = closed ? null : `solana:${encodeURIComponent(`${publicUrl}/pay/${id}?k=${k}`)}`;
        const signUrl = (testVenue || pump) && rpc && (row.mode === "sign" ? !closed || Date.now() / 1000 >= row.notAfter + 60 : true) ? `${publicUrl}/sign/${id}?k=${k}` : null;
        res.setHeader("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; font-src 'self'; img-src data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
        res.setHeader("x-frame-options", "DENY");
        // a pump.fun coin gets plain words: what you give, what you get (about), the worst case, the fee, the expiry
        const est = coin && rpc ? await expected(rpc, view.mint, row.side, scale(row.units, 6)!).catch(() => null) : null;
        // advice before a buy only; if the check fails the order can still be signed
        const advice = coin && row.side === "buy" ? await tokenCheck(view.mint, "devnet").catch(() => "failed" as const) : null;
        // every SOL amount on a coin's page has its dollars beside it; with no SOL price it shows the SOL alone
        const solUsd = coin ? await price("So11111111111111111111111111111111111111112").catch(() => null) : null;
        return reply(200, "text/html; charset=utf-8", await page(row, view, problems, link, closed, signUrl, coin ? pumpLines(view, est, view.market, solUsd) : null, advice, solUsd));
      }
      const given = sha(req.headers.authorization ?? "");
      const is = (want: Buffer | null) => want !== null && timingSafeEqual(given, want);
      const method = req.method ?? "GET";
      // a hosted tenant's own allowance, the hosted worker's apart from the rest; the home tenant is the operator's
      const busy = (who: string, by = "tenant") => {
        if (who !== home) count(`${by}:${who}`, 300);
      };
      // a browser sends the cookie by itself, so a change must also come from the site's own pages
      const fromSite = () => {
        if (method !== "GET" && req.headers.origin !== users!.site) throw new RowError(403, "not from the site");
      };
      if (users && url.pathname.startsWith("/v1/auth/")) {
        fromSite();
        count(`ip:${caller()}`, 20);
        if (method !== "POST") throw new RowError(405, "method not allowed");
        const body = await json(req);
        if (url.pathname === "/v1/auth/challenge") return send(200, users.challenge(body?.wallet));
        if (url.pathname === "/v1/auth/verify") {
          const { wallet, cookie } = users.signIn(body?.ticket, body?.signature);
          settings.join(wallet, caller());
          res.setHeader("set-cookie", cookie);
          return send(200, { wallet });
        }
        if (url.pathname === "/v1/auth/logout") {
          res.setHeader("set-cookie", users.signOut(req.headers.cookie, body?.everywhere === true).cookie);
          return send(200, { ok: true });
        }
        throw new RowError(404, "not found");
      }
      // the AI connector: a user's own token, in the header or in the address for clients that cannot set one
      const mcpAt = url.pathname.match(/^\/mcp(?:\/(ct_[A-Za-z0-9_-]{43}))?$/);
      if (mcpAt) {
        if (method !== "POST") {
          res.setHeader("allow", "POST");
          throw new RowError(405, "the connector takes POST");
        }
        const who = users?.tokenTenant(mcpAt[1] ? `Bearer ${mcpAt[1]}` : req.headers.authorization);
        if (!who) throw new RowError(401, "unauthorized");
        busy(who, "mcp");
        const body = await json(req, 16_000);
        const deps = mcpDeps(who);
        const out = Array.isArray(body) ? (await Promise.all(body.slice(0, 10).map((m) => mcpHandle(deps, m)))).filter(Boolean) : await mcpHandle(deps, body);
        if (!out || (Array.isArray(out) && !out.length)) {
          res.writeHead(202);
          return res.end();
        }
        return send(200, out);
      }
      const signedIn = users && !req.headers.authorization ? users.session(req.headers.cookie) : null;
      if (signedIn) {
        fromSite();
        // what only a person at the site may do: who they are, and the tokens that act for them
        busy(signedIn);
        if (url.pathname === "/v1/me" && method === "GET") return send(200, { wallet: signedIn, balanceLamports: await balance(signedIn) });
        if (url.pathname === "/v1/me" && method === "DELETE") {
          const done = await deleteData(signedIn);
          res.setHeader("set-cookie", users!.signOut(req.headers.cookie, true).cookie);
          return send(200, done);
        }
        if (url.pathname === "/v1/settings" && method === "PUT") return send(200, settings.setPrefs(signedIn, await json(req)));
        if (url.pathname === "/v1/mcp" && method === "GET") return send(200, { url: mcpUrl || null });
        if (url.pathname === "/v1/events" && method === "GET") return send(200, { events: events(store, signedIn) });
        if (url.pathname === "/v1/agent" && method === "GET") return send(200, { agent: settings.read(signedIn)?.agent ?? {} });
        if (url.pathname === "/v1/agent" && method === "PUT") return send(200, settings.setAgent(signedIn, await json(req)));
        if (url.pathname === "/v1/links/rotate" && method === "POST") return send(200, settings.rotate(signedIn, (await json(req))?.which));
        if (url.pathname === "/v1/connections" && method === "GET") return send(200, { connections: docs.list(signedIn) });
        if (url.pathname === "/v1/connections" && method === "POST") return send(200, docs.add(signedIn, await json(req)));
        const doc = url.pathname.match(/^\/v1\/connections\/([0-9a-f]{12})$/);
        if (doc && method === "DELETE") return send(200, docs.remove(signedIn, doc[1]));
        if (url.pathname === "/v1/tokens" && method === "GET") return send(200, { tokens: users!.tokens(signedIn) });
        if (url.pathname === "/v1/tokens" && method === "POST") return send(200, users!.makeToken(signedIn, (await json(req))?.label));
        const token = url.pathname.match(/^\/v1\/tokens\/([0-9a-f]{12})$/);
        if (token && method === "DELETE") return send(200, users!.removeToken(signedIn, token[1]));
        return send(200, await route(method, url, req, signedIn, "owner", "dashboard"));
      }
      const theirs = users?.tokenTenant(req.headers.authorization);
      // a user's own client has the worker's reach: orders and watches, never the limits
      if (theirs) {
        busy(theirs);
        return send(200, await route(method, url, req, theirs, "worker", "excel"));
      }
      const role: Role | null = is(want) ? "owner" : is(wantAgent) || is(wantMcp) ? "agent" : is(wantWorker) ? "worker" : null;
      if (!role) throw new RowError(401, "unauthorized");
      // the one call made for no tenant in particular: what there is to serve
      if (is(wantWorker) && !req.headers["x-tenant"] && url.pathname === "/v1/connections" && method === "GET") return send(200, { connections: docs.forWorker() });
      let tenant = home;
      if (is(wantWorker) || is(wantMcp)) {
        tenant = String(req.headers["x-tenant"] ?? "");
        if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(tenant)) throw new RowError(400, "x-tenant names the wallet to act for");
        // on a hosted relay only wallets that have signed in exist
        if (users && tenant !== home && !settings.read(tenant)) throw new RowError(403, "this wallet has not signed in on the site");
        busy(tenant, is(wantWorker) ? "worker" : "tenant");
        if (is(wantMcp)) {
          const current = String(settings.read(tenant)?.mcp ?? 0);
          if (url.pathname === "/v1/mcp-version" && method === "GET") return send(200, { version: current });
          if (String(req.headers["x-mcp-version"] ?? "0") !== current) throw new RowError(401, "this AI sign-in was revoked");
        }
        const doc = is(wantWorker) && url.pathname.match(/^\/v1\/connections\/([0-9a-f]{12})$/);
        if (doc && method === "PUT") return send(200, docs.report(tenant, doc[1], await json(req)));
      }
      send(200, await route(method, url, req, tenant, role));
    } catch (e) {
      const err = e as RowError;
      if (!err.status) console.error(err.message);
      const text = err.status ? err.message : "upstream error";
      // Solana Pay wallets show "message"
      send(err.status ?? 502, { error: text, message: text });
    }
  });
  const notify = () => chats.notify((tenant) => of(tenant).rows.list() as Order[]);
  return Object.assign(server, { rows, stops: stopOrders, telegram: { receive: chats.receive, notify } });
}

async function json(req: IncomingMessage, max = 4096) {
  let text = "";
  for await (const chunk of req) {
    text += chunk;
    if (text.length > max) throw new RowError(400, "body too large");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new RowError(400, "body is not JSON");
  }
}

async function phoenix(path: string) {
  const res = await fetch(PHOENIX + path, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new RowError([404, 429].includes(res.status) ? res.status : 502, `phoenix ${res.status}`);
  return res.json();
}

if (import.meta.main) {
  const port = Number(process.env.PORT || 8787);
  const dir = process.env.DATA_DIR || "data";
  mkdirSync(dir, { recursive: true });
  const { http, ws } = endpoints(process.env);
  const rpc = patientRpc(http);
  const venue: Venue | null = process.env.VENUE_FILE ? JSON.parse(readFileSync(process.env.VENUE_FILE, "utf8")) : null;
  const pumpFile: PumpVenue | null = process.env.PUMP_FILE ? JSON.parse(readFileSync(process.env.PUMP_FILE, "utf8")) : null;
  const pumpMainnetFile: PumpVenue | null = process.env.PUMP_MAINNET_FILE ? JSON.parse(readFileSync(process.env.PUMP_MAINNET_FILE, "utf8")) : null;
  const linkSecret = process.env.LINK_SECRET ?? "";
  if (linkSecret.length < 32 || linkSecret === process.env.RELAY_TOKEN) throw new Error("LINK_SECRET must be at least 32 characters and differ from RELAY_TOKEN");
  const agent: Agent | null = process.env.RELAY_AGENT_TOKEN
    ? {
        token: process.env.RELAY_AGENT_TOKEN,
        wallet: process.env.AGENT_WALLET ?? "",
        maxNotionalUsd: Number(process.env.AGENT_MAX_NOTIONAL_USD || 1000),
        draftsPerDay: Number(process.env.AGENT_DRAFTS_PER_DAY || 20),
        markets: process.env.AGENT_MARKETS?.split(",") ?? null,
      }
    : null;
  const { KEEPER_URL, KEEPER_TOKEN, KEEPER_ADDRESS, DUTY_PROGRAM } = process.env;
  const bonded: Bonded | null = KEEPER_URL && KEEPER_TOKEN && KEEPER_ADDRESS && DUTY_PROGRAM && venue
    ? {
        program: DUTY_PROGRAM,
        venue: venue.exchange.programId,
        keeper: KEEPER_ADDRESS,
        payout: process.env.KEEPER_PAYOUT_LAMPORTS || "20000000",
        // K_SERVICE is set by Cloud Run
        // the keeper's own check by identity is for Cloud Run's https address; a keeper next to the relay on one network has only the token
        ask: keeperClient(KEEPER_URL, KEEPER_TOKEN, Boolean(process.env.K_SERVICE) && KEEPER_URL.startsWith("https://")),
      }
    : null;
  const stopFeeKey = process.env.STOP_FEE_KEY_FILE ? await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(process.env.STOP_FEE_KEY_FILE, "utf8")))) : null;
  const server = relay(process.env.RELAY_TOKEN ?? "", phoenix, {
    stops: process.env.STOPS_FILE ? JSON.parse(readFileSync(process.env.STOPS_FILE, "utf8")) : null,
    stopFeeKey,
    agent,
    bonded,
    linkSecret,
    testVenue: venue,
    // no venue file means no Phoenix: this is a coins-only relay
    spotOnly: !venue,
    pump: pumpFile,
    pumpMainnet: pumpMainnetFile,
    builder: process.env.PHOENIX_BUILDER_CODE || "",
    addinOrigin: process.env.ADDIN_ORIGIN || "",
    icsFeedVersion: process.env.ICS_FEED_VERSION || "1",
    quickKeyVersion: process.env.QUICK_KEY_VERSION || "1",
    blockhash: async () => (await rpc.getLatestBlockhash().send()).value,
    rpc,
    db: `${dir}/rows.db`,
    home: process.env.HOME_TENANT || "",
    site: process.env.SITE_ORIGIN || "",
    tenantCap: Number(process.env.TENANT_CAP || 200),
    proxySecret: process.env.PROXY_SECRET || "",
    mcpUrl: process.env.MCP_URL || "",
    bot: { token: process.env.TELEGRAM_BOT_TOKEN || "", name: process.env.TELEGRAM_BOT_NAME || "", request: fetch },
    workerToken: process.env.WORKER_SERVICE_TOKEN || "",
    mcpToken: process.env.MCP_SERVICE_TOKEN || "",
    bondedTenants: process.env.BONDED_TENANTS?.split(",").filter(Boolean) ?? [],
    maxBondsPerWallet: Number(process.env.KEEPER_MAX_PER_WALLET || 0),
    publicUrl: process.env.PUBLIC_URL || `http://localhost:${port}`,
    bandPct: Number(process.env.ROW_BAND_PCT || 2),
  });
  server.listen(port, () => console.log(`relay on :${port}`));
  if (process.env.TELEGRAM_BOT_TOKEN) {
    const every = async (work: () => Promise<unknown>, wait: number) => {
      for (;;) {
        // a failed pass must not end the loop, and a failing request must not spin it
        const fine = await work().catch((e: Error) => (console.error(`telegram: ${e.name}`), false));
        await new Promise((done) => setTimeout(done, fine === false ? 30_000 : wait));
      }
    };
    void every(() => server.telegram.receive(), 0);
    void every(() => server.telegram.notify(), 20_000);
  }
  if (server.stops) {
    const watchStops = async () => {
      for (;;) {
        await server.stops!.watch().catch((e: Error) => console.error(`stops: ${e.name}`));
        await new Promise((done) => setTimeout(done, 1_000));
      }
    };
    void watchStops();
  }
  // This process, not the sheet, decides when orders go out.
  // WATCH_RPC_URL gives the watcher an RPC of its own, apart from the one the public pages use.
  // coins only: the watcher reads coin fills on the timer, with no socket (there is no Phoenix program to listen to)
  if (venue || pumpFile) run(server.rows, process.env.WATCH_RPC_URL ? patientRpc(process.env.WATCH_RPC_URL) : rpc, venue ? { ...venue, pump: pumpFile ?? undefined } : mainnetVenue(pumpFile), venue ? ws : "", bonded, pumpMainnetFile ? { rpc: patientRpc(process.env.MAINNET_RPC_URL || "https://api.mainnet-beta.solana.com"), venue: mainnetVenue(pumpMainnetFile) } : null);
}
