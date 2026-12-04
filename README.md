# Bag Calls

Options on any Solana token. Lock coins you hold and sell calls on them, or lock SOL and sell puts under a coin. Every option is priced from that coin's own CoinGecko history and settled by delivery, so there is no oracle and nobody gets liquidated.

Built for Long Tail, the CoinGecko API x Superteam hackathon, December 2026. The full design, including every risk and its answer, is in [DESIGN.md](DESIGN.md).

## Why the long tail has no options

Two things block them. Nobody publishes a volatility for a four week old pump.fun coin, so nobody can price an option on it. And a cash settled option needs a price at expiry, which on a thin pool can be pushed for a few thousand dollars.

Bag Calls prices from the coin's own hourly pool history, and settles physically: the call buyer pays the strike and gets the coins, the put buyer hands over the coins and gets the strike. No price is ever read onchain.

## How CoinGecko API is used

All pricing and every safety check comes from the CoinGecko Pro API ([pricing/engine.ts](pricing/engine.ts)).

| Endpoint | Used for |
|---|---|
| `onchain/networks/solana/tokens/{mint}/pools` | Finds the coin's deepest pool, its liquidity and 24h volume |
| `onchain/networks/solana/pools/{pool}/ohlcv/hour` | 30 days of hourly closes, the input to both pricing models and the chart |
| `onchain/networks/solana/tokens/{mint}/info` | Mint and freeze authority, holders and top 10 share, shown as warnings before anyone trades |
| `simple/price` | SOL in USD, so premiums can be shown in both |

From the hourly closes the engine computes two fair values and takes the higher: Black Scholes on EWMA volatility with a 72 hour half life, and a block bootstrap of the coin's real hourly returns (24 hour blocks, 20,000 paths, rescaled so expected price equals spot). The bootstrap keeps the fat tails and the +46% hours that a normal curve misses. A 15% loading goes to the seller.

## How Solana is used

An Anchor program ([programs/bag_calls/src/lib.rs](programs/bag_calls/src/lib.rs)) holds the collateral and enforces the terms. Program id `8rtw1y75MLHSxLpBwiw7oW3c9CUsrEUeuA8jrQYpDngx`.

* Calls lock tokens in a vault owned by the option account. Puts lock the strike SOL in the option account itself.
* Premiums are paid straight to the seller, with 1% to a treasury set in an onchain config (capped at 5%).
* A seller can name a pricer key that may only change the premium, never below a floor the seller set, never touch the collateral. The server's auto pricer uses it to keep listings fair every minute.
* Buyers sign a maximum premium, offers carry deadlines, and options can be transferred to another wallet.

The app uses `@solana/kit` with a Codama generated client and Wallet Standard wallets.

## Run it

Needs Bun, Rust, Solana CLI 3.1 and Anchor 1.1.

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

## Devnet stand ins

Long tail coins only exist on mainnet. On devnet the app mints stand in tokens for WIF, CLAUDIA, BRUH, JOB, NIO and the SpaceX xStock, and prices them from the live mainnet coins. Everything onchain is real devnet state; every number is real mainnet data. The demo faucet gives a wallet about $500 of each.

## Layout

| Path | What |
|---|---|
| `programs/bag_calls` | Anchor program |
| `pricing/engine.ts` | Quote engine on CoinGecko data |
| `clients/` | Generated client and a thin SDK |
| `server/` | Pricing API, faucet, auto pricer |
| `app/` | React web app |
| `tests/` | Program and pricing tests |

Prices, pools and token data by [CoinGecko API](https://www.coingecko.com/en/api).
