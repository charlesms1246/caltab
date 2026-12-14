// pump.fun on devnet: buy and sell instructions for the bonding curve, and a reader for a coin's price.
// Instructions are built by hand from the program's published layout, so no SDK is needed.
// A row's units are tokens (6 decimals); limitSol is the all-in worst SOL per token, fee included.
import { AccountRole, address, getAddressEncoder, getProgramDerivedAddress, type Address, type Instruction } from "@solana/kit";
import type { Row } from "./order.ts";

export type PumpMarket = { symbol: string; mint: string; program: string; pool: string; tokenProgram: string; creator: string };
// feeRecipient and buyback come from the program's global account; the relay reads them once into the venue file.
export type PumpVenue = { feeRecipient: string; buyback: string; markets: PumpMarket[] };
export const isPump = (v: object): v is PumpVenue => "feeRecipient" in v;

export const CURVE = address("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
export const AMM = address("pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA");
export const GLOBAL = address("4wTV1YmiEkRvAtNtsSGPtUrqRYQMe5SKy2uB4Jjaxnjf");
const FEE_PROGRAM = address("pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ");
const ATA = address("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const SYSTEM = address("11111111111111111111111111111111");
const FEE_CONFIG_SEED = Uint8Array.from([1, 86, 224, 246, 147, 102, 90, 207, 68, 219, 21, 104, 191, 23, 91, 170, 81, 137, 203, 151, 245, 210, 255, 59, 101, 93, 43, 182, 253, 109, 24, 176]);
const BUY = Buffer.from("66063d1201daebea", "hex");
const SELL = Buffer.from("33e685a4017f83ad", "hex");
const enc = getAddressEncoder();
const text = (s: string) => Buffer.from(s);

const pda = async (programAddress: Address, seeds: (string | Uint8Array)[]) =>
  (await getProgramDerivedAddress({ programAddress, seeds: seeds.map((s) => (typeof s === "string" ? text(s) : s)) }))[0];
export const bondingCurve = (mint: string) => pda(CURVE, ["bonding-curve", enc.encode(address(mint))]);
export const tokenAccount = (owner: string, mint: string, tokenProgram: string) =>
  pda(ATA, [enc.encode(address(owner)), enc.encode(address(tokenProgram)), enc.encode(address(mint))]);

// "12.5" scaled to `decimals` places, as a whole number; null if it has more digits than that
export function scale(value: string, decimals: number): bigint | null {
  const [whole, frac = ""] = value.split(".");
  return frac.length > decimals ? null : BigInt(whole + frac.padEnd(decimals, "0"));
}
const DECIMAL = /^\d{1,12}(\.\d{1,18})?$/;
const LIMIT_DECIMALS = 18; // SOL per token is a very small number

// The most SOL a buy may cost, or the least a sell may return, in lamports: units x limitSol.
// Buys round up and sells round down, so the signed bound is never looser than the limit.
export function solBound(row: Row): bigint {
  const tokens = scale(row.units, 6)!;
  const per = scale(row.limitSol!, LIMIT_DECIMALS)!;
  const exact = tokens * per; // lamports x 1e15
  const unit = 10n ** 15n;
  return row.side === "buy" ? (exact + unit - 1n) / unit : exact / unit;
}

export function pumpInvalid(row: Row, venue: PumpVenue, now: number): string | null {
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(row.id)) return "bad row id";
  if (!venue.markets.some((m) => m.symbol === row.market)) return `we don't list ${row.market}`;
  if (row.side !== "buy" && row.side !== "sell") return "side must be buy or sell";
  if (!DECIMAL.test(row.units) || scale(row.units, 6) === null || scale(row.units, 6)! < 1n) return "amount must be at least 0.000001 and have at most 6 decimals";
  if (!row.limitSol || !DECIMAL.test(row.limitSol) || scale(row.limitSol, LIMIT_DECIMALS)! < 1n) return "we couldn't price SOL, so we won't guess";
  if (solBound(row) < 1n) return "amount is too small to price";
  if (!Number.isInteger(row.notBefore) || !Number.isInteger(row.notAfter)) return "window times must be whole seconds";
  if (row.notAfter - row.notBefore < 300) return "window must be at least 300 s";
  if (row.notAfter <= now) return "window is over";
  return null;
}

export const createTokenAccountIdempotent = async (payer: string, mint: string, tokenProgram: string): Promise<Instruction> => ({
  programAddress: ATA,
  accounts: [
    { address: address(payer), role: AccountRole.WRITABLE_SIGNER },
    { address: await tokenAccount(payer, mint, tokenProgram), role: AccountRole.WRITABLE },
    { address: address(payer), role: AccountRole.READONLY },
    { address: address(mint), role: AccountRole.READONLY },
    { address: SYSTEM, role: AccountRole.READONLY },
    { address: address(tokenProgram), role: AccountRole.READONLY },
  ],
  data: Uint8Array.of(1),
});

// The curve instruction alone, in the account order the program takes: buy and sell differ in two places.
export async function curveInstruction(row: Row, venue: PumpVenue): Promise<Instruction> {
  const market = venue.markets.find((m) => m.symbol === row.market);
  if (!market) throw new Error(`unknown market ${row.market}`);
  const buy = row.side === "buy";
  const curve = await bondingCurve(market.mint);
  const w = (a: Address | string) => ({ address: address(a), role: AccountRole.WRITABLE });
  const r = (a: Address | string) => ({ address: address(a), role: AccountRole.READONLY });
  const creatorVault = w(await pda(CURVE, ["creator-vault", enc.encode(address(market.creator))]));
  const feeConfig = r(await pda(FEE_PROGRAM, ["fee_config", FEE_CONFIG_SEED]));
  const tail = [
    r(await pda(CURVE, ["__event_authority"])),
    r(CURVE),
    ...(buy ? [r(await pda(CURVE, ["global_volume_accumulator"])), w(await pda(CURVE, ["user_volume_accumulator", enc.encode(address(row.wallet))]))] : []),
    feeConfig,
    r(FEE_PROGRAM),
    w(await pda(CURVE, ["bonding-curve-v2", enc.encode(address(market.mint))])),
    w(venue.buyback),
  ];
  const head = [
    r(GLOBAL),
    w(venue.feeRecipient),
    r(market.mint),
    w(curve),
    w(await tokenAccount(curve, market.mint, market.tokenProgram)),
    w(await tokenAccount(row.wallet, market.mint, market.tokenProgram)),
    { address: address(row.wallet), role: AccountRole.WRITABLE_SIGNER },
    r(SYSTEM),
  ];
  // buy: token program, then the creator vault; sell: the other way round
  const middle = buy ? [r(market.tokenProgram), creatorVault] : [creatorVault, r(market.tokenProgram)];
  const data = Buffer.alloc(buy ? 25 : 24);
  (buy ? BUY : SELL).copy(data);
  data.writeBigUInt64LE(scale(row.units, 6)!, 8);
  data.writeBigUInt64LE(solBound(row), 16);
  return { programAddress: CURVE, accounts: [...head, ...middle, ...tail] as Instruction["accounts"], data };
}

// What a row becomes: a buy first makes the token account if it is missing.
export async function pumpOrder(row: Row, venue: PumpVenue): Promise<Instruction[]> {
  const market = venue.markets.find((m) => m.symbol === row.market)!;
  const swap = await curveInstruction(row, venue);
  return row.side === "buy" ? [await createTokenAccountIdempotent(row.wallet, market.mint, market.tokenProgram), swap] : [swap];
}
