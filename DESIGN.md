# Bag Calls

Options on any Solana token. Holders lock coins they already own and sell calls on them. SOL holders lock SOL and sell puts, a standing bid under a coin they would happily buy cheaper. Buyers get capped risk upside, or a floor under their bag, on coins no options venue will touch.

## The long tail problem

Options exist for a handful of big coins. They do not exist for the other 51 million tokens, and two things block them.

1. Nobody can price them. Black Scholes needs a volatility number, and nobody publishes one for a four week old pump.fun coin.
2. Nobody trusts a price feed for them. A cash settled option needs an oracle at expiry, and an oracle on a $40k pool can be pushed with a few thousand dollars.

Bag Calls removes both.

1. Pricing comes from CoinGecko's hourly pool history for that exact token, including its worst and best hours.
2. Settlement is physical. A call buyer pays the strike in SOL and receives the coins. A put buyer hands over the coins and receives the strike in SOL. No price is read onchain at any point, so there is nothing to manipulate.

## How a call works

1. **Write.** A seller locks N tokens in a vault owned by the program and lists a call with a strike (total SOL for all N tokens), an expiry, and a premium.
2. **Buy.** A buyer pays the premium in SOL straight to the seller. The call is now theirs.
3. **Exercise.** Any time before expiry the buyer can pay the strike to the seller and receive the N tokens.
4. **Reclaim.** If the call was never bought, the seller can take the tokens back at any time. If it was bought and not exercised, the seller takes them back after expiry.

Every call is fully collateralised by the tokens in its vault. There is no margin, no liquidation and no bad debt, whatever happens to the pool.

## How a put works

1. **Write.** A seller locks the strike in SOL inside the option account and lists a put on N tokens, with an expiry and a premium.
2. **Buy.** A buyer pays the premium. The put is now theirs.
3. **Exercise.** Any time before expiry the buyer sends the N tokens to the seller and receives the locked SOL.
4. **Reclaim.** Unsold, the seller takes the SOL back at any time. Sold and unexercised, after expiry.

A put is fully backed by its SOL, so a seller can never owe more than they locked.

## Who uses it and why

**Holders** of a small coin who are not selling anyway. Selling a 2x call earns them SOL now, typically 15 to 30 percent of the position's value per week on young coins. The cost: if the coin more than doubles, they sell at 2x instead of riding it further.

**Buyers** who want upside on a coin without risking the full position. A 2x call on a coin with 800 percent volatility costs about a quarter of the coin's price and pays several times over if it runs.

**SOL holders** who would buy a coin if it halved. Selling a 0.5x put pays them now; if the coin does halve, they get it at the price they wanted anyway.

**Bag holders** who cannot sell without crashing a thin pool. A put is insurance: it sets a floor and is settled with a counterparty, not the pool. This is the closest thing the long tail has to shorting, with no borrow and no liquidation.

## Pricing

The quote engine (`pricing/engine.ts`) prices every call and put from the token's own history.

1. Find every pool for the token on CoinGecko, drop spoofed ones (millions in reserve, no volume), and take the deepest for history.
2. Pull 30 days of hourly OHLCV. Hours with no trades are filled forward so quiet hours count as zero return. For a coin younger than 30 days, the first 12 hours are left out: launch candles never repeat. No single hour counts for more than a doubling or a halving.
3. Compute two fair values:
   * Black Scholes on EWMA volatility of 24 hour moves, with a three day half life. Young coins pump and fade inside a day, so hourly volatility scaled up by time overstates how far they travel in a week.
   * A block bootstrap of the token's real hourly returns in 24 hour blocks, 20,000 paths. This keeps the fat tails and the pump and dump shape that a normal distribution misses. Paths are rescaled so expected price equals spot.
4. Fair value is the higher of the two. Puts use put call parity on the Black Scholes side and their own payoff on the bootstrap side. The quote adds 15 percent for the seller.

Each quote also shows the chance of finishing in the money, the biggest up and down hour in 30 days and the 30 day change, so a buyer can see why a premium is high.

**Suggested strike.** For each coin the app suggests the strike where the chance of finishing in the money is about one in six. Big coins get near strikes (WIF: 1.1x to 1.2x for 7 days), young coins get far ones (2x or more for calls, 0.5x or less for puts). Call strikes run 1.1x to 5x, put strikes 0.9x to 0.3x.

## Liquidity

Liquidity never threatens the system, because every call is fully backed. It matters in three places.

1. **The buyer's exit.** After exercising a call, the buyer holds coins they may want to sell. To exercise a put they need the coins, which they may have to buy. Each quote shows how many tokens the top pool can absorb at under 10 percent price impact, and the app warns when a call is larger than that.
2. **Exercise value.** The portfolio screen values an in the money call at what the coins would actually fetch after slippage, not at the last traded price.
3. **Thin pools.** Under $20k of pool liquidity, the quote carries a warning and the app caps the suggested size.

## What can go wrong, and the answer to each

| Risk | Answer |
|---|---|
| A listing's premium goes stale when the coin moves, and someone buys a deep in the money call for a cheap premium | Each listing has an offer deadline. Sellers can switch on auto pricing: they name a pricer key that may only change the premium, never touch the coins, and never set it below a floor the seller chose. The pricer service reprices every listing every minute from the quote engine. |
| The seller raises the premium just before a buyer's transaction lands | The buyer signs a maximum premium. The program rejects the buy if the premium is higher. |
| Someone pumps a thin pool to push a call in the money | The seller receives exactly the strike they asked for. The worst case is missing upside beyond the strike, which they accepted when selling. Nobody can be drained. |
| The token's mint or freeze authority is still live, so the issuer could freeze the vault | The app reads CoinGecko's token security data and shows a red warning before anyone writes or buys a call on that coin. |
| Token 2022 transfer fees leave less in the vault than expected | Release always moves the vault's real balance, so nothing is stranded. The UI shows the expected amount after fees. |
| The buyer forgets to exercise an in the money call | The portfolio screen counts down to expiry and shows the exercise value in SOL. Optional Telegram alert one hour before expiry. |
| A put seller ends up owning a coin that went to zero | That is the bet they sold: the most they can lose is the SOL they locked, minus the premium they kept. The app shows this in plain words before they sign. |
| A buyer wants out before expiry | The buyer can transfer the call to another wallet, so a call can be resold. |
| One wallet holds a big slice of supply and dumps through a put strike, or a call buyer's exit | CoinGecko's top holders list gives the largest wallet that is not a pool. Over 15 percent of supply, the coin page warns before anyone writes or buys. |
| A coin just went up 8x in an hour and every quote swings | Single hours are capped at a doubling or halving in the model, and the page warns when the coin moved more than 50 percent in six hours. |
| Pricing data is missing or too short | Under seven days of history the quote is labelled a guess. With no CoinGecko pool the coin cannot be quoted. |

## Fees

1 percent of every premium goes to a protocol treasury, set in a config account so the rate is visible onchain. Nothing is charged on exercise or reclaim.

## Onchain program

Anchor program `bag_calls`.

**Accounts**

* `Config`: admin, treasury, fee in basis points.
* `Opt`: kind (call or put), writer, holder, mint, nonce, amount, strike, premium, premium floor, pricer, offer deadline, expiry, state. Seeds: `opt`, writer, mint, nonce.
* Vault: for a call, the associated token account of the `Opt` account. For a put, the strike SOL sits in the `Opt` account itself.

**Instructions**

| Instruction | Signer | What it does |
|---|---|---|
| `init_config` | admin | Sets treasury and fee once |
| `write_call` | seller | Locks tokens, lists the call |
| `write_put` | seller | Locks the strike in SOL, lists the put |
| `set_config` | admin | Changes treasury or fee, capped at 5 percent |
| `update_premium` | seller or pricer | Changes the premium and offer deadline, never below the floor |
| `buy` | buyer | Pays the premium (minus fee) to the seller and the fee to the treasury, and fails if the premium is above the buyer's signed maximum |
| `transfer_holder` | buyer | Hands the option to another wallet |
| `exercise_call` | buyer | Pays the strike, receives the tokens, closes the option |
| `exercise_put` | buyer | Delivers the tokens, receives the strike, closes the option |
| `reclaim_call`, `reclaim_put` | seller | Takes the collateral back if unsold, or after expiry if unexercised |

Writing several lots of the same position is several `write_call` instructions in one transaction, so buyers can take a slice.

## Finding coins

CoinGecko picks the coins, not us.

* **Trending now** comes from `trending_pools`, minus coins under a week old or under $1M.
* **Large caps** ($100M+) and **Mid caps** ($10M to $100M) come from `coins/markets` for Solana memecoins and Solana native coins, with mints from `coins/list`. Stablecoins, staked SOL, wrapped, bridged and tokenized coins are left out, and so is anything trading under $50k a day.
* **Long tail** ($1M to $10M) comes from `megafilter`: Solana pools a week or older, $20k+ liquidity, passing CoinGecko's GT score and honeypot checks. Most of these coins are not on CoinGecko's main site.
* Every board has the same floor: a week of trading and $1M of market cap, so a 7 day option always has at least a week of the coin's own history behind it.
* **Search** uses `search/pools`; a pasted mint opens its page directly.

Both boards are ranked by what a call writer earns this week at the suggested strike. Every coin on them can be priced. To trade one on devnet, a user presses Add: the server mints a devnet twin, sends them $500 of it, and the auto pricer starts covering its listings. A coin needs three days of history and $10k of liquidity to be added.

## Screens

1. **Markets.** Five boards (demo coins, trending, large caps, mid caps, long tail) and search. Each row shows price, market cap, 24 hour volume, buyers and sellers over 24 hours, 30 day volatility, the suggested call and put strike with the weekly yield a seller earns at each, and open listings.
2. **Coin.** 30 day chart, a strike ladder with premium and chance of profit for each strike, the order book of listings marked cheap, fair or rich against fair value, and the write form.
3. **Write.** Amount, lots, strike, expiry, premium (prefilled from the quote), auto pricing switch with floor. Shows the SOL earned now and the worst case in plain words.
4. **Portfolio.** Options I sold and options I hold, with live value, exercise value after slippage, countdowns and the right button for each state.
5. **Demo faucet.** On devnet, gives a judge stand in tokens and devnet SOL so they can try both sides in two minutes.

## Devnet stand ins

Real long tail coins only exist on mainnet. On devnet the app mints stand in tokens (WIF, CLAUDIA, BRUH, JOB, NIO and the SpaceX xStock) whose prices and quotes come from the live mainnet tokens on CoinGecko. Everything onchain is real devnet state; every number is real mainnet data.

## Demo, three minutes

1. The problem in one screen: options exist for a handful of coins, not 51 million.
2. Open Trending now. CoinGecko's live list, priced in seconds. Pick a young coin near the top and show why its call is rich: the best hour, the worst hour, the largest wallet. Press Add; it is tradable on devnet.
3. Seller writes three lots with auto pricing on. SOL lands in their wallet the moment a buyer takes one.
4. Buyer view: the call is in the money, exercise value shown after slippage, one tap to exercise, tokens arrive.
5. Flip to puts: a bag holder buys a 0.5x floor on the same coin, priced from the same history.
6. The point: no oracle, no liquidation, fully backed, works for any coin CoinGecko tracks. Scroll to "Where these numbers come from".

## Plan to 15 December

| Days | Work |
|---|---|
| 4 to 6 Dec | Program with all instructions, tests for every path and every failure, deployed to devnet |
| 6 to 8 Dec | Pricing API, token security check, pricer service |
| 8 to 11 Dec | Web app: markets, coin, write, portfolio, faucet |
| 12 Dec | End to end run on devnet with two wallets, fixes |
| 13 Dec | README, screenshots, CoinGecko attribution |
| 14 Dec | Demo video, submission |
| 15 Dec | Buffer |
