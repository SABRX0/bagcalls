import { useCallback, useEffect, useMemo, useState } from "react";
import type { Address } from "@solana/kit";
import { useConnectedWallet } from "@solana/kit-plugin-wallet/react";
import * as sdk from "../../clients/sdk";
import { api, fetchOptions, ladderOf, quoteOf, type Kind, type Ladder, type Market, type OptRow, type Rung } from "./api";
import { client, explorerAddr } from "./client";
import { buyCostSol, fmtPct, fmtSol, fmtTokens, fmtUsd, fmtChange, fromBase, odds, sellProceedsSol, terms, timeLeft, toBase, toLamports, toSol, tokenReserve } from "./econ";
import { send } from "./tx";
import { Chart, CoinMark, useAsync, VolBar, Warnings } from "./ui";

const EXPIRIES = [1, 3, 7, 14, 30];
const DECIMALS_DEFAULT = 6;

export function useTokenBalance(owner?: string, mint?: string, decimals = DECIMALS_DEFAULT) {
  return useAsync(async () => {
    if (!owner || !mint) return 0;
    const a = await sdk.ata(owner as Address, mint as Address);
    try {
      const r = await client.rpc.getTokenAccountBalance(a).send();
      return Number(r.value.amount) / 10 ** decimals;
    } catch { return 0; }
  }, [owner, mint], 15_000);
}

async function treasury(): Promise<Address> {
  const cfg = await sdk.fetchConfig(client.rpc, await sdk.findConfigPda());
  return cfg.data.treasury;
}

export function CoinPage({ token }: { token: string }) {
  const mk = useAsync(() => api.market(token), [token], 120_000);
  const [kind, setKind] = useState<Kind>("call");
  const [days, setDays] = useState(7);
  // priced here in the browser from the market the server sent
  const ladder = useMemo(() => (mk.data?.market ? ladderOf(mk.data.market, kind, days) : undefined), [mk.data, kind, days]);
  const [strike, setStrike] = useState<number | null>(null);
  useEffect(() => { setStrike(null); }, [kind, days]);
  const chosen = strike ?? ladder?.suggested ?? null;
  const rung = ladder?.rungs.find(r => r.strikeMult === chosen) ?? null;

  const m = mk.data?.market, coin = mk.data?.coin;
  const mint = coin?.devnet ?? null;
  const book = useAsync(() => (mint ? fetchOptions(mint) : Promise.resolve([] as OptRow[])), [mint], 20_000);

  if (mk.error) return <p className="err page">Couldn't load this coin: {mk.error}</p>;
  if (!m) return <p className="page loading">Reading {token.slice(0, 6)}… from CoinGecko</p>;

  const reserve = tokenReserve(m.liquidityAllUsd ?? m.pool.liquidityUsd, m.spotUsd);
  const h = m.holders;
  const strikeLines = rung ? [{ price: rung.strikeUsd, tone: kind, label: `${kind} strike ${rung.strikeMult}x` }] : [];

  return (
    <section className="coinpage">
      <div className="coin-head">
        <CoinMark image={m.safety.image} symbol={m.safety.symbol} size={44} />
        <div>
          <h1>{m.safety.symbol} <small>{m.safety.name}</small></h1>
          <p className="sub">{coin?.kind ?? "Solana token"} · priced from {m.pool.name} on {m.pool.dex}</p>
        </div>
        <div className="px">
          <b>{fmtUsd(m.spotUsd)}</b>
          <span>{fmtSol(m.spotSol, 8)} · <em className={m.change30d >= 0 ? "up" : "down"}>{fmtChange(m.change30d)} in 30 days</em></span>
        </div>
      </div>

      <div className="facts">
        <div><span>Volatility</span><VolBar vol={m.volAnnual} /></div>
        <div><span>Liquidity, {m.poolCount} pool{m.poolCount === 1 ? "" : "s"}</span><b>{fmtUsd(m.liquidityAllUsd)}</b></div>
        <div><span>24h volume</span><b>{fmtUsd(m.pool.volume24hUsd)}</b></div>
        <div><span>Best hour</span><b className="up">{fmtChange(m.biggestHourUp)}</b></div>
        <div><span>Worst hour</span><b className="down">{fmtChange(m.biggestHourDown)}</b></div>
        <div><span>Holders</span><b>{m.safety.holders?.toLocaleString() ?? "n/a"}</b></div>
        <div><span>Top 10 hold</span><b>{m.safety.top10Pct != null ? fmtPct(m.safety.top10Pct) : "n/a"}</b></div>
        <div><span>Largest wallet, not a pool</span><b className={h?.whalePct != null && h.whalePct >= 15 ? "down" : ""}>{h?.whalePct != null ? fmtPct(h.whalePct, 1) : "n/a"}</b></div>
        <div><span>Holders, last 7 days</span><b className={h?.holders7dPct == null ? "" : h.holders7dPct >= 0 ? "up" : "down"}>{h?.holders7dPct != null ? fmtChange(h.holders7dPct / 100) : "n/a"}</b></div>
        <div><span>Mint / freeze</span><b className={m.safety.mintAuthority || m.safety.freezeAuthority ? "down" : "up"}>{m.safety.mintAuthority ? "mint live" : "renounced"} / {m.safety.freezeAuthority ? "freeze live" : "none"}</b></div>
      </div>
      <Warnings list={m.warnings} />

      <div className="coin-grid">
        <div className="left">
          <div className="panel">
            <Chart closes={m.closes} spot={m.spotUsd} strikes={strikeLines} />
            <p className="axis">Last 30 days, hourly, log scale</p>
          </div>

          <div className="panel">
            <div className="controls">
              <div className="seg">
                <button className={kind === "call" ? "on callc" : ""} onClick={() => setKind("call")}>Calls</button>
                <button className={kind === "put" ? "on putc" : ""} onClick={() => setKind("put")}>Puts</button>
              </div>
              <div className="seg small">
                {EXPIRIES.map(d => <button key={d} className={days === d ? "on" : ""} onClick={() => setDays(d)}>{d}d</button>)}
              </div>
            </div>
            <LadderTable ladder={ladder} chosen={chosen} onPick={setStrike} spotUsd={m.spotUsd} loading={mk.loading} />
            <p className="fine">
              {kind === "call"
                ? "A call pays the buyer if the coin ends above the strike. The writer keeps the premium either way."
                : "A put pays the buyer if the coin ends below the strike. The writer is paid to promise to buy at that price."}
              {" "}Fair value is the higher of Black Scholes on recent volatility and 20,000 replays of this coin's own hourly moves.
            </p>
          </div>

          <div className="panel sources">
            <h3>Where these numbers come from</h3>
            <p className="fine">Every figure on this page is built from CoinGecko's onchain API, fetched for this exact mint and refreshed every two minutes.</p>
            <ul>
              <li><code>tokens/&#123;mint&#125;/pools</code><span>every pool, deepest one picked for history, all of them summed for exit depth</span></li>
              <li><code>pools/&#123;pool&#125;/ohlcv/hour</code><span>{m.hoursOfData} hourly candles feeding the volatility and the replay</span></li>
              <li><code>tokens/&#123;mint&#125;/info</code><span>mint and freeze authority, honeypot flag, holder count, GT score</span></li>
              <li><code>tokens/&#123;mint&#125;/top_holders</code><span>the largest wallet that isn't a pool, the one that can gap a strike</span></li>
              <li><code>tokens/&#123;mint&#125;/holders_chart</code><span>whether the holder base is growing or leaving</span></li>
              <li><code>simple/price</code><span>SOL in dollars, since strikes and premiums settle in SOL</span></li>
            </ul>
          </div>
        </div>

        <div className="right">
          {mint
            ? <WriteTicket kind={kind} days={days} rung={rung} mint={mint} symbol={m.safety.symbol} spotSol={m.spotSol} spotUsd={m.spotUsd} reserve={reserve} decimals={coin?.decimals ?? DECIMALS_DEFAULT} onDone={book.reload} />
            : <StandinTicket token={token} symbol={m.safety.symbol} onDone={mk.reload} />}
          <Book rows={book.data ?? []} token={token} market={m} symbol={m.safety.symbol} spotSol={m.spotSol} reserve={reserve} decimals={coin?.decimals ?? DECIMALS_DEFAULT} onDone={book.reload} />
        </div>
      </div>
    </section>
  );
}

// A coin found through search or the live lists has no devnet twin yet. One tap mints one,
// tracked to the real coin's CoinGecko price, and sends this wallet $500 of it.
function StandinTicket({ token, symbol, onDone }: { token: string; symbol: string; onDone: () => void }) {
  const wallet = useConnectedWallet(client);
  const me = wallet?.account.address;
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  async function make() {
    if (!me) return;
    setBusy(true); setErr("");
    try { await api.standin(me, token); onDone(); }
    catch (e: any) { setErr(e?.message ?? String(e)); }
    setBusy(false);
  }
  return (
    <div className="ticket standin">
      <div className="stub"><span>DEVNET</span><b>ADD</b><span>{symbol}</span></div>
      <div className="ticket-body">
        <p>{symbol} is priced live, but it only exists on mainnet. Add it to the demo and we mint a devnet twin that carries its real CoinGecko price, then send you $500 of it to write options with.</p>
        <p className="fine">Needs a week of history, $1M of market cap and $10k of liquidity.</p>
        <button className="go call" disabled={!me || busy} onClick={make}>{!me ? "Connect a wallet" : busy ? "Minting on devnet…" : `Add ${symbol} and send me some`}</button>
        {err && <p className="err">{err}</p>}
      </div>
    </div>
  );
}

function LadderTable({ ladder, chosen, onPick, spotUsd, loading }: { ladder?: Ladder; chosen: number | null; onPick: (k: number) => void; spotUsd: number; loading: boolean }) {
  if (!ladder) return <p className="loading">{loading ? "Simulating 20,000 weeks of this coin…" : "No prices"}</p>;
  return (
    <table className={`ladder ${ladder.kind}`}>
      <thead><tr><th>Strike</th><th>Price there</th><th>Premium</th><th>Pays out</th><th>Textbook / history</th></tr></thead>
      <tbody>
        {ladder.rungs.map(r => (
          <tr key={r.strikeMult} className={`${r.strikeMult === chosen ? "on" : ""} ${r.premiumPct < 0.05 ? "dead" : ""}`} onClick={() => onPick(r.strikeMult)}>
            <td><b>{r.strikeMult}x</b>{r.strikeMult === ladder.suggested && <span className="tag">suggested</span>}</td>
            <td>{fmtUsd(r.strikeMult * spotUsd)}</td>
            <td><b>{fmtPct(r.premiumPct, r.premiumPct < 1 ? 2 : 1)}</b></td>
            <td>{odds(r.pItm)}</td>
            <td className="muted">{fmtPct(r.bsPct, 1)} / {fmtPct(r.bootPct, 1)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function WriteTicket(p: { kind: Kind; days: number; rung: Rung | null; mint: string; symbol: string; spotSol: number; spotUsd: number; reserve: number; decimals: number; onDone: () => void }) {
  const wallet = useConnectedWallet(client);
  const me = wallet?.account.address;
  const bal = useTokenBalance(me, p.mint, p.decimals);
  const [qty, setQty] = useState("");
  const [lots, setLots] = useState(1);
  const [premOverride, setPremOverride] = useState<string>("");
  const [auto, setAuto] = useState(true);
  const pricer = useAsync(() => fetch("/api/config").then(r => r.json()).catch(() => ({})), []);
  useEffect(() => setPremOverride(""), [p.rung?.strikeMult, p.kind, p.days]);

  const tokens = Number(qty) || 0;
  const premiumPct = premOverride !== "" ? Number(premOverride) : p.rung?.premiumPct ?? 0;
  const t = p.rung ? terms(tokens, p.spotSol, p.rung.strikeMult, premiumPct) : null;
  const expiryDate = new Date(Date.now() + p.days * 86400_000);
  const tooBig = tokens > p.reserve / 9;
  const lacking = p.kind === "call" && bal.data != null && tokens > bal.data;
  // Testing a call needs the coin. One tap mints $500 of this devnet twin (plus fee SOL if the wallet is empty).
  const [drip, setDrip] = useState<{ busy: boolean; msg: string }>({ busy: false, msg: "" });
  const getSome = useCallback(async () => {
    if (!me) return;
    setDrip({ busy: true, msg: "" });
    try {
      const r = await api.standin(me, p.mint);
      setDrip({ busy: false, msg: `Sent ${fmtTokens(r.minted)} ${p.symbol}${r.sol ? ` and ${r.sol} SOL for fees` : ""}.` });
      bal.reload();
    } catch (e: any) { setDrip({ busy: false, msg: e?.message ?? String(e) }); }
  }, [me, p.mint, p.symbol, bal]);
  useEffect(() => setDrip({ busy: false, msg: "" }), [me, p.mint]);
  const showDrip = !!me && p.kind === "call" && bal.data != null && (bal.data === 0 || lacking);

  async function write() {
    if (!t || !p.rung || !me) return;
    const writer = client.identity;
    const now = BigInt(Math.floor(Date.now() / 1000));
    const expiry = now + BigInt(p.days * 86400);
    const perLot = tokens / lots;
    const lotTerms = terms(perLot, p.spotSol, p.rung.strikeMult, premiumPct);
    const pricerAddr = auto && pricer.data?.pricer ? pricer.data.pricer as Address : sdk.NO_PRICER;
    const ixs = [];
    for (let i = 0; i < lots; i++) {
      const params: sdk.WriteParams = {
        writer, mint: p.mint as Address, nonce: BigInt(Date.now()) * 10n + BigInt(i),
        amount: toBase(perLot, p.decimals), strikeLamports: toLamports(lotTerms.strikeSol),
        premiumLamports: toLamports(lotTerms.premiumSol), premiumFloorLamports: toLamports(lotTerms.premiumSol * 0.7),
        pricer: pricerAddr, offerDeadline: now + (auto ? 3600n : BigInt(p.days * 86400) - 60n), expiry,
      };
      ixs.push(p.kind === "call" ? await sdk.writeCallIx(params) : await sdk.writePutIx(params));
    }
    await send(`Write ${lots} ${p.kind}${lots > 1 ? "s" : ""}`, ixs, () => { setQty(""); p.onDone(); bal.reload(); });
  }

  return (
    <div className={`ticket ${p.kind}`}>
      <div className="stub">
        <span>WRITE</span><b>{p.kind === "call" ? "CALL" : "PUT"}</b><span>{p.symbol}</span>
      </div>
      <div className="ticket-body">
        <label>
          <span>{p.kind === "call" ? `${p.symbol} to lock` : `${p.symbol} you'd buy`}</span>
          <div className="inrow">
            <input inputMode="decimal" placeholder="0" value={qty} onChange={e => setQty(e.target.value.replace(/[^0-9.]/g, ""))} />
            {p.kind === "call" && bal.data != null && <button className="mini" onClick={() => setQty(String(Math.floor(bal.data!)))}>max {fmtTokens(bal.data)}</button>}
          </div>
        </label>
        {(showDrip || drip.msg) && (
          <div className="drip">
            {showDrip && <span>{bal.data === 0 ? `You hold no ${p.symbol} on devnet.` : `Not enough ${p.symbol}.`}</span>}
            {showDrip && <button className="mini" disabled={drip.busy} onClick={getSome}>{drip.busy ? "Minting…" : `Get $500 of ${p.symbol}`}</button>}
            {drip.msg && <em>{drip.msg}</em>}
          </div>
        )}
        <div className="two">
          <label><span>Strike</span><output>{p.rung ? `${p.rung.strikeMult}x · ${fmtUsd(p.rung.strikeUsd)}` : "pick one"}</output></label>
          <label><span>Expires</span><output>{expiryDate.toLocaleDateString(undefined, { day: "numeric", month: "short" })} · {p.days}d</output></label>
        </div>
        <div className="two">
          <label><span>Premium, % of value</span>
            <input inputMode="decimal" value={premOverride !== "" ? premOverride : p.rung ? p.rung.premiumPct.toFixed(2) : ""} onChange={e => setPremOverride(e.target.value.replace(/[^0-9.]/g, ""))} />
          </label>
          <label><span>Split into lots</span>
            <select value={lots} onChange={e => setLots(Number(e.target.value))}>{[1, 2, 3, 5, 10].map(n => <option key={n}>{n}</option>)}</select>
          </label>
        </div>
        <label className="check">
          <input type="checkbox" checked={auto} onChange={e => setAuto(e.target.checked)} />
          <span>Auto price. Our pricer reprices every minute from live data, never below 70% of today's premium. It can't touch your {p.kind === "call" ? "coins" : "SOL"}.</span>
        </label>

        {t && tokens > 0 && (
          <div className="plain">
            {p.kind === "call" ? <>
              <p>You lock <b>{fmtTokens(tokens)} {p.symbol}</b> and get <b>{fmtSol(t.premiumSol)}</b> the moment someone buys.</p>
              <p>If {p.symbol} is above <b>{fmtUsd(p.rung!.strikeUsd)}</b> before {expiryDate.toLocaleDateString(undefined, { day: "numeric", month: "short" })}, the buyer can take your coins for <b>{fmtSol(t.strikeSol)}</b>. Otherwise they come back to you.</p>
            </> : <>
              <p>You lock <b>{fmtSol(t.strikeSol)}</b> and get <b>{fmtSol(t.premiumSol)}</b> the moment someone buys.</p>
              <p>If {p.symbol} is below <b>{fmtUsd(p.rung!.strikeUsd)}</b> before {expiryDate.toLocaleDateString(undefined, { day: "numeric", month: "short" })}, the buyer can sell you <b>{fmtTokens(tokens)} {p.symbol}</b> for that SOL. Otherwise it comes back to you.</p>
            </>}
            {tooBig && <p className="warn">That's more than the pool can absorb at 10% impact. A buyer may struggle to {p.kind === "call" ? "sell" : "source"} that many coins.</p>}
          </div>
        )}
        <button className={`go ${p.kind}`} disabled={!me || !t || tokens <= 0 || lacking || !p.rung} onClick={write}>
          {!me ? "Connect a wallet" : lacking ? `You hold ${fmtTokens(bal.data ?? 0)} ${p.symbol}` : t && tokens > 0 ? `Write and list for ${fmtSol(t.premiumSol)}` : "Enter an amount"}
        </button>
      </div>
    </div>
  );
}

function Book(p: { rows: OptRow[]; token: string; market: Market; symbol: string; spotSol: number; reserve: number; decimals: number; onDone: () => void }) {
  const wallet = useConnectedWallet(client);
  const me = wallet?.account.address;
  const listed = p.rows.filter(o => o.listed && Number(o.expiry) > Date.now() / 1000);
  const sold = p.rows.filter(o => !o.listed).length;
  const [fair, setFair] = useState<Record<string, number>>({});

  // Fair premium for each listing at its own strike and time left, so the book can say cheap or rich.
  useEffect(() => {
    let live = true;
    (async () => {
      const out: Record<string, number> = {};
      for (const o of listed.slice(0, 20)) {
        const tokens = fromBase(o.amount, p.decimals);
        const k = toSol(o.strikeLamports) / (tokens * p.spotSol);
        const daysLeft = Math.max(1, Math.ceil((Number(o.expiry) - Date.now() / 1000) / 86400));
        try {
          const q = quoteOf(p.market, o.kindName, Number(k.toFixed(3)), daysLeft);
          out[o.address] = (q.fairPct / 100) * tokens * p.spotSol;
        } catch {}
      }
      if (live) setFair(out);
    })();
    return () => { live = false; };
  }, [listed.map(o => o.address + o.premiumLamports).join(","), p.spotSol]);

  async function buy(o: OptRow) {
    if (!me) return;
    await send(`Buy ${o.kindName}`, [await sdk.buyIx(client.identity, o.address, o.writer, await treasury(), o.premiumLamports)], p.onDone);
  }

  return (
    <div className="book">
      <h3>Order book <small>{listed.length} for sale · {sold} sold</small></h3>
      {listed.length === 0 && <p className="muted">Nothing listed yet. Write the first one.</p>}
      {listed.sort((a, b) => Number(a.premiumLamports) - Number(b.premiumLamports)).map(o => {
        const tokens = fromBase(o.amount, p.decimals);
        const k = toSol(o.strikeLamports) / (tokens * p.spotSol);
        const ask = toSol(o.premiumLamports);
        const f = fair[o.address];
        const verdict = f == null ? null : ask < f * 0.9 ? "cheap" : ask > f * 1.3 ? "rich" : "fair";
        const lapsed = Number(o.offerDeadline) < Date.now() / 1000;
        const mine = o.writer === me;
        const payoff = o.kindName === "call"
          ? `pays if above ${k.toFixed(2)}x`
          : `pays if below ${k.toFixed(2)}x`;
        return (
          <div key={o.address} className={`slip ${o.kindName}`}>
            <div className="slip-l">
              <b>{o.kindName.toUpperCase()} {k.toFixed(2)}x</b>
              <span>{fmtTokens(tokens)} {p.symbol} · {timeLeft(o.expiry)} left</span>
              <span className="muted">{payoff} · strike {fmtSol(toSol(o.strikeLamports))}</span>
            </div>
            <div className="slip-r">
              <b>{fmtSol(ask)}</b>
              {verdict && <span className={`badge ${verdict}`}>{verdict}{f != null ? ` · worth ${fmtSol(f)}` : ""}</span>}
              {mine
                ? <button className="mini" onClick={async () => send("Cancel listing", [o.kindName === "call" ? await sdk.reclaimCallIx(client.identity, o.address, o.mint) : sdk.reclaimPutIx(client.identity, o.address)], p.onDone)}>cancel</button>
                : <button className={`mini go ${o.kindName}`} disabled={!me || lapsed} onClick={() => buy(o)}>{lapsed ? "repricing" : "buy"}</button>}
            </div>
            <a className="addr-link" href={explorerAddr(o.address)} target="_blank" rel="noreferrer">↗</a>
          </div>
        );
      })}
      {p.reserve > 0 && listed.length > 0 && (
        <p className="fine">Exit depth: the pool takes about {fmtTokens(p.reserve / 9)} {p.symbol} (◎{(p.reserve / 9 * p.spotSol).toFixed(0)}) at under 10% price impact. Options bigger than that are harder to cash out after exercise.</p>
      )}
    </div>
  );
}
