<p align="center">
  <img src="web/public/caltab-icon.png" alt="caltab, noun: trading from your calendar and the tabs you already work in" width="560">
</p>

<div align="center">

# Caltab

### **Buy and sell on Solana from the tools you already use: a spreadsheet, a calendar event, a Notion row.**

No new app, no trading screen, no jargon. Prices and holdings in your own currency, from CoinGecko. Your wallet signs.

[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0-3fcfaa?style=flat-square)](./LICENSE)
[![Network: Solana devnet](https://img.shields.io/badge/Network-Solana_devnet-222222?style=flat-square&logo=solana&logoColor=white)](#deployments)
[![Data by CoinGecko](https://img.shields.io/badge/Data_by-CoinGecko-4BCC00?style=flat-square)](#how-the-coingecko-api-is-used)
[![Venue: pump.fun](https://img.shields.io/badge/Venue-pump.fun_·_PumpSwap-F5844C?style=flat-square)](#how-solana-is-used)
[![Node 24](https://img.shields.io/badge/Node-24-5FA04E?style=flat-square&logo=nodedotjs&logoColor=white)](#run-it-yourself)

**[What it does](#what-it-does)** · **[Try it](#try-it)** · **[CoinGecko](#how-the-coingecko-api-is-used)** · **[Solana](#how-solana-is-used)** · **[Built from 1 Dec](#what-was-built-from-1-december)** · **[Proof](#proof-on-devnet)** · **[Run it yourself](#run-it-yourself)**

</div>

| | |
|---|---|
| **Hackathon** | Long Tail (CoinGecko × Superteam), Consumer Apps track |
| **Live site** | https://caltab.charlesms.dev |
| **Network** | Solana devnet. A mainnet switch exists in the app; real-money orders stay closed until after judging |
| **Relay** | https://caltab-spot-relay-399136014732.asia-south1.run.app (`/health`) |

> ### ⚠️ Solana devnet
> Small coins can lose most of their value quickly, and rules differ by country: check yours. Not legal or financial advice.

## What it does

Three things, said the way a newcomer would:

1. **Buy or sell from where you already are.** Use the form on the web page, title a calendar event `Buy $5 PULSE`, or type `buy $5 PULSE at market` in the sheet's Intents tab or a Notion orders row. Caltab reads it back as one exact order: what you give, what you get, the worst case with the fee included, and when it expires. In a sheet or Notion you tick it to create the order. You open its link and sign in your own wallet.
2. **A calendar invite that buys.** A weekly event titled `Buy $10 PULSE` is a weekly buy. Each week it becomes a fresh order with a link to sign. The schedule *is* the plan.
3. **What it is worth, in your money.** One page, and `=HOLDINGS(wallet)` in a sheet: each coin, its value in USD, EUR, GBP, INR, NGN, PHP or others, and the week's change. Coins without a price we trust are listed and not counted.

Before a buy, the review page also says, in plain words, what CoinGecko knows about the coin: whether anyone can still create more of it or freeze your coins, how much the 10 biggest holders own, how much money sits in its pools and how long it has traded. On devnet it says plainly that CoinGecko can't vouch for a test coin, since CoinGecko only covers mainnet.

| | |
|---|---|
| ![Holdings in your own currency, with the Buy form](docs/media/holdings.jpg) | ![The review page: you give, you get, the worst case with the fee, and "Before you buy"](docs/media/review.jpg) |
| **Holdings in your money**, and buy from the page | **See it before you sign** |
| ![A weekly calendar buy: repeats every Tuesday, and orders marked filled](docs/media/calendar.jpg) | ![Orders written in a Google Sheet, filled on devnet](docs/media/sheet.jpg) |
| **A calendar invite that buys**, every week | **Orders from a sheet**, filled |

![Orders written as Notion rows, read back, created and filled](docs/media/notion.jpg)

## Try it

**On the web (nothing to install):** open https://caltab.charlesms.dev/app, sign in with a Solana wallet set to **devnet**, and use **Buy** above your holdings. Get devnet SOL from https://faucet.solana.com.

**From a calendar:** connect a Google Calendar on the Connections page, then add an event titled `Buy $1 PULSE` (make it repeat weekly for a recurring buy). Within a minute its location shows the status and its description the readback and the link to sign.

**From a sheet:** connect a Google Sheet, put your wallet address in `Settings!B1`, write `buy 100000 pulse at market` in the Intents tab and tick its create box. `=PRICE("PULSE")` and `=HOLDINGS(B1)` work in any cell. Money shows in the currency you write in `Settings!B9`.

**From Notion:** share one page with the Caltab integration. Setup adds a "Caltab orders" database under it: write the order in a row and tick Create.

**From your AI:** make a token under Settings → Tokens, then add the connector `https://caltab.charlesms.dev/mcp` (Claude Desktop, Cursor: header `Authorization: Bearer <token>`; claude.ai custom connector: `https://caltab.charlesms.dev/mcp/<token>`, keep that address private). It can read your holdings, prices and the "Before you buy" check, and draft a buy or sell as a pending order: it can never sign or send, and drafts are capped at $100 each and 20 a day.

A calendar RSVP never trades, and nothing moves until you sign.

## How the CoinGecko API is used

CoinGecko is where every number a person reads comes from. Without it the product can only say "we won't guess".

| Job | Endpoint | Where it shows |
|---|---|---|
| Price any Solana token by its mint, including long-tail coins with no oracle | `/onchain/simple/networks/solana/token_price/{mints}` | holdings, the mainnet order check, the SOL price on devnet |
| Turn dollars into the user's own currency | `/exchange_rates` | holdings page, `=HOLDINGS` (the review page shows dollars) |
| The week's change | `/coins/{id}/market_chart` (via the token's `coingecko_coin_id`), else `/onchain/networks/solana/pools/{pool}/ohlcv/day` | holdings |
| Before you buy: who can mint or freeze, holder concentration, creator's share | `/onchain/networks/solana/tokens/{mint}/info` | review page |
| Before you buy: money in its pools, pool age | `/onchain/networks/solana/tokens/{mint}/pools` | review page |
| Refuse an order far from the market | `/onchain/simple/networks/solana/token_price/{mint}` | a mainnet order more than 10% from CoinGecko's price is refused |

- **No guessing:** a token CoinGecko can't price is shown as unpriced and left out of totals; an order whose SOL price can't be read is refused.
- **Devnet honesty:** CoinGecko covers Solana mainnet only. On devnet, a test coin is priced from its own pump.fun pool in SOL, and SOL from CoinGecko; the page says so, and "Before you buy" says CoinGecko can't vouch for a devnet coin.
- **Attribution:** "Data by CoinGecko" appears wherever its data is shown.
- Code: [`relay/src/coingecko.ts`](relay/src/coingecko.ts), [`relay/src/check.ts`](relay/src/check.ts), [`relay/src/holdings.ts`](relay/src/holdings.ts). Responses are cached: 30 s for prices, 10 min for rates and daily history, 6 h for token info and pool lists.

## How Solana is used

- **Venue:** pump.fun's own programs. Coins on their launch curve trade through the bonding-curve program `6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P`; coins that have moved on trade in their PumpSwap pool, `pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA` (with wrapped SOL opened and closed in the same order). The same program addresses exist on devnet and mainnet.
- **One transaction per order, built from the row:** a run-once account (or a durable nonce for orders signed ahead), two **Lighthouse** clock checks that make it fail outside its time window, the swap with its worst case written into it, and a **Memo** `caltab:<id>` that ties the fill to the row.
- **The user signs:** the review page uses Wallet Standard on devnet, and **Solana Pay** transaction requests let a phone wallet scan it. The relay only sends bytes the wallet signed, after checking they are byte for byte the order it built.
- **The fill is read from the chain:** the relay finds the transaction by its memo, reads the SOL that moved through the curve or pool and the fee, and writes a receipt back to the sheet, calendar event or Notion line.
- **RPC:** Helius on devnet and mainnet.

## What was built from 1 December

All of it. The repository was started on 2026-12-08 for an earlier Solana hackathon (perpetuals on Phoenix) and forked into this spot-trading entry on 2026-12-14. The interface layer carried over: the rows contract, the Sheets/Calendar/Notion sync, the review and signing page, the time guard and the receipts. What is new for Long Tail:

- the CoinGecko layer: prices by mint, the user's own currency, the week's change, the "Before you buy" check, the 10% order check;
- the pump.fun venue: bonding-curve and PumpSwap buy and sell builders, the pool reader, coin lists per network, fills read in SOL;
- holdings in your own currency on the web home page and as `=HOLDINGS()` and `=PRICE()` in the sheet;
- buy and sell from the web page, with plain-words readback;
- a devnet/mainnet switch, with mainnet orders signed in the user's wallet only;
- the site rewritten for people new to crypto, the perps pages, pitch deck and Excel add-in removed, and the AI connector rebuilt for coins (served by the relay at `/mcp`). The deployed relay trades only the listed coins; some perps-era code remains in the relay, unreachable from the coin path.

## Proof on devnet

| What | Transactions |
|---|---|
| Buy and sell of a live pump.fun coin on its launch curve, through the signed order with time guard and memo | [`3oSB6fcD…`](https://explorer.solana.com/tx/3oSB6fcDSywPWGf83tZjhh24PADhat2i1893X2MSwZgKxu3VSdV4EXr2yCn6TG6e9g5iUcDjccARFaQxGqY1Ap1f?cluster=devnet) · [`3RApTib5…`](https://explorer.solana.com/tx/3RApTib5ijA9y59BdHWhurVegeJbDa9awk3LkZZ9Vu7roV2xN7pNsF9LrMYWLjSngEY7rqNVCvN1ZEq9BjjPR9uz?cluster=devnet) |
| Buy and sell in a PumpSwap pool | [`3EtkT2ND…`](https://explorer.solana.com/tx/3EtkT2NDZeJWYMazBkevAi1yQ6AoBufkA2mfuB8h3yxj4Bbn7XZFm7j77tu6tFDm4h6R6JiuxRhjBwaeaNqenN9h?cluster=devnet) · [`ykM37cLb…`](https://explorer.solana.com/tx/ykM37cLbi7HnNhvtFsCxjjsPkNfEHPaRBwHpxEsm8ekzXZAFHtn6Sia3CjT2nUmFojcX5i4djY1xmYAksXPSkut?cluster=devnet) |
| One order end to end: made, reviewed, signed, sent, fill read, receipt matched | [`4Be1prir…`](https://explorer.solana.com/tx/4Be1prirkcHecApRmPX5bt3E2T4XN9VyTiiZdz6xLLzqk81NJ4TfnuGVN6vSv59ifkjSenGz7en7cbB6mGj4SKVH?cluster=devnet) · [`2CrUYgzA…`](https://explorer.solana.com/tx/2CrUYgzAMzBsHDH2nUUVthpYiL17HzkXR7MN7qgsJEzeihZMi6Dp1SYqdHy1pWyyjNVYf88svSGCRUe2yFYSt2xD?cluster=devnet) |
| On the deployed service: order made, signed, sent; the live watcher read the fill 6.3 s after confirmation; receipt matched; deposit returned from the order's own page | [`2PLdv4pw…`](https://explorer.solana.com/tx/2PLdv4pwqEdnRiaLLTtsnWdaoso1GxLnTref1qmvdG9SpuKH713H4YCyyduccECUJKA6eyiTuy9JiXmdDUJxpgE?cluster=devnet) · [`AsXFvxmQ…`](https://explorer.solana.com/tx/AsXFvxmQYcRVfcJqnRnwg5R8pAQZsn4AkR16Sufw1sY4Kcer6dRNpizDaBfJDSCEXiagiAFrZutYdHzZvTeq9CV?cluster=devnet) |
| Run-once deposits returned | [`4JqABF1V…`](https://explorer.solana.com/tx/4JqABF1Vr9be9e2vh8xjxRgVRBxLDctSVrc2MN64vQMQHw9WqbYVnuJkLhkhUoiTg8A4UBXCQseCfjuAnxGtFtuL?cluster=devnet) |

Those were signed by a test key in code, not a wallet app. Mainnet builders were checked by simulation only (no signing, no sending): launch-curve and PumpSwap buys and sells against real mainnet coins.

**Tests:** relay 202, worker 163, web 5, all passing.

## Run it yourself

**Prerequisites:** Node 24, git, and for deploys Docker or Google Cloud. A CoinGecko API key and a Solana RPC (Helius or the public devnet endpoint).

```sh
# tests, no keys
(cd relay && npm ci && npm test)
(cd worker && npm ci && npm test)
(cd web && npm ci && npm test && npm run build)

# the relay, on devnet
cd relay && cp .env.example .env    # fill in the values; never commit .env
npm run build                        # the signing page's scripts
node --env-file=.env --dns-result-order=ipv4first src/server.ts
curl localhost:8787/health
```

| Service | Variables |
|---|---|
| relay | `RELAY_TOKEN`, `LINK_SECRET` (two different random values), `PUBLIC_URL`, `SITE_ORIGIN` (the site), `PROXY_SECRET` (shared with the site), `WORKER_SERVICE_TOKEN` (shared with the hosted worker), `COINGECKO_API_KEY`, `COINGECKO_BASE`, `SOLANA_RPC_URL`, `SOLANA_WS_URL`, `MAINNET_RPC_URL`, `VENUE_FILE=venue/testnet.json`, `PUMP_FILE=venue/pump.devnet.json`; `PUMP_MAINNET_FILE` opens mainnet orders, leave it unset to keep them shut; `LITESTREAM_BUCKET` to keep the order database in a bucket |
| worker, hosted (what the site's Connections page uses) | `RELAY_URL`, `WORKER_SERVICE_TOKEN`; optional `NOTION_BOX_PRIVATE_KEY`. Google access comes from the service account it runs as. Deploy: [`worker/deploy/cloudrun.sh`](worker/deploy/cloudrun.sh) |
| worker, one owner | `RELAY_URL`, `RELAY_TOKEN`, `CALTAB_SERVICE_ACCOUNT`, `CALTAB_SHEET_ID`, `CALTAB_CALENDAR_ID`, `CALTAB_OWNER_EMAIL`; Notion: `NOTION_TOKEN`, `NOTION_OWNER_ID`, `NOTION_PAGE_ID` |
| web | `RELAY_URL`, `PROXY_SECRET` (the relay's), `NEXT_PUBLIC_HOSTED=1`, `NEXT_PUBLIC_SERVICE_ACCOUNT_EMAIL` (the worker's account, which people share their sheet and calendar with) |

The sheet: share it (Editor) and the calendar (Make changes to events) with the worker's service account and connect them on the site's Connections page; then enter the two Named functions (`PRICE`, `HOLDINGS`) printed by `npm run functions` in `worker/`.

## Deployments

| What | Where |
|---|---|
| Site | https://caltab.charlesms.dev (Vercel) |
| Relay | Google Cloud Run, `caltab-spot-relay`, one instance, order database copied to a bucket |
| Worker | Google Cloud Run, `caltab-spot-worker`, private, ticked every minute by Cloud Scheduler |
| Devnet coins listed | [`relay/venue/pump.devnet.json`](relay/venue/pump.devnet.json) |

## Built with

CoinGecko API, pump.fun and PumpSwap, Lighthouse, the Solana Memo program, Solana Pay, Helius, the Google Sheets and Calendar APIs, the Notion API, Next.js, shadcn/ui, Google Cloud Run and Vercel.

## License

AGPL-3.0, see [LICENSE](./LICENSE).

<div align="center">

<h3>Built by

[Immanuel](https://github.com/xavio2495) x [Charles](https://github.com/charlesms1246)

</h3>
</div>
