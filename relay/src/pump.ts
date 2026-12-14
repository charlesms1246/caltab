// pump.fun on devnet: buy and sell instructions for the bonding curve, and a reader for a coin's price.
// Instructions are built by hand from the program's published layout, so no SDK is needed.
// A row's units are tokens (6 decimals); limitSol is the all-in worst SOL per token, fee included.
import { AccountRole, address, createNoopSigner, getAddressDecoder, getAddressEncoder, lamports, getProgramDerivedAddress, type Address, type Instruction } from "@solana/kit";
import { getTransferSolInstruction } from "@solana-program/system";
import type { Row } from "./order.ts";

export type PumpMarket = { symbol: string; mint: string; program: string; pool: string; tokenProgram: string; creator: string; amm?: { baseVault: string; quoteVault: string } };
// feeRecipient and buyback come from the program's global account; the relay reads them once into the venue file.
// ammBuyback is the owner of PumpSwap's buyback recipient, from its global config (the order names that owner's wrapped-SOL account); a coin on a PumpSwap pool also lists its vaults.
export type PumpVenue = { feeRecipient: string; buyback: string; ammBuyback?: string; markets: PumpMarket[] };
export const isPump = (v: object): v is PumpVenue => "feeRecipient" in v;

export const CURVE = address("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
export const AMM = address("pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA");
export const GLOBAL = address("4wTV1YmiEkRvAtNtsSGPtUrqRYQMe5SKy2uB4Jjaxnjf");
const FEE_PROGRAM = address("pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ");
const ATA = address("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const SYSTEM = address("11111111111111111111111111111111");
const FEE_CONFIG_SEED = Uint8Array.from([1, 86, 224, 246, 147, 102, 90, 207, 68, 219, 21, 104, 191, 23, 91, 170, 81, 137, 203, 151, 245, 210, 255, 59, 101, 93, 43, 182, 253, 109, 24, 176]);
// instruction tags as hex: the signing page loads this module in a browser, where Buffer does not exist at load time
const BUY = "66063d1201daebea";
const SELL = "33e685a4017f83ad";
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
  data.write(buy ? BUY : SELL, "hex");
  data.writeBigUInt64LE(scale(row.units, 6)!, 8);
  data.writeBigUInt64LE(solBound(row), 16);
  return { programAddress: CURVE, accounts: [...head, ...middle, ...tail] as Instruction["accounts"], data };
}

// What a row becomes: a buy first makes the token account if it is missing.
export async function pumpOrder(row: Row, venue: PumpVenue): Promise<Instruction[]> {
  const market = venue.markets.find((m) => m.symbol === row.market)!;
  if (market.program === AMM) return ammOrder(row, venue);
  const swap = await curveInstruction(row, venue);
  return row.side === "buy" ? [await createTokenAccountIdempotent(row.wallet, market.mint, market.tokenProgram), swap] : [swap];
}

// ---- PumpSwap: a coin that has left its curve trades on a pool, against wrapped SOL

const WSOL = address("So11111111111111111111111111111111111111112");
const TOKEN = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const AMM_FEE_PROGRAM = getAddressDecoder().decode(Uint8Array.from([12, 53, 255, 169, 5, 90, 142, 86, 141, 168, 247, 188, 7, 86, 21, 39, 76, 241, 201, 44, 164, 31, 64, 0, 156, 81, 106, 164, 20, 194, 124, 112]));
const AMM_FEE_SEED = Uint8Array.from([12, 20, 222, 252, 130, 94, 198, 118, 148, 37, 8, 24, 187, 101, 64, 101, 244, 41, 141, 49, 86, 213, 113, 180, 212, 248, 9, 12, 24, 233, 168, 99]);
const BUY_V2 = "b817ee6167c5d33d";
const SELL_V2 = "5df6823ce7e940b2";

// the user's wrapped-SOL account is opened for the order and closed after it, so no wrapped SOL is left behind
export async function ammOrder(row: Row, venue: PumpVenue): Promise<Instruction[]> {
  const market = venue.markets.find((m) => m.symbol === row.market)!;
  if (!market.amm || !venue.ammBuyback) throw new Error(`no pool details for ${row.market}`);
  const buy = row.side === "buy";
  const w = (a: Address | string) => ({ address: address(a), role: AccountRole.WRITABLE });
  const r = (a: Address | string) => ({ address: address(a), role: AccountRole.READONLY });
  const wsol = await tokenAccount(row.wallet, WSOL, TOKEN);
  const bound = solBound(row);
  const swap: Instruction = {
    programAddress: AMM,
    accounts: [
      w(market.pool),
      { address: address(row.wallet), role: AccountRole.WRITABLE_SIGNER },
      r(await pda(AMM, ["global_config"])),
      r(market.mint),
      r(WSOL),
      w(await tokenAccount(row.wallet, market.mint, market.tokenProgram)),
      w(wsol),
      w(market.amm.baseVault),
      w(market.amm.quoteVault),
      r(market.tokenProgram),
      r(TOKEN),
      r(SYSTEM),
      w(await pda(AMM, ["user_volume_accumulator", enc.encode(address(row.wallet))])),
      r(await pda(AMM_FEE_PROGRAM, ["fee_config", AMM_FEE_SEED])),
      w(await tokenAccount(venue.ammBuyback, WSOL, TOKEN)),
      r(await pda(AMM, ["__event_authority"])),
      r(AMM),
    ] as Instruction["accounts"],
    data: (() => {
      const d = Buffer.alloc(24);
      d.write(buy ? BUY_V2 : SELL_V2, "hex");
      d.writeBigUInt64LE(scale(row.units, 6)!, 8);
      d.writeBigUInt64LE(bound, 16);
      return d;
    })(),
  };
  const wrap: Instruction[] = buy
    ? [
        // the most the buy may cost goes in as wrapped SOL; closing the account afterwards returns what was not spent
        getTransferSolInstruction({ source: createNoopSigner(address(row.wallet)), destination: address(wsol), amount: lamports(bound) }),
        { programAddress: TOKEN, accounts: [w(wsol)], data: Uint8Array.of(17) } as Instruction,
      ]
    : [];
  const close: Instruction = { programAddress: TOKEN, accounts: [w(wsol), w(row.wallet), { address: address(row.wallet), role: AccountRole.READONLY_SIGNER }], data: Uint8Array.of(9) };
  return [
    await createTokenAccountIdempotent(row.wallet, WSOL, TOKEN),
    ...wrap,
    ...(buy ? [await createTokenAccountIdempotent(row.wallet, market.mint, market.tokenProgram)] : []),
    swap,
    close,
  ];
}

// The one order instruction of a pump.fun row, whichever program its coin trades on.
export async function swapInstruction(row: Row, venue: PumpVenue): Promise<Instruction> {
  const market = venue.markets.find((m) => m.symbol === row.market)!;
  return market.program === AMM ? (await ammOrder(row, venue)).find((i) => i.programAddress === AMM)! : curveInstruction(row, venue);
}
