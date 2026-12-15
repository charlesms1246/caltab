// Turns a sheet row into the one transaction the wallet is asked to sign, and checks bytes against it.
import {
  buildMarketOrderPacketFromMarketParams,
  buildPlaceMarketOrderIx,
  flight,
  getPhoenixTraderAddress,
  OrderFlags,
  resolvePhoenixInstructionAddresses,
  Side,
} from "@ellipsis-labs/rise";
import {
  address,
  compileTransaction,
  createNoopSigner,
  getBase64EncodedWireTransaction,
  getCompiledTransactionMessageDecoder,
  getPublicKeyFromAddress,
  verifySignature,
  type SignatureBytes,
  type Instruction,
} from "@solana/kit";
import { isPump, pumpOrder, type PumpVenue } from "./pump.ts";
import { priceGuard } from "./pyth.ts";
import { onceInstruction } from "./once.ts";
import { guardedMessage, type Lifetime } from "./tx.ts";

export type Row = {
  id: string;
  wallet: string;
  market: string;
  side: "buy" | "sell";
  units: string; // base units, as typed
  limit: string; // USD
  notBefore: number; // Unix seconds
  notAfter: number;
  reduceOnly: boolean;
  // pump.fun rows: the worst SOL per token, all-in, frozen once from the USD limit
  limitSol?: string;
  // refuse to run while Pyth's price is far from the limit
  pyth?: boolean;
};

// The shape of Phoenix's exchange snapshot; a test venue serves the same one.
export type Venue = {
  exchange: {
    programId: string;
    globalConfig: string;
    logAuthority?: string;
    perpAssetMap: string;
    globalTraderIndex: string[];
    activeTraderBuffer: string[];
  };
  // pump.fun coins this relay also lists; fill reading looks here for those rows
  pump?: PumpVenue;
  // Flight builder authority: orders are routed through Flight, which charges the builder fee.
  builder?: string;
  markets: {
    symbol: string;
    marketPubkey: string;
    splinePubkey: string;
    tickSize: number;
    baseLotsDecimals: number;
    marketStatus: string;
  }[];
};

const DECIMAL = /^\d{1,12}(\.\d{1,12})?$/;

// Returns why the row cannot become an order, or null.
export function invalid(
  row: Row,
  venue: Venue,
  { mark, now, cap, bandPct }: { mark: number; now: number; cap?: number; bandPct: number },
): string | null {
  const market = venue.markets.find((m) => m.symbol === row.market);
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(row.id)) return "bad row id";
  if (!market) return `unknown market ${row.market}`;
  if (market.marketStatus !== "active") return `market ${row.market} is ${market.marketStatus}`;
  if (row.side !== "buy" && row.side !== "sell") return "side must be buy or sell";
  if (!DECIMAL.test(row.units) || !(Number(row.units) > 0)) return "units must be a positive number";
  const lots = Number(row.units) * 10 ** market.baseLotsDecimals;
  if (Math.abs(lots - Math.round(lots)) > 1e-6 || Math.round(lots) < 1)
    return `units step for ${row.market} is ${10 ** -market.baseLotsDecimals}`;
  if (cap !== undefined && Number(row.units) > cap) return `units above the row cap ${cap}`;
  if (!DECIMAL.test(row.limit) || !(Number(row.limit) > 0)) return "limit must be a positive price";
  if (!(mark > 0)) return "no mark price";
  if (Math.abs(Number(row.limit) / mark - 1) * 100 > bandPct) return `limit is more than ${bandPct}% from the mark ${mark}`;
  if (!Number.isInteger(row.notBefore) || !Number.isInteger(row.notAfter)) return "window times must be whole seconds";
  if (row.notAfter - row.notBefore < 300) return "window must be at least 300 s";
  if (row.notAfter <= now) return "window is over";
  return null;
}

// allowNoFill: the order may fill nothing and still succeed, which a bonded order needs.
export async function orderInstruction(row: Row, venue: Venue, allowNoFill = false): Promise<Instruction> {
  const market = venue.markets.find((m) => m.symbol === row.market);
  if (!market) throw new Error(`unknown market ${row.market}`);
  const x = venue.exchange;
  const programAddress = address(x.programId);
  const orderPacket = buildMarketOrderPacketFromMarketParams(
    {
      side: row.side === "buy" ? Side.Bid : Side.Ask,
      baseUnits: row.units,
      priceLimitUsd: row.limit,
      orderFlags: row.reduceOnly ? OrderFlags.ReduceOnly : OrderFlags.None,
      ...(allowNoFill && { minBaseUnitsToFill: 0, minQuoteLotsToFill: 0n as never }),
    },
    market,
  );
  const order = buildPlaceMarketOrderIx({
    ...resolvePhoenixInstructionAddresses(),
    programAddress,
    ...(x.logAuthority && { logAuthority: address(x.logAuthority) }),
    globalConfiguration: x.globalConfig,
    trader: row.wallet,
    traderAccount: await getPhoenixTraderAddress(row.wallet as never, 0, 0, programAddress as never),
    perpAssetMap: x.perpAssetMap,
    orderbook: market.marketPubkey,
    splineCollection: market.splinePubkey,
    activeTraderBuffer: x.activeTraderBuffer,
    globalTraderIndex: x.globalTraderIndex,
    orderPacket,
  } as never) as unknown as Instruction;
  if (!venue.builder) return order;
  const builder = address(venue.builder);
  return flight.wrapInstructionWithFlight({
    phoenixInstruction: order as never,
    signer: row.wallet as never,
    phoenixProgramAddress: programAddress as never,
    flight: { builderAuthority: builder as never },
    resolveFeeCollectorTraderAddress: (pda: number, sub: number) => getPhoenixTraderAddress(builder as never, pda, sub, programAddress as never),
  } as never) as unknown as Promise<Instruction>;
}

// The unsigned transaction for a row. Same inputs give the same bytes.
export async function buildTransaction(row: Row, venue: Venue | PumpVenue, lifetime: Lifetime) {
  return compileTransaction(
    guardedMessage({
      owner: createNoopSigner(address(row.wallet)),
      lifetime,
      notBefore: BigInt(row.notBefore),
      notAfter: BigInt(row.notAfter),
      // without a durable nonce, only the account makes the row run once
      order: [...("nonce" in lifetime ? [] : [await onceInstruction(row.wallet, row.id)]), ...(isPump(venue) ? await pumpOrder(row, venue) : [...(row.pyth ? [priceGuard(row)] : []), await orderInstruction(row, venue)])],
      memo: `caltab:${row.id}`,
    }),
  );
}

export const wire = getBase64EncodedWireTransaction;

// True only if the message in these wire bytes is exactly the one this row produces.
// Anything else, including an instruction a wallet added, is refused.
export async function matchesRow(base64: string, row: Row, venue: Venue | PumpVenue, lifetime: Lifetime) {
  const bytes = Buffer.from(base64, "base64");
  const message = Buffer.from((await buildTransaction(row, venue, lifetime)).messageBytes);
  // one signature: count byte, 64 signature bytes, then the message
  return bytes[0] === 1 && bytes.subarray(65).equals(message);
}

// True if these wire bytes are this message with the wallet's own valid signature.
export async function signedBy(base64: string, messageBytes: ArrayLike<number>, wallet: string) {
  const bytes = Buffer.from(base64, "base64");
  if (bytes[0] !== 1 || !bytes.subarray(65).equals(Buffer.from(messageBytes as Uint8Array))) return false;
  const key = await getPublicKeyFromAddress(address(wallet));
  return verifySignature(key, bytes.subarray(1, 65) as Uint8Array as SignatureBytes, bytes.subarray(65));
}

// What the relay may store: this row's message, signed by the row's wallet.
export const signedForRow = async (base64: string, row: Row, venue: Venue | PumpVenue, lifetime: Lifetime) =>
  signedBy(base64, (await buildTransaction(row, venue, lifetime)).messageBytes, row.wallet);

const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111";
type Compiled = ReturnType<ReturnType<typeof getCompiledTransactionMessageDecoder>["decode"]>;

// An instruction as addresses and bytes, so two messages can be compared whatever their account tables look like.
const readable = (m: Compiled) =>
  m.instructions.map((ix) => ({
    program: m.staticAccounts[ix.programAddressIndex] as string,
    accounts: (ix.accountIndices ?? []).map((i) => m.staticAccounts[i] as string),
    data: Buffer.from(ix.data ?? []).toString("hex"),
  }));
const rolesOf = (m: Compiled) => {
  const { numSignerAccounts, numReadonlySignerAccounts, numReadonlyNonSignerAccounts } = m.header;
  const n = m.staticAccounts.length;
  return new Map(m.staticAccounts.map((a, i) => [a as string, `${i < numSignerAccounts ? "s" : "n"}${i < numSignerAccounts ? i < numSignerAccounts - numReadonlySignerAccounts : i < n - numReadonlyNonSignerAccounts ? "w" : "r"}`]));
};

/**
 * True if `signed` is exactly `expected`, or `expected` plus the compute-budget instructions a wallet adds for its
 * priority fee (set limit, set price): every one of our instructions and accounts is unchanged and in order, and nothing
 * else is added. Both messages are given as bytes.
 */
export function sameWithBudget(signed: Uint8Array, expected: Uint8Array) {
  if (Buffer.from(signed).equals(Buffer.from(expected))) return true;
  const decode = getCompiledTransactionMessageDecoder().decode;
  let a: Compiled, b: Compiled;
  try {
    a = decode(signed);
    b = decode(expected);
  } catch {
    return false;
  }
  if (a.version !== b.version || a.lifetimeToken !== b.lifetimeToken || a.staticAccounts[0] !== b.staticAccounts[0]) return false;
  if ((a.addressTableLookups?.length ?? 0) || (b.addressTableLookups?.length ?? 0)) return false;
  // only set-limit (2) and set-price (3) of the compute-budget program may be extra
  const ours = readable(a).filter((ix) => !(ix.program === COMPUTE_BUDGET && ["02", "03"].includes(ix.data.slice(0, 2))));
  const want = readable(b);
  if (ours.length !== want.length || ours.some((ix, i) => JSON.stringify(ix) !== JSON.stringify(want[i]))) return false;
  // every account our instructions use keeps its role: signer or not, writable or not
  const ra = rolesOf(a);
  const rb = rolesOf(b);
  return want.every((ix) => [ix.program, ...ix.accounts].every((acc) => ra.get(acc) === rb.get(acc)));
}

/** True if these wire bytes carry the wallet's valid signature over `expected`, with at most a wallet's own compute-budget instructions added. */
export async function signedWithBudget(base64: string, expected: ArrayLike<number>, wallet: string) {
  const bytes = Buffer.from(base64, "base64");
  if (bytes[0] !== 1) return false;
  const message = bytes.subarray(65);
  if (!sameWithBudget(message, Buffer.from(expected as Uint8Array))) return false;
  const key = await getPublicKeyFromAddress(address(wallet));
  return verifySignature(key, bytes.subarray(1, 65) as Uint8Array as SignatureBytes, message);
}
