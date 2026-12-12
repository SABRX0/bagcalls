import { useEffect, useState } from "react";
import { useConnect, useConnectedWallet, useDisconnect, useWallets, WalletReadyGate } from "@solana/kit-plugin-wallet/react";
import { client } from "./client";
import { fmtSol, toSol } from "./econ";

function useSolBalance(addr?: string) {
  const [lamports, setL] = useState<bigint | null>(null);
  useEffect(() => {
    if (!addr) { setL(null); return; }
    let live = true;
    const tick = () => client.rpc.getBalance(addr as any, { commitment: "confirmed" }).send().then((r: any) => live && setL(r.value)).catch(() => {});
    tick();
    const t = setInterval(tick, 8000);
    return () => { live = false; clearInterval(t); };
  }, [addr]);
  return lamports;
}

function WalletButton() {
  const wallets = useWallets(client);
  const connected = useConnectedWallet(client);
  const { dispatch: connect } = useConnect(client);
  const { dispatch: disconnect } = useDisconnect(client);
  const [open, setOpen] = useState(false);
  const addr = connected?.account.address;
  const bal = useSolBalance(addr);

  if (connected && addr) {
    return (
      <button className="wallet on" onClick={() => disconnect()} title="Disconnect">
        <span className="bal">{bal == null ? "…" : fmtSol(toSol(bal), 2)}</span>
        <span className="addr">{addr.slice(0, 4)}…{addr.slice(-4)}</span>
      </button>
    );
  }
  return (
    <div className="wallet-pick">
      <button className="wallet" onClick={() => setOpen(o => !o)}>Connect wallet</button>
      {open && (
        <div className="wallet-menu">
          {wallets.length === 0 && <p>No Solana wallet found. Install Phantom, Backpack or Solflare and switch it to devnet.</p>}
          {wallets.length > 0 && <p className="safe">Devnet only. Every transaction is built for devnet, so it can't move mainnet funds, and this app never asks you to sign a message.</p>}
          {wallets.map(w => (
            <button key={w.name} onClick={() => { setOpen(false); connect(w); }}>
              {w.icon && <img src={w.icon} alt="" />}{w.name}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function Header({ route }: { route: string }) {
  const nav = [["", "Markets"], ["book", "My options"], ["faucet", "Demo faucet"]];
  return (
    <header className="top">
      <a href="#/" className="brand">
        <span className="word">bag calls</span>
        <span className="net">devnet</span>
      </a>
      <nav>
        {nav.map(([r, label]) => (
          <a key={r} href={`#/${r}`} className={route === r || (r === "" && route === "coin") ? "on" : ""}>{label}</a>
        ))}
      </nav>
      <WalletReadyGate client={client} fallback={<button className="wallet" disabled>Finding wallets…</button>}>
        <WalletButton />
      </WalletReadyGate>
    </header>
  );
}
