# Bag Calls

Options on any Solana token. Lock coins you hold and sell calls on them, or lock SOL and sell puts under a coin. Every option is priced from that coin's own CoinGecko history and settled by delivery, so there is no oracle and nobody gets liquidated.

Built for Long Tail, the CoinGecko API x Superteam hackathon, December 2026. The full design, including every risk and its answer, is in [DESIGN.md](DESIGN.md).

![Long tail board: $1M to $10M coins, where a week of upside sells for 5 to 30 percent](docs/long-tail.png)

![Large caps board: the same model prices PUMP, JUP and BONK at 1 to 2 percent a week](docs/large-caps.png)

![Coin page: facts and warnings from CoinGecko holder and pool data, the strike ladder, the write ticket and the order book](docs/coin-page.png)

## Why the long tail has no options

Two things block them. Nobody publishes a volatility for a four week old pump.fun coin, so nobody can price an option on it. And a cash settled option needs a price at expiry, which on a thin pool can be pushed for a few thousand dollars.

Bag Calls prices from the coin's own hourly pool history, and settles physically: the call buyer pays the strike and gets the coins, the put buyer hands over the coins and gets the strike. No price is ever read onchain.

## How CoinGecko API is used

CoinGecko decides which coins appear, what every option costs, and what warnings a trader sees. Eleven endpoints, all from the Pro API, called from [pricing/engine.ts](pricing/engine.ts) and [server/discover.ts](server/discover.ts).

**Finding coins**

| Endpoint | Used for |
|---|---|
| `onchain/networks/solana/trending_pools` | The Trending board: what Solana trades right now, a week or older and $1M+, ranked by what a call writer earns this week |
| `onchain/pools/megafilter` | The Long tail board: $1M to $10M coins, pools a week or older with $20k+ liquidity that pass the `good_gt_score` and `no_honeypot` checks |
| `coins/markets` (by category) | The Large caps ($100M+) and Mid caps ($10M to $100M) boards: Solana memecoins and Solana native coins, minus stablecoins, staked SOL, wrapped, bridged and tokenized coins, and anything under $50k a day |
| `coins/list?include_platform=true` | The Solana mint behind each of those coins |
| `onchain/search/pools` | Search any coin by name or ticker; a pasted mint opens directly |

**Pricing a coin**

| Endpoint | Used for |
|---|---|
| `onchain/networks/solana/tokens/{mint}/pools` | Every pool for the coin. The deepest gives the price history; all of them are summed for exit depth. Spoofed pools (millions in reserve, no volume) are dropped |
| `onchain/networks/solana/pools/{pool}/ohlcv/hour` | 30 days of hourly closes, the input to both pricing models and the chart |
| `simple/price` | SOL in USD, since strikes and premiums settle in SOL |

**Warnings before anyone trades**

| Endpoint | Used for |
|---|---|
| `onchain/networks/solana/tokens/{mint}/info` | Mint and freeze authority, honeypot flag, holder count, top 10 share |
| `onchain/networks/solana/tokens/{mint}/top_holders` | The largest wallet that is not a pool. Over 15% of supply, the app warns that one seller can gap the price through a strike |
| `onchain/networks/solana/tokens/{mint}/holders_chart` | Whether holders are arriving or leaving this week |

The coin page lists these sources under every quote.

**The pricing model.** From the hourly closes the engine computes two fair values and takes the higher:

1. Black Scholes on EWMA volatility of 24 hour moves, with a 72 hour half life. Young coins pump and fade inside a day, so hourly volatility scaled up by time overstates how far they travel in a week.
2. A block bootstrap of the coin's real hourly returns: 24 hour blocks, 20,000 paths, rescaled so the expected price equals spot. It keeps the fat tails a normal curve misses.

Two guards keep one candle from setting the price:

* The first 12 hours of a young coin are left out, because launch candles never repeat.
* No single hour counts for more than a doubling or a halving.

A 15% loading on top goes to the seller.

## How Solana is used

An Anchor program ([programs/bag_calls/src/lib.rs](programs/bag_calls/src/lib.rs)) holds the collateral and enforces the terms. Program id `8rtw1y75MLHSxLpBwiw7oW3c9CUsrEUeuA8jrQYpDngx`.

* Calls lock tokens in a vault owned by the option account. Puts lock the strike SOL in the option account itself.
* Premiums are paid straight to the seller, with 1% to a treasury set in an onchain config (capped at 5%).
* A seller can name a pricer key that may only change the premium, never below a floor the seller set, never touch the collateral. The server's auto pricer uses it to keep listings fair every minute.
* Buyers sign a maximum premium, offers carry deadlines, and options can be transferred to another wallet.

The app uses `@solana/kit` with a Codama generated client and Wallet Standard wallets.

## Run it

Needs Bun, Rust, Agave 4.4 and Anchor 1.2 (devnet only accepts SBPF v3 programs, which older toolchains can't build).

```sh
bun install
cp .env.example .env          # add your CoinGecko key
anchor build && bun run codegen
bun test                      # 20 program tests in LiteSVM, 8 pricing tests
```

Price any coin from the command line:

```sh
bun run pricing/engine.ts <mint> call 2 7    # 2x call, 7 days
bun run pricing/engine.ts <mint> put 0.5 7   # 0.5x put, 7 days
```

Devnet, once the deploy wallet has SOL:

```sh
anchor deploy --provider.cluster devnet
bun run scripts/setup-devnet.ts   # ops key, config, stand in mints
bun run build                     # the web app
bun run server                    # app and API on :8787
```

`scripts/e2e.ts` runs the whole flow with two wallets: faucet, write with auto pricing, buy, exercise, then the same for a put.

### Hosting on Cloudflare Workers (free plan)

The same API runs as a Worker (`worker/index.ts`, `wrangler.toml`) that also serves the built app. A free Worker gets 10ms of CPU per request, so option prices are computed in the browser from the market data the Worker returns; the Worker only fetches CoinGecko data, keeps the keys and signs devnet transactions. A cron trigger runs the auto pricer every minute.

```sh
bun run build
bunx wrangler kv namespace create STORE                     # put the id in wrangler.toml
security find-generic-password -s coingecko -w | bunx wrangler secret put CG_KEY
bunx wrangler secret put OPS_KEY < keys/ops.json            # devnet ops keypair
bunx wrangler secret put RPC_URL                            # keyed devnet RPC: public devnet blocks Workers
bunx wrangler deploy
```

## Devnet stand ins

Long tail coins only exist on mainnet. On devnet the app trades stand in tokens priced from the live mainnet coins. Everything onchain is real devnet state; every number is real mainnet data.

* **Demo coins.** Six coins come ready: WIF, CLAUDIA, BRUH, JOB, NIO and the SpaceX xStock. The demo faucet sends a wallet about $500 of each.
* **Any other coin.** Find it on Trending, Large caps, Mid caps, Long tail or search, and press "Add". The server mints a devnet twin, sends you $500 of it, and the auto pricer starts covering it. The coin needs a week of history, $1M of market cap and $10k of liquidity.

## Layout

| Path | What |
|---|---|
| `programs/bag_calls` | Anchor program |
| `pricing/engine.ts` | Quote engine on CoinGecko data |
| `clients/` | Generated client and a thin SDK |
| `server/` | Pricing API, discovery lists, faucet, stand ins on demand, auto pricer |
| `app/` | React web app |
| `tests/` | Program and pricing tests |

Prices, pools and token data by [CoinGecko API](https://www.coingecko.com/en/api).
