// Devnet operations: the faucet and the auto pricer. Both sign with keys/ops.json,
// a devnet-only key that is the stand-in mints' authority and every auto-priced listing's pricer.
import { readFileSync, existsSync } from "node:fs";
import {
  createClient, createKeyPairSignerFromBytes, lamports, sequentialInstructionPlan, singleInstructionPlan, type Address, type KeyPairSigner,
} from "@solana/kit";
import { pollingRpc as solanaRpc } from "../shared/pollingRpc";
import { signer } from "@solana/kit-plugin-signer";
import { getMintToATAInstructionPlan } from "@solana-program/token";
import { getTransferSolInstruction } from "@solana-program/system";
import { getOptDecoder, getOptSize, OptKind, OptState, PROGRAM_ID, updatePremiumIx, type Opt } from "../clients/sdk";
import { market, price, type Market } from "../pricing/engine";

import { installRpcRetry } from "../shared/retryFetch";

export const RPC_URL = process.env.RPC_URL ?? "https://api.devnet.solana.com";
installRpcRetry(RPC_URL);
const OPS_PATH = new URL("../keys/ops.json", import.meta.url).pathname;

export async function loadSigner(path: string): Promise<KeyPairSigner> {
  return createKeyPairSignerFromBytes(new Uint8Array(JSON.parse(readFileSync(path, "utf8"))));
}

let opsClient: Awaited<ReturnType<typeof makeClient>> | null = null;
async function makeClient(s: KeyPairSigner) {
  return createClient().use(signer(s)).use(solanaRpc({ rpcUrl: RPC_URL, transactionConfig: { version: 0 } }));
}
export async function ops() {
  if (opsClient) return opsClient;
  if (!existsSync(OPS_PATH)) return null;
  opsClient = await makeClient(await loadSigner(OPS_PATH));
  return opsClient;
}

type Coin = { symbol: string; mainnet: string; devnet: string | null; decimals?: number };

// ---------- faucet ----------

const lastDrip = new Map<string, number>();
const USD_PER_COIN = 500;

export async function faucet(owner: Address, coins: Coin[], marketOf: (t: string) => Promise<Market>) {
  const c = await ops();
  if (!c) throw new Error("Faucet is not set up on this server (no keys/ops.json).");
  const last = lastDrip.get(owner) ?? 0;
  if (Date.now() - last < 10 * 60_000) throw new Error("One drip per wallet every 10 minutes.");
  lastDrip.set(owner, Date.now());

  const minted: { symbol: string; amount: number }[] = [];
  const plans = [];
  for (const coin of coins.filter(x => x.devnet)) {
    const m = await marketOf(coin.mainnet);
    const dec = coin.decimals ?? 6;
    const tokens = Math.round(USD_PER_COIN / m.spotUsd);
    minted.push({ symbol: coin.symbol, amount: tokens });
    plans.push(getMintToATAInstructionPlan({
      payer: c.payer, ata: await ataOf(owner, coin.devnet as Address), owner, mint: coin.devnet as Address,
      mintAuthority: c.payer, amount: BigInt(tokens) * 10n ** BigInt(dec), decimals: dec,
    }));
  }
  // a little SOL for fees, if the ops wallet can spare it
  let sol = 0;
  const opsBal = (await c.rpc.getBalance(c.payer.address).send()).value;
  if (opsBal > 2_000_000_000n) sol = 0.2;
  // One plan for everything, so the planner packs it into as few transactions as fit:
  // public devnet refuses the websocket when a drip opens six confirmations at once.
  if (sol) plans.push(singleInstructionPlan(getTransferSolInstruction({ source: c.payer, destination: owner, amount: lamports(BigInt(sol * 1e9)) })));
  const result: any = await c.sendTransactions(sequentialInstructionPlan(plans));
  const sigs: string[] = [];
  const walk = (r: any) => { if (r?.context?.signature) sigs.push(r.context.signature); (r?.plans ?? []).forEach(walk); };
  walk(result);
  const last_ = { context: { signature: sigs[sigs.length - 1] } };
  return { signature: last_?.context?.signature ?? "", minted, sol };
}

async function ataOf(owner: Address, mint: Address) {
  const { findAssociatedTokenPda, TOKEN_PROGRAM_ADDRESS } = await import("@solana-program/token");
  const [a] = await findAssociatedTokenPda({ owner, mint, tokenProgram: TOKEN_PROGRAM_ADDRESS });
  return a;
}

// ---------- auto pricer ----------

// Every minute: for each listed option that names us as pricer, recompute fair value at its
// strike and time left, and push the new premium if it moved more than 2% or the offer is about to lapse.
export function startPricer(coins: Coin[], marketOf: (t: string) => Promise<Market>, log = console.log) {
  const tick = async () => {
    const c = await ops();
    if (!c) return;
    try {
      const accs: any[] = await c.rpc.getProgramAccounts(PROGRAM_ID, {
        encoding: "base64",
        filters: [{ dataSize: BigInt(getOptSize()) }, { memcmp: { offset: 8n + 1n + 32n * 3n + 8n * 5n, bytes: c.payer.address, encoding: "base58" } }],
      }).send();
      const now = Math.floor(Date.now() / 1000);
      const dec = getOptDecoder();
      for (const a of accs) {
        const o: Opt = dec.decode(Buffer.from(a.account.data[0], "base64"));
        if (o.state !== OptState.Listed || Number(o.expiry) <= now + 120) continue;
        const coin = coins.find(x => x.devnet === o.mint);
        if (!coin) continue;
        const m = await marketOf(coin.mainnet);
        const tokens = Number(o.amount) / 10 ** (coin.decimals ?? 6);
        const notionalSol = tokens * m.spotSol;
        const k = (Number(o.strikeLamports) / 1e9) / notionalSol;
        const days = Math.max(1, (Number(o.expiry) - now) / 86400);
        const q = price(m, o.kind === OptKind.Call ? "call" : "put", k, Math.round(days));
        let next = BigInt(Math.round(q.premiumPct / 100 * notionalSol * 1e9));
        if (next < o.premiumFloorLamports) next = o.premiumFloorLamports;
        const moved = Math.abs(Number(next - o.premiumLamports)) > Number(o.premiumLamports) * 0.02;
        const lapsing = Number(o.offerDeadline) < now + 600;
        if (!moved && !lapsing) continue;
        const deadline = BigInt(Math.min(now + 3600, Number(o.expiry) - 60));
        await c.sendTransaction([updatePremiumIx(c.payer, a.pubkey, next, deadline)]);
        log(`repriced ${coin.symbol} ${a.pubkey.slice(0, 6)}: ${Number(o.premiumLamports) / 1e9} -> ${Number(next) / 1e9} SOL`);
      }
    } catch (e: any) {
      log("pricer error:", e?.message ?? e);
    }
  };
  tick();
  return setInterval(tick, Number(process.env.PRICER_MS ?? 60_000));
}
