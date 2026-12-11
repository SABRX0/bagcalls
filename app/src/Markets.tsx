import { useEffect, useRef, useState } from "react";
import { api, fetchOptions, type CoinRow, type SearchHit } from "./api";
import { fmtChange, fmtPct, fmtUsd, odds } from "./econ";
import { CoinMark, useAsync, VolBar } from "./ui";

type Tab = "demo" | "trending" | "young";
const TABS: [Tab, string, string][] = [
  ["demo", "Demo coins", "Six coins with devnet stand ins, ready to trade."],
  ["trending", "Trending now", "CoinGecko's trending Solana pools, older than three days, ranked by what a call writer earns this week."],
  ["young", "Young coins", "Pools 3 to 60 days old with $20k+ liquidity that pass CoinGecko's GT score and honeypot checks, ranked the same way."],
];
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const short = (m: string) => `${m.slice(0, 4)}…${m.slice(-4)}`;

export function Markets() {
  const [tab, setTab] = useState<Tab>(() => (sessionStorage.getItem("tab") as Tab) || "demo");
  useEffect(() => sessionStorage.setItem("tab", tab), [tab]);
  const rows = useAsync(() => (tab === "demo" ? api.coins() : api.discover(tab)), [tab], 120_000);
  const opts = useAsync(() => fetchOptions(), [], 30_000);
  const openBy = (mint?: string | null) => (mint ? (opts.data ?? []).filter(o => o.listed && o.mint === mint).length : 0);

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

      <div className="board-tools">
        <div className="seg">
          {TABS.map(([t, label]) => <button key={t} className={tab === t ? "on" : ""} onClick={() => setTab(t)}>{label}</button>)}
        </div>
        <Search />
      </div>
      <p className="board-note">{TABS.find(t => t[0] === tab)![2]}</p>

      {rows.error && <p className="err">Price API is down: {rows.error}</p>}
      <div className="board">
        <div className="board-head">
          <span>Coin</span><span>Price</span><span>30 days</span><span>Volatility, a year</span>
          <span className="callc">Sell a 7 day call</span><span className="putc">Sell a 7 day put</span><span>Open</span>
        </div>
        {(rows.data ?? []).map(c => <Row key={c.mainnet} c={c} open={openBy(c.devnet)} showMint={tab !== "demo"} />)}
        {rows.loading && !rows.data && (
          <div className="board-row ghost">{tab === "demo" ? "Pricing coins from CoinGecko…" : "Pulling the list from CoinGecko and pricing every coin on it…"}</div>
        )}
      </div>
      <p className="fine">
        Yield is the premium as a share of the coins' value, paid up front, for one week. Strikes are suggested so the
        option finishes in the money about one time in six. Every premium includes a 15% edge for the writer.
      </p>
    </section>
  );
}

function Row({ c, open, showMint }: { c: CoinRow; open: number; showMint: boolean }) {
  return (
    <a className="board-row" href={`#/coin/${c.devnet ?? c.mainnet}`}>
      <span className="coin">
        <CoinMark image={c.image} symbol={c.symbol} />
        <span>
          <b>{c.symbol}</b>{c.devnet && showMint && <em className="tradable">tradable</em>}
          <small>{showMint ? `${short(c.mainnet)} · ` : ""}{c.kind}</small>
        </span>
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
        <span className="num">{open || (c.devnet ? 0 : "·")}</span>
      </>}
    </a>
  );
}

// Any coin by name, ticker or mint. A pasted mint goes straight to its page.
function Search() {
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const term = q.trim();
    if (term.length < 2 || BASE58.test(term)) { setHits([]); return; }
    const t = setTimeout(() => api.search(term).then(setHits).catch(() => setHits([])), 300);
    return () => clearTimeout(t);
  }, [q]);
  useEffect(() => {
    const f = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    addEventListener("mousedown", f);
    return () => removeEventListener("mousedown", f);
  }, []);

  const go = (mint: string) => { location.hash = `#/coin/${mint}`; setOpen(false); setQ(""); };

  return (
    <div className="search" ref={box}>
      <input
        placeholder="Any Solana coin: name, ticker or mint"
        value={q}
        onFocus={() => setOpen(true)}
        onChange={e => { setQ(e.target.value); setOpen(true); }}
        onKeyDown={e => {
          if (e.key !== "Enter") return;
          const term = q.trim();
          if (BASE58.test(term)) go(term); else if (hits[0]) go(hits[0].mint);
        }}
      />
      {open && hits.length > 0 && (
        <div className="search-menu">
          {hits.map(h => (
            <button key={h.mint} onClick={() => go(h.mint)}>
              <CoinMark image={h.image} symbol={h.symbol} size={22} />
              <span><b>{h.symbol}</b> <small>{h.name}</small></span>
              <span className="num muted">{short(h.mint)}</span>
              <span className="num">{fmtUsd(h.liquidityUsd)}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
