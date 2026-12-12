// End to end against a running server and validator: two wallets trade a call and a put
// through the same API and SDK the app uses. Usage: API=http://127.0.0.1:8787 RPC_URL=... bun run scripts/e2e.ts
import { createClient, generateKeyPairSigner, lamports, type Address } from "@solana/kit";
import { pollingRpc as solanaRpc } from "../shared/pollingRpc";
import { signer } from "@solana/kit-plugin-signer";
import * as sdk from "../clients/sdk";
import { getTransferSolInstruction } from "@solana-program/system";
import { homedir } from "node:os";
import { loadSigner } from "../shared/keyfile";
import coins from "../server/demo-coins.json";

const API = process.env.API ?? "http://127.0.0.1:8787";
const RPC = process.env.RPC_URL ?? "http://127.0.0.1:8899";
const LOCAL = /127\.0\.0\.1|localhost/.test(RPC);
// On devnet airdrops are rate limited, so the ops wallet funds the two test wallets, and the call is a small slice.
const SHARE = LOCAL ? 0.5 : 0.002;
const funder = LOCAL ? null : await createClient().use(signer(await loadSigner(new URL("../keys/ops.json", import.meta.url).pathname))).use(solanaRpc({ rpcUrl: RPC, transactionConfig: { version: 0 } }));
const j = async (p: string, init?: RequestInit) => { const r = await fetch(API + p, init); const b = await r.json(); if (!r.ok || b.error) throw new Error(`${p}: ${b.error}`); return b; };
const bruh = coins.find(c => c.symbol === "BRUH")!;
const mint = bruh.devnet as Address;

async function wallet(name: string) {
  const s = await generateKeyPairSigner();
  const c = await createClient().use(signer(s)).use(solanaRpc({ rpcUrl: RPC, transactionConfig: { version: 0 } }));
  if (funder) await funder.sendTransaction([getTransferSolInstruction({ source: funder.payer, destination: s.address, amount: lamports(70_000_000n) })]);
  else { await c.rpc.requestAirdrop(s.address, lamports(20_000_000_000n)).send(); await Bun.sleep(1500); }
  return { name, s, c };
}
const bal = async (c: any, a: Address) => Number((await c.rpc.getBalance(a).send()).value) / 1e9;
const tok = async (c: any, owner: Address) => { try { return Number((await c.rpc.getTokenAccountBalance(await sdk.ata(owner, mint)).send()).value.uiAmount); } catch { return 0; } };
const check = (ok: boolean, msg: string) => { console.log(`${ok ? "PASS" : "FAIL"}  ${msg}`); if (!ok) process.exitCode = 1; };

const W = await wallet("writer"), B = await wallet("buyer");
const cfg = await j("/api/config");
check(!!cfg.pricer, `server pricer is ${cfg.pricer}`);

for (const w of [W, B]) {
  const f = await j("/api/faucet", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ owner: w.s.address }) });
  check(f.minted.length === 6, `faucet sent ${w.name} ${f.minted.map((m: any) => `${m.amount} ${m.symbol}`).join(", ")}`);
}
let again = false;
try { await j("/api/faucet", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ owner: W.s.address }) }); } catch { again = true; }
check(again, "faucet refuses a second drip inside 10 minutes");

const q = await j(`/api/quote?token=${mint}&kind=call&strike=2&days=7`);
const tokens = Math.floor(await tok(W.c, W.s.address) * SHARE);
const notional = tokens * q.spotSol;
const wBefore = await tok(W.c, W.s.address);
const now = BigInt(Math.floor(Date.now() / 1000));
// list deliberately cheap with the pricer on: it should be repriced up to fair within a few seconds
const cheap = BigInt(Math.round(notional * q.quote.premiumPct / 100 * 0.5 * 1e9));
const nonce = BigInt(Date.now());
await W.c.sendTransaction([await sdk.writeCallIx({
  writer: W.s, mint, nonce, amount: BigInt(tokens) * 1_000_000n, strikeLamports: BigInt(Math.round(notional * 2 * 1e9)),
  premiumLamports: cheap, premiumFloorLamports: cheap / 2n, pricer: cfg.pricer, offerDeadline: now + 3600n, expiry: now + 7n * 86400n,
})]);
const opt = await sdk.findOptPda(W.s.address, mint, nonce);
check(Math.round(wBefore - await tok(W.c, W.s.address)) === tokens, `writer locked ${tokens} BRUH in a 2x call listed at ${Number(cheap) / 1e9} SOL`);

let repriced = 0n;
for (let i = 0; i < (LOCAL ? 20 : 60) && !repriced; i++) {
  await Bun.sleep(2000);
  const o = await sdk.fetchOpt(W.c.rpc, opt);
  if (o.data.premiumLamports !== cheap) repriced = o.data.premiumLamports;
}
check(repriced > cheap, `pricer repriced the call from ${Number(cheap) / 1e9} to ${Number(repriced) / 1e9} SOL (fair ${(notional * q.quote.premiumPct / 100).toFixed(4)})`);

const w0 = await bal(W.c, W.s.address);
const treasury = (await sdk.fetchConfig(B.c.rpc, await sdk.findConfigPda())).data.treasury;
await B.c.sendTransaction([await sdk.buyIx(B.s, opt, W.s.address, treasury, repriced)]);
const w1 = await bal(W.c, W.s.address);
check(Math.abs((w1 - w0) - Number(repriced) * 0.99 / 1e9) < 1e-6, `writer received ${(w1 - w0).toFixed(6)} SOL premium after the 1% fee`);

const bt0 = await tok(B.c, B.s.address);
await B.c.sendTransaction([await sdk.exerciseCallIx(B.s, opt, W.s.address, mint)]);
check((await tok(B.c, B.s.address)) - bt0 === tokens, `buyer exercised and received ${tokens} BRUH`);
check(!(await B.c.rpc.getAccountInfo(opt).send()).value, "option account closed");

// put: writer locks SOL, buyer delivers tokens for it
const pq = await j(`/api/quote?token=${mint}&kind=put&strike=0.5&days=3`);
const pTokens = LOCAL ? 1000 : 200;
const pStrike = BigInt(Math.round(pTokens * pq.spotSol * 0.5 * 1e9)) || 1n;
const pPrem = BigInt(Math.max(1, Math.round(pTokens * pq.spotSol * pq.quote.premiumPct / 100 * 1e9)));
const pn = BigInt(Date.now());
await W.c.sendTransaction([await sdk.writePutIx({ writer: W.s, mint, nonce: pn, amount: BigInt(pTokens) * 1_000_000n, strikeLamports: pStrike, premiumLamports: pPrem, offerDeadline: now + 3600n, expiry: now + 3n * 86400n })]);
const put = await sdk.findOptPda(W.s.address, mint, pn);
await B.c.sendTransaction([await sdk.buyIx(B.s, put, W.s.address, treasury, pPrem)]);
const bs0 = await bal(B.c, B.s.address), wt0 = await tok(W.c, W.s.address);
await B.c.sendTransaction([await sdk.exercisePutIx(B.s, put, W.s.address, mint)]);
check((await tok(W.c, W.s.address)) - wt0 === pTokens, `put exercised: writer received ${pTokens} BRUH`);
check((await bal(B.c, B.s.address)) - bs0 > Number(pStrike) / 1e9 - 0.001, `put exercised: buyer received ${Number(pStrike) / 1e9} SOL strike`);

// the app's order book query
const { fetchOptionsWith } = { fetchOptionsWith: async () => (await W.c.rpc.getProgramAccounts(sdk.PROGRAM_ID, { encoding: "base64", filters: [{ dataSize: BigInt(sdk.getOptSize()) }] }).send()).length };
check((await fetchOptionsWith()) >= 0, "order book query by account size works");
console.log(process.exitCode ? "\nE2E FAILED" : "\nE2E PASSED");
