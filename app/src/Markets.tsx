import { api, fetchOptions } from "./api";
import { fmtChange, fmtPct, fmtUsd, odds } from "./econ";
import { CoinMark, useAsync, VolBar } from "./ui";

export function Markets() {
  const coins = useAsync(() => api.coins(), [], 120_000);
  const opts = useAsync(() => fetchOptions(), [], 30_000);
  const openBy = (mint?: string | null) => (opts.data ?? []).filter(o => o.listed && o.mint === mint).length;

  return (
    <section className="markets">
      <div className="hero">
        <h1>Options on the <i>long tail</i>.</h1>
        <p>
          Crypto options exist for a handful of big coins. Bag Calls prices them for any Solana token from its own CoinGecko history,
          and settles by delivery, so there is no oracle to trust and nobody gets liquidated.
        </p>
        <div className="how">
          <div><b>Holders</b> lock coins they keep anyway and sell calls on them. SOL lands now.</div>
          <div><b>Buyers</b> get the upside, or a floor under a coin, for a fixed premium.</div>
          <div><b>Every option</b> is fully backed: coins for calls, SOL for puts.</div>
        </div>
      </div>

      {coins.error && <p className="err">Price API is down: {coins.error}</p>}
      <div className="board">
        <div className="board-head">
          <span>Coin</span><span>Price</span><span>30 days</span><span>Volatility, a year</span>
          <span className="callc">Sell a 7 day call</span><span className="putc">Sell a 7 day put</span><span>Open</span>
        </div>
        {(coins.data ?? []).map(c => (
          <a key={c.mainnet} className="board-row" href={`#/coin/${c.devnet ?? c.mainnet}`}>
            <span className="coin">
              <CoinMark image={c.image} symbol={c.symbol} />
              <span><b>{c.symbol}</b><small>{c.kind}</small></span>
            </span>
            {c.error ? <span className="err wide">{c.error}</span> : <>
              <span className="num">{fmtUsd(c.spotUsd!)}</span>
              <span className={`num ${c.change30d! >= 0 ? "up" : "down"}`}>{fmtChange(c.change30d!)}</span>
              <span><VolBar vol={c.volAnnual!} /></span>
              <span className="yield callc">
                <b>{fmtPct(c.call!.premiumPct)}</b>
                <small>at {c.call!.strike}x · called away {odds(c.call!.pItm)}</small>
              </span>
              <span className="yield putc">
                <b>{fmtPct(c.put!.premiumPct)}</b>
                <small>at {c.put!.strike}x · assigned {odds(c.put!.pItm)}</small>
              </span>
              <span className="num">{openBy(c.devnet)}</span>
            </>}
          </a>
        ))}
        {coins.loading && !coins.data && <div className="board-row ghost">Pricing coins from CoinGecko…</div>}
      </div>
      <p className="fine">
        Yield is the premium as a share of the coins' value, paid up front, for one week. Strikes are suggested so the
        option finishes in the money about one time in six. Every premium includes a 15% edge for the writer.
      </p>
    </section>
  );
}
