import { useConnectedWallet } from "@solana/kit-plugin-wallet/react";
import { isAddress, type Address } from "@solana/kit";
import * as sdk from "../../clients/sdk";
import { api, fetchOptions, type CoinRow, type OptRow } from "./api";
import { client, explorerAddr } from "./client";
import { exerciseValue, fmtSol, fmtTokens, fmtUsd, fromBase, timeLeft, toSol, tokenReserve } from "./econ";
import { send } from "./tx";
import { CoinMark, useAsync } from "./ui";

export function Portfolio() {
  const wallet = useConnectedWallet(client);
  const me = wallet?.account.address;
  const coins = useAsync(() => api.coins(), [], 120_000);
  const opts = useAsync(() => fetchOptions(), [], 15_000);

  if (!me) return <section className="page"><h1>My options</h1><p className="muted">Connect a wallet to see what you've written and what you hold.</p></section>;

  const byMint = new Map((coins.data ?? []).filter(c => c.devnet).map(c => [c.devnet!, c]));
  const held = (opts.data ?? []).filter(o => o.holder === me);
  const written = (opts.data ?? []).filter(o => o.writer === me);
  const premiumsEarned = written.filter(o => !o.listed).reduce((s, o) => s + toSol(o.premiumLamports), 0);

  return (
    <section className="page portfolio">
      <h1>My options</h1>
      <div className="totals">
        <div><span>Holding</span><b>{held.length}</b></div>
        <div><span>Written</span><b>{written.length}</b></div>
        <div><span>Premiums earned on open options</span><b>{fmtSol(premiumsEarned)}</b></div>
      </div>

      <h2>Options I hold</h2>
      {held.length === 0 && <p className="muted">None yet. Buy one from any coin's order book.</p>}
      {held.map(o => <Held key={o.address} o={o} coin={byMint.get(o.mint)} reload={opts.reload} />)}

      <h2>Options I wrote</h2>
      {written.length === 0 && <p className="muted">None yet. Pick a coin and write a call on coins you hold.</p>}
      {written.map(o => <Written key={o.address} o={o} coin={byMint.get(o.mint)} reload={opts.reload} />)}
    </section>
  );
}

function head(o: OptRow, coin?: CoinRow) {
  const dec = coin?.decimals ?? 6;
  const tokens = fromBase(o.amount, dec);
  const spotSol = coin?.spotSol ?? 0;
  const strikeSol = toSol(o.strikeLamports);
  const k = spotSol > 0 ? strikeSol / (tokens * spotSol) : NaN;
  return { tokens, spotSol, strikeSol, k, sym: coin?.symbol ?? o.mint.slice(0, 4) };
}

function Held({ o, coin, reload }: { o: OptRow; coin?: CoinRow; reload: () => void }) {
  const h = head(o, coin);
  const reserve = coin?.liquidityUsd && coin.spotUsd ? tokenReserve(coin.liquidityUsd, coin.spotUsd) : 0;
  const v = exerciseValue(o.kindName, h.tokens, h.strikeSol, h.spotSol, reserve);
  const live = Number(o.expiry) > Date.now() / 1000;
  const worth = v.afterSlippage > 0;

  async function exercise() {
    const ix = o.kindName === "call"
      ? await sdk.exerciseCallIx(client.identity, o.address, o.writer, o.mint)
      : await sdk.exercisePutIx(client.identity, o.address, o.writer, o.mint);
    await send(`Exercise ${o.kindName}`, [ix], reload);
  }
  async function transfer() {
    const to = prompt("Send this option to which wallet address?")?.trim();
    if (!to) return;
    if (!isAddress(to)) { alert("That isn't a Solana address."); return; }
    await send("Transfer option", [sdk.transferHolderIx(client.identity, o.address, to as Address)], reload);
  }

  return (
    <div className={`slip big ${o.kindName}`}>
      <div className="slip-l">
        <span className="row"><CoinMark image={coin?.image} symbol={h.sym} size={22} /><b>{h.sym} {o.kindName.toUpperCase()} {h.k.toFixed(2)}x</b></span>
        <span>{fmtTokens(h.tokens)} {h.sym} for {fmtSol(h.strikeSol)} · {live ? `${timeLeft(o.expiry)} left` : "expired"}</span>
        <span className="muted">
          {o.kindName === "call" ? "You pay the strike and receive the coins." : "You hand over the coins and receive the strike."}
          {v.atLast > 0
            ? <>{" "}Worth now: <b className="up">{fmtSol(v.atLast)}</b> at last price,{" "}
                <b className={worth ? "up" : "muted"}>{fmtSol(v.afterSlippage)}</b> after pool slippage.</>
            : <>{" "}Out of the money for now: the coins are worth {fmtSol(-v.atLast)} less than the strike.</>}
        </span>
      </div>
      <div className="slip-r">
        {worth
          ? <button className={`go ${o.kindName}`} disabled={!live} onClick={exercise}>Exercise</button>
          : <button className="mini" disabled={!live} onClick={exercise}>exercise anyway</button>}
        <button className="mini" disabled={!live} onClick={transfer}>transfer</button>
      </div>
      <a className="addr-link" href={explorerAddr(o.address)} target="_blank" rel="noreferrer">↗</a>
    </div>
  );
}

function Written({ o, coin, reload }: { o: OptRow; coin?: CoinRow; reload: () => void }) {
  const h = head(o, coin);
  const expired = Number(o.expiry) <= Date.now() / 1000;
  const canReclaim = o.listed || expired;
  const status = o.listed ? (Number(o.offerDeadline) < Date.now() / 1000 ? "listed, offer lapsed" : "listed") : expired ? "expired unexercised: reclaim it" : `sold to ${o.holder.slice(0, 4)}…`;

  async function reclaim() {
    const ix = o.kindName === "call" ? await sdk.reclaimCallIx(client.identity, o.address, o.mint) : sdk.reclaimPutIx(client.identity, o.address);
    await send(o.listed ? "Cancel listing" : "Reclaim collateral", [ix], reload);
  }
  async function reprice() {
    const cur = toSol(o.premiumLamports);
    const v = prompt(`New premium in SOL (now ${cur}, floor ${toSol(o.premiumFloorLamports)})`, String(cur));
    if (!v) return;
    const lam = BigInt(Math.round(Number(v) * 1e9));
    const deadline = BigInt(Math.min(Math.floor(Date.now() / 1000) + 86400, Number(o.expiry) - 1));
    await send("Reprice", [sdk.updatePremiumIx(client.identity, o.address, lam, deadline)], reload);
  }

  return (
    <div className={`slip big ${o.kindName}`}>
      <div className="slip-l">
        <span className="row"><CoinMark image={coin?.image} symbol={h.sym} size={22} /><b>{h.sym} {o.kindName.toUpperCase()} {h.k.toFixed(2)}x</b></span>
        <span>{o.kindName === "call" ? `${fmtTokens(h.tokens)} ${h.sym} locked` : `${fmtSol(h.strikeSol)} locked`} · premium {fmtSol(toSol(o.premiumLamports))} · {expired ? "expired" : `${timeLeft(o.expiry)} left`}</span>
        <span className="muted">{status}{coin?.spotUsd ? ` · ${h.sym} now ${fmtUsd(coin.spotUsd)}` : ""}</span>
      </div>
      <div className="slip-r">
        {o.listed && <button className="mini" onClick={reprice}>reprice</button>}
        <button className="mini" disabled={!canReclaim} onClick={reclaim} title={canReclaim ? "" : "Sold options unlock at expiry"}>{o.listed ? "cancel" : "reclaim"}</button>
      </div>
      <a className="addr-link" href={explorerAddr(o.address)} target="_blank" rel="noreferrer">↗</a>
    </div>
  );
}
