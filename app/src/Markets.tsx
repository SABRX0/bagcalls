import { useEffect, useRef, useState } from "react";
import { api, fetchOptions, priceRows, type CoinRow, type SearchHit } from "./api";
import { fmtBig, fmtChange, fmtPct, fmtUsd, odds } from "./econ";
import { CoinMark, useAsync, VolBar } from "./ui";

type Tab = "demo" | "trending" | "large" | "mid" | "tail";
const TABS: [Tab, string, string][] = [
  ["demo", "Demo coins", "Six coins with devnet stand ins, ready to trade."],
  ["trending", "Trending", "CoinGecko's trending Solana pools, at least a week old and worth $1M or more, ranked by what a call writer earns this week."],
  ["large", "Large caps", "Solana coins and memecoins worth $100M or more, biggest first. Bridged coins, stablecoins and staked SOL left out."],
  ["mid", "Mid caps", "The same coins between $10M and $100M, biggest first."],
  ["tail", "Long tail", "$1M to $10M. Most aren't on CoinGecko's main site, so these come from its onchain pool screen: a week or older, $20k+ liquidity, passing GT score and honeypot checks. Ranked by what a call writer earns this week."],
];
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const short = (m: string) => `${m.slice(0, 4)}…${m.slice(-4)}`;

export function Markets() {
  const [tab, setTab] = useState<Tab>(() => {
    const t = sessionStorage.getItem("tab") as Tab;
    return TABS.some(x => x[0] === t) ? t : "demo";
  });
  useEffect(() => sessionStorage.setItem("tab", tab), [tab]);
  const rows = useAsync(async () => {
    const out = await priceRows(tab === "demo" ? await api.coins() : await api.discover(tab));
    // size tabs read biggest first; the rest lead with the best weekly income for a call writer
    if (tab === "large" || tab === "mid") return out.sort((a, b) => (b.mcapUsd ?? -1) - (a.mcapUsd ?? -1));
    if (tab === "demo") return out;
    return out.sort((a, b) => (b.call?.premiumPct ?? -1) - (a.call?.premiumPct ?? -1));
  }, [tab], 120_000);
  const opts = useAsync(() => fetchOptions(), [], 30_000);
  const openBy = (mint?: string | null) => (mint ? (opts.data ?? []).filter(o => o.listed && o.mint === mint).length : 0);

  return (
    <section className="markets">
      <div className="hero">
        <h1>Options on any Solana coin</h1>
        <p>
          Lock a coin you hold and sell a week of its upside for SOL, paid now. Or pay a small premium for the upside, or for a floor.
          Prices come from each coin's own CoinGecko history. Settlement hands over the real coins, so there is no oracle and no liquidation.
        </p>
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
          <span>Coin</span><span>Price, 30 days</span><span>Market cap</span><span>24h volume</span>
          <span>Buyers / sellers, 24h</span><span>Volatility, a year</span>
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
        <span className="num">{fmtUsd(c.spotUsd!)}<small className={c.change30d! >= 0 ? "up" : "down"}>{fmtChange(c.change30d!)}</small></span>
        <span className="num">{fmtBig(c.mcapUsd)}</span>
        <span className="num">{fmtBig(c.volume24hUsd)}</span>
        <Crowd buyers={c.buyers24h} sellers={c.sellers24h} />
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

// Unique wallets on each side over 24 hours, and which side is heavier
function Crowd({ buyers = 0, sellers = 0 }: { buyers?: number; sellers?: number }) {
  if (!buyers && !sellers) return <span className="num muted">n/a</span>;
  const b = buyers / (buyers + sellers);
  return (
    <span className="crowd num">
      <span><b className="up">{buyers.toLocaleString()}</b> / <b className="down">{sellers.toLocaleString()}</b></span>
      <i><em style={{ width: `${b * 100}%` }} /></i>
    </span>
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
