import { useState } from "react";
import { useConnectedWallet } from "@solana/kit-plugin-wallet/react";
import { api } from "./api";
import { client, explorerTx } from "./client";
import { fmtTokens } from "./econ";
import { useTokenBalance } from "./CoinPage";
import { CoinMark, useAsync } from "./ui";

export function Faucet() {
  const wallet = useConnectedWallet(client);
  const me = wallet?.account.address;
  const coins = useAsync(() => api.coins(), []);
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<{ sig?: string; err?: string; minted?: { symbol: string; amount: number }[]; sol?: number }>({});

  async function drip() {
    if (!me) return;
    setBusy(true); setRes({});
    try { const r = await api.faucet(me); setRes({ sig: r.signature, minted: r.minted, sol: r.sol }); }
    catch (e: any) { setRes({ err: e?.message ?? String(e) }); }
    setBusy(false);
  }

  return (
    <section className="page faucet">
      <h1>Demo faucet</h1>
      <p>
        On devnet every coin here is a stand in: a token we minted whose price, volatility and pool depth come live from the
        real mainnet coin on CoinGecko. The faucet sends you about $500 worth of each, plus a little devnet SOL for fees,
        so you can try both sides.
      </p>
      <ol className="steps">
        <li>Switch your wallet to <b>devnet</b> (Phantom: Settings, Developer settings, Testnet mode).</li>
        <li>Connect, then press the button below.</li>
        <li>Need more SOL to write puts? <a href="https://faucet.solana.com" target="_blank" rel="noreferrer">faucet.solana.com</a> gives up to 5 devnet SOL.</li>
      </ol>
      <button className="go call" disabled={!me || busy} onClick={drip}>{!me ? "Connect a wallet first" : busy ? "Minting…" : "Send me demo coins"}</button>
      {res.err && <p className="err">{res.err}</p>}
      {res.sig && <p className="ok">Sent. <a href={explorerTx(res.sig)} target="_blank" rel="noreferrer">View transaction ↗</a></p>}

      <div className="faucet-list">
        {(coins.data ?? []).filter(c => c.devnet).map(c => <Bal key={c.devnet} owner={me} mint={c.devnet!} symbol={c.symbol} image={c.image} kind={c.kind} />)}
      </div>
    </section>
  );
}

function Bal({ owner, mint, symbol, image, kind }: { owner?: string; mint: string; symbol: string; image?: string | null; kind: string }) {
  const b = useTokenBalance(owner, mint);
  return (
    <a className="faucet-row" href={`#/coin/${mint}`}>
      <CoinMark image={image} symbol={symbol} />
      <span><b>{symbol}</b><small>{kind}</small></span>
      <span className="num">{owner ? fmtTokens(b.data ?? 0) : "·"}</span>
    </a>
  );
}
