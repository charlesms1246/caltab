// The three things a pre-signed row asks a wallet to sign. The relay builds them, and the signing page
// rebuilds and decodes the same bytes before it will hand them to a wallet.
import {
  getAdvanceNonceAccountInstruction,
  getCreateAccountWithSeedInstruction,
  getInitializeNonceAccountInstruction,
  getNonceSize,
  getWithdrawNonceAccountInstruction,
  SYSTEM_PROGRAM_ADDRESS,
} from "@solana-program/system";
import {
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createAddressWithSeed,
  createNoopSigner,
  createTransactionMessage,
  decompileTransactionMessage,
  getCompiledTransactionMessageDecoder,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Blockhash,
} from "@solana/kit";
import { describe, differences, orderView } from "./decode.ts";
import { closeDuty } from "./duty.ts";
import { cancelTransaction, claimTransaction, landTransaction, openTransaction, sla, type Bond } from "./bonded.ts";
import { onceAddress, refundInstruction } from "./once.ts";
import { buildTransaction, type Row, type Venue } from "./order.ts";

const MAX_DEPOSIT = 2_000_000n; // lamports; a nonce account's rent is about 1.45 million

export type Step = {
  step: "setup" | "order" | "bond" | "cancel" | "claim" | "reclaim" | "refund" | "done";
  bond?: Bond;
  feeLamports?: string;
  dutyRentLamports?: string;
  closes?: Address; // a finished duty account closed with the reclaim
  row: Row;
  venue: Venue;
  nonceAccount: Address;
  nonce?: string;
  blockhash?: string;
  lastValidBlockHeight?: string;
  lamports?: string;
  /** a sign-now order: the Solana Pay link and its code, for a phone */
  payLink?: string;
  qr?: string;
  /** a coin order the pool has moved past: nothing is offered to sign */
  moved?: string;
};

const seed = (rowId: string) => `caltab:${rowId}`;

// Derived from the wallet, so creating it needs no key besides the wallet's.
export const nonceAddress = (wallet: string, rowId: string) =>
  createAddressWithSeed({ baseAddress: address(wallet), programAddress: SYSTEM_PROGRAM_ADDRESS, seed: seed(rowId) });

export async function stepTransaction(s: Step) {
  if (s.bond && (s.step === "cancel" || s.step === "claim")) {
    const build = s.step === "cancel" ? cancelTransaction : claimTransaction;
    return build(s.row, s.bond, s.nonceAccount, s.nonce!, { blockhash: s.blockhash!, lastValidBlockHeight: s.lastValidBlockHeight! });
  }
  if (s.step === "bond") return openTransaction(s.row, s.venue, s.bond!, s.nonceAccount, s.nonce!, { blockhash: s.blockhash!, lastValidBlockHeight: s.lastValidBlockHeight! });
  if (s.step === "order") return buildTransaction(s.row, s.venue, { nonceAccount: s.nonceAccount, nonce: s.nonce! });
  const owner = createNoopSigner(address(s.row.wallet));
  const instructions =
    s.step === "refund"
      ? [await refundInstruction(s.row.wallet, s.row.id, BigInt(s.lamports!))]
      : s.step === "setup"
      ? [
          getCreateAccountWithSeedInstruction({
            payer: owner,
            newAccount: s.nonceAccount,
            baseAccount: owner,
            base: owner.address,
            seed: seed(s.row.id),
            amount: BigInt(s.lamports!),
            space: BigInt(getNonceSize()),
            programAddress: SYSTEM_PROGRAM_ADDRESS,
          }),
          getInitializeNonceAccountInstruction({ nonceAccount: s.nonceAccount, nonceAuthority: owner.address }),
        ]
      : s.step === "cancel"
        ? [getAdvanceNonceAccountInstruction({ nonceAccount: s.nonceAccount, nonceAuthority: owner })]
        : // the whole balance, back to the wallet that paid it; this closes the account
          [
            getWithdrawNonceAccountInstruction({ nonceAccount: s.nonceAccount, recipientAccount: owner.address, nonceAuthority: owner, withdrawAmount: BigInt(s.lamports!) }),
            ...(s.closes ? [closeDuty(address(s.bond!.program), s.closes, owner.address)] : []),
          ];
  const message = setTransactionMessageLifetimeUsingBlockhash(
    { blockhash: s.blockhash as Blockhash, lastValidBlockHeight: BigInt(s.lastValidBlockHeight!) },
    setTransactionMessageFeePayerSigner(owner, createTransactionMessage({ version: 0 })),
  );
  return compileTransaction(appendTransactionMessageInstructions(instructions, message));
}

const same = (a: ArrayLike<number>, b: ArrayLike<number>) => a.length === b.length && Array.prototype.every.call(a, (x: number, i: number) => x === b[i]);

// What to show, and the bytes to sign. `bytes` is null whenever anything is off, so there is nothing to sign.
export async function plan(s: Step, offered: Uint8Array | null = null) {
  const lines: [string, string, string][] = [];
  const problems: string[] = [];
  const title = { bond: "Step 2: open the bond and sign the order", claim: "Claim your payout", setup: "Step 1: create the order's nonce account", order: "Step 2: sign the order", cancel: "Cancel the order", reclaim: "Get your deposit back", refund: "Get your deposit back", done: "Nothing to sign" }[s.step];
  if (s.step === "done") return { title, lines, problems, bytes: null };
  if (s.step === "bond") return bondPlan(s, title, offered);

  const expected = await stepTransaction(s);
  const messageBytes = offered ?? new Uint8Array(expected.messageBytes);
  if (!same(messageBytes, expected.messageBytes)) problems.push("bytes differ from this step");
  const derived = s.step === "refund" ? onceAddress : nonceAddress;
  if (s.nonceAccount !== (await derived(s.row.wallet, s.row.id))) problems.push("nonce account");

  if (s.step === "order") {
    const view = await describe({ ...expected, messageBytes: messageBytes as never }, s.venue).catch((e: Error) => void problems.push(e.message));
    const market = s.venue.markets.find((m) => m.symbol === s.row.market)!;
    if (view) {
      problems.push(...differences(view, s.row, (market.tickSize * 10 ** market.baseLotsDecimals) / 1e6));
      const utc = (t: number) => new Date(t * 1000).toISOString();
      for (const [label, key] of [["Market", "market"], ["Side", "side"], ["Units", "units"], ["Limit (USD)", "limit"], ["Reduce only", "reduceOnly"], ["Wallet", "wallet"]] as const)
        lines.push([label, String(s.row[key]), String(view[key])]);
      lines.push(["Not before", utc(s.row.notBefore), utc(view.notBefore)], ["Not after", utc(s.row.notAfter), utc(view.notAfter)]);
      if (view.pyth) lines.push(["Price guard (Pyth)", "runs only near the limit", `${view.pyth.low.toFixed(4)} to ${view.pyth.high.toFixed(4)} USD`]);
    }
  } else {
    lines.push(["Wallet", s.row.wallet, s.row.wallet], [s.step === "refund" ? "Run-once account" : "Nonce account", "yours, for this row", s.nonceAccount]);
    if (s.step === "setup") {
      if (BigInt(s.lamports!) > MAX_DEPOSIT) problems.push("deposit is too large");
      lines.push(["Deposit (SOL)", "refundable rent", String(Number(s.lamports) / 1e9)]);
    } else if (s.step === "cancel") lines.push(["Effect", "cancel", "the signed order can never be sent"]);
    else if (s.step === "claim") lines.push(["Paid to you (SOL)", "the keeper's bond for a missed order", String(Number(s.bond!.payout) / 1e9)]);
    else lines.push(["Returned to you (SOL)", "the account's whole balance", String(Number(s.lamports) / 1e9)]);
    if (s.closes) lines.push(["Also closes", "the finished bond's account", s.closes]);
  }
  return { title, lines, problems, bytes: problems.length ? null : new Uint8Array(expected.messageBytes) };
}

// Two transactions signed together: the one that opens the duty, and the order itself.
async function bondPlan(s: Step, title: string, offered: Uint8Array | null) {
  const lines: [string, string, string][] = [];
  const problems: string[] = [];
  const open = await stepTransaction(s);
  const landing = await landTransaction(s.row, s.venue, s.bond!, s.nonceAccount, s.nonce!);
  const bytes = offered ?? new Uint8Array(landing.messageBytes);
  if (!same(bytes, landing.messageBytes)) problems.push("bytes differ from this step");
  if (s.nonceAccount !== (await nonceAddress(s.row.wallet, s.row.id))) problems.push("nonce account");

  // read the order back out of the bytes: [nonce advance, the keeper's wrapper around the order, memo]
  const message = decompileTransactionMessage(getCompiledTransactionMessageDecoder().decode(bytes), { lastValidBlockHeight: 0n });
  const wrapper = message.instructions[1];
  const programs = message.instructions.map((i) => i.programAddress as string);
  if (message.instructions.length !== 3 || programs[1] !== s.bond!.program || wrapper.data![0] !== 3) problems.push("unexpected instructions");
  else {
    const order = { programAddress: wrapper.accounts![4].address, accounts: wrapper.accounts!.slice(5), data: wrapper.data!.subarray(1) };
    if (order.programAddress !== s.venue.exchange.programId) problems.push("venue");
    const view = await orderView(order as never, address(s.row.wallet), s.venue).catch((e: Error) => void problems.push(e.message));
    if (view) {
      const market = s.venue.markets.find((m) => m.symbol === s.row.market)!;
      const row = { ...view, wallet: s.row.wallet, notBefore: s.row.notBefore, notAfter: s.row.notAfter, memo: `caltab:${s.row.id}` };
      problems.push(...differences(row as never, s.row, (market.tickSize * 10 ** market.baseLotsDecimals) / 1e6));
      for (const [label, key] of [["Market", "market"], ["Side", "side"], ["Units", "units"], ["Limit (USD)", "limit"], ["Reduce only", "reduceOnly"]] as const)
        lines.push([label, String(s.row[key]), String(view[key])]);
    }
  }
  const utc = (t: number) => new Date(t * 1000).toISOString();
  lines.push(
    ["Keeper must try between", utc(s.row.notBefore), utc(s.row.notBefore + sla(s.row))],
    ["Paid to you if it does not (SOL)", "keeper's bond", String(Number(s.bond!.payout) / 1e9)],
    ["Fee to the keeper (SOL)", "paid when the bond opens", String(Number(s.feeLamports ?? 0) / 1e9)],
    ["Bond account deposit (SOL)", "returned when it closes", String(Number(s.dutyRentLamports ?? 0) / 1e9)],
  );
  const ok = !problems.length;
  return { title, lines, problems, bytes: ok ? new Uint8Array(landing.messageBytes) : null, open: ok ? new Uint8Array(open.messageBytes) : null };
}
