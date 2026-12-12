// Devnet operations: the faucet, coins on demand and the auto pricer. All sign with the ops key, a
// devnet-only key that is the stand-in mints' authority and every auto-priced listing's pricer.
// Runtime neutral: the Bun server and the Cloudflare Worker hand in the key bytes and a Store.
import {
  createClient, createKeyPairSignerFromBytes, generateKeyPairSigner, lamports, sequentialInstructionPlan, singleInstructionPlan, type Address, type KeyPairSigner,
} from "@solana/kit";
import { pollingRpc as solanaRpc } from "../shared/pollingRpc";
import { signer } from "@solana/kit-plugin-signer";
import { getCreateMintInstructionPlan, getMintToATAInstructionPlan } from "@solana-program/token";
import { getTransferSolInstruction } from "@solana-program/system";
import { getOptDecoder, getOptSize, OptKind, OptState, PROGRAM_ID, updatePremiumIx, type Opt } from "../clients/sdk";
import { bootstrapEnds, price, type Market } from "../pricing/engine";
import { installRpcRetry } from "../shared/retryFetch";

export const RPC_URL = (typeof process !== "undefined" && process.env?.RPC_URL) || "https://api.devnet.solana.com";
installRpcRetry(RPC_URL);

// Small key value store with expiry. Bun keeps it in memory; the Worker uses KV.
export type Store = {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, ttlSeconds?: number): Promise<void>;
};

export function memoryStore(): Store {
  const m = new Map<string, { v: string; until: number }>();
  return {
    async get(k) { const e = m.get(k); if (!e || e.until < Date.now()) { m.delete(k); return null; } return e.v; },
    async put(k, v, ttl) { m.set(k, { v, until: ttl ? Date.now() + ttl * 1000 : Infinity }); },
  };
}

// Throttles. KV can't expire anything sooner than 60 seconds, so each key stores the time it was
// used and short windows are checked against that time.
async function recent(store: Store, key: string, seconds: number): Promise<boolean> {
  return Date.now() - Number(await store.get(key) ?? 0) < seconds * 1000;
}
async function mark(store: Store, key: string, seconds: number) {
  await store.put(key, String(Date.now()), Math.max(60, seconds));
}

let opsBytes: Uint8Array | null = null;
let opsClient: Awaited<ReturnType<typeof makeClient>> | null = null;
export function setOpsKey(bytes: Uint8Array | null) { opsBytes = bytes; opsClient = null; }

async function makeClient(s: KeyPairSigner) {
  return createClient().use(signer(s)).use(solanaRpc({ rpcUrl: RPC_URL, transactionConfig: { version: 0 } }));
}
export async function ops() {
  if (opsClient) return opsClient;
  if (!opsBytes) return null;
  opsClient = await makeClient(await createKeyPairSignerFromBytes(opsBytes));
  return opsClient;
}

export type Coin = { symbol: string; name?: string; kind?: string; image?: string | null; mainnet: string; devnet: string | null; decimals?: number };

// ---------- faucet ----------

const USD_PER_COIN = 500;

export async function faucet(store: Store, owner: Address, coins: Coin[], marketOf: (t: string) => Promise<Market>) {
  const c = await ops();
  if (!c) throw new Error("Faucet is not set up on this server (no ops key).");
  if (await recent(store, `drip:${owner}`, 600)) throw new Error("One drip per wallet every 10 minutes.");
  await mark(store, `drip:${owner}`, 600);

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
  return { signature: sigs[sigs.length - 1] ?? "", minted, sol };
}

// ---------- stand ins on demand ----------

// Any coin CoinGecko can price gets a devnet twin on first use: a fresh mint whose authority is
// the ops key, then $500 of it to the wallet that asked. Creation is throttled and capped so
// a stranger can't drain the ops wallet. `save` persists the list of added coins.
const MAX_STANDINS = 60;

export async function standin(
  store: Store, owner: Address, mainnet: string, all: Coin[],
  meta: { symbol: string; name: string; kind: string; image?: string | null }, m: Market,
  save: (added: Coin[]) => Promise<void>,
) {
  const c = await ops();
  if (!c) throw new Error("Stand ins are not set up on this server (no ops key).");
  let coin = all.find(x => x.mainnet === mainnet && x.devnet);
  const key = `coindrip:${owner}:${mainnet}`;
  if (await recent(store, key, 600)) throw new Error("One drip of each coin per wallet every 10 minutes.");

  const plans = [];
  let fresh: KeyPairSigner | null = null;
  if (!coin) {
    if (all.filter(x => x.kind?.startsWith("added")).length >= MAX_STANDINS) throw new Error("The demo has reached its limit of added coins.");
    if (await recent(store, "create", 15)) throw new Error("Someone just added a coin. Try again in a few seconds.");
    if ((await c.rpc.getBalance(c.payer.address).send()).value < 100_000_000n) throw new Error("The demo wallet is low on devnet SOL.");
    await mark(store, "create", 15);
    fresh = await generateKeyPairSigner();
    plans.push(await getCreateMintInstructionPlan(c, { payer: c.payer, newMint: fresh, decimals: 6, mintAuthority: c.payer.address }));
    coin = { symbol: meta.symbol, name: meta.name, kind: meta.kind, image: meta.image ?? null, mainnet, devnet: fresh.address, decimals: 6 };
  }
  const dec = coin.decimals ?? 6;
  const tokens = Math.round(USD_PER_COIN / m.spotUsd);
  plans.push(getMintToATAInstructionPlan({
    payer: c.payer, ata: await ataOf(owner, coin.devnet as Address), owner, mint: coin.devnet as Address,
    mintAuthority: c.payer, amount: BigInt(tokens) * 10n ** BigInt(dec), decimals: dec,
  }));
  // A fresh wallet can't pay the fee to write anything. Top it up a little while the demo wallet can spare it.
  let sol = 0;
  const [mine, opsBal] = await Promise.all([
    c.rpc.getBalance(owner).send().then(r => r.value),
    c.rpc.getBalance(c.payer.address).send().then(r => r.value),
  ]);
  if (mine < 20_000_000n && opsBal > 250_000_000n) {
    sol = 0.05;
    plans.push(singleInstructionPlan(getTransferSolInstruction({ source: c.payer, destination: owner, amount: lamports(50_000_000n) })));
  }
  await c.sendTransactions(sequentialInstructionPlan(plans));
  await mark(store, key, 600);
  if (fresh) {
    all.push(coin);
    await save(all.filter(x => x.kind?.startsWith("added")));
  }
  return { coin, minted: tokens, sol };
}

async function ataOf(owner: Address, mint: Address) {
  const { findAssociatedTokenPda, TOKEN_PROGRAM_ADDRESS } = await import("@solana-program/token");
  const [a] = await findAssociatedTokenPda({ owner, mint, tokenProgram: TOKEN_PROGRAM_ADDRESS });
  return a;
}

// ---------- auto pricer ----------

const fromB64 = (s: string) => Uint8Array.from(atob(s), ch => ch.charCodeAt(0));

// One pass: for each listed option that names us as pricer, recompute fair value at its strike and
// time left, and push the new premium if it moved more than 2% or the offer is about to lapse.
// `paths` and `maxUpdates` keep a pass small enough for a free Cloudflare cron (10ms of CPU).
export async function pricerTick(
  coins: Coin[], marketOf: (t: string) => Promise<Market>, log: (...a: any[]) => void = console.log,
  { paths = 20000, maxUpdates = Infinity }: { paths?: number; maxUpdates?: number } = {},
) {
  const c = await ops();
  if (!c) return;
  try {
    const accs: any[] = await c.rpc.getProgramAccounts(PROGRAM_ID, {
      encoding: "base64",
      filters: [{ dataSize: BigInt(getOptSize()) }, { memcmp: { offset: 8n + 1n + 32n * 3n + 8n * 5n, bytes: c.payer.address, encoding: "base58" } }],
    }).send();
    const now = Math.floor(Date.now() / 1000);
    const dec = getOptDecoder();
    let updates = 0;
    for (const a of accs) {
      if (updates >= maxUpdates) break;
      const o: Opt = dec.decode(fromB64(a.account.data[0]));
      if (o.state !== OptState.Listed || Number(o.expiry) <= now + 120) continue;
      const coin = coins.find(x => x.devnet === o.mint);
      if (!coin) continue;
      const m = await marketOf(coin.mainnet);
      const tokens = Number(o.amount) / 10 ** (coin.decimals ?? 6);
      const notionalSol = tokens * m.spotSol;
      const k = (Number(o.strikeLamports) / 1e9) / notionalSol;
      const d = Math.max(1, Math.round((Number(o.expiry) - now) / 86400));
      const q = price(m, o.kind === OptKind.Call ? "call" : "put", k, d, bootstrapEnds(m.returns, d * 24, paths));
      let next = BigInt(Math.round(q.premiumPct / 100 * notionalSol * 1e9));
      if (next < o.premiumFloorLamports) next = o.premiumFloorLamports;
      const moved = Math.abs(Number(next - o.premiumLamports)) > Number(o.premiumLamports) * 0.02;
      const lapsing = Number(o.offerDeadline) < now + 600;
      if (!moved && !lapsing) continue;
      const deadline = BigInt(Math.min(now + 3600, Number(o.expiry) - 60));
      await c.sendTransaction([updatePremiumIx(c.payer, a.pubkey, next, deadline)]);
      updates++;
      log(`repriced ${coin.symbol} ${a.pubkey.slice(0, 6)}: ${Number(o.premiumLamports) / 1e9} -> ${Number(next) / 1e9} SOL`);
    }
  } catch (e: any) {
    log("pricer error:", e?.message ?? e);
  }
}
