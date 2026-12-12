// One-time devnet setup, safe to re-run:
//   1. creates keys/ops.json (devnet only: stand-in mint authority, faucet, pricer)
//   2. funds it from the deploy wallet
//   3. initialises the program config (treasury = deploy wallet, 1% fee)
//   4. creates a stand-in mint for every demo coin that has none, and records it in server/demo-coins.json
// Run after `anchor deploy --provider.cluster devnet`:  bun run scripts/setup-devnet.ts
import { existsSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { createClient, generateKeyPairSigner, lamports, getAddressEncoder } from "@solana/kit";
import { pollingRpc as solanaRpc } from "../shared/pollingRpc";
import { signer } from "@solana/kit-plugin-signer";
import { getCreateMintInstructionPlan } from "@solana-program/token";
import { getTransferSolInstruction } from "@solana-program/system";
import { findConfigPda, initConfigIx } from "../clients/sdk";
import { RPC_URL } from "../server/devnet";
import { loadSigner } from "../shared/keyfile";

const OPS = new URL("../keys/ops.json", import.meta.url).pathname;
const COINS = new URL("../server/demo-coins.json", import.meta.url).pathname;

const admin = await loadSigner(`${homedir()}/.config/solana/id.json`);
const c = await createClient().use(signer(admin)).use(solanaRpc({ rpcUrl: RPC_URL, transactionConfig: { version: 0 } }));
console.log("deploy wallet", admin.address, Number((await c.rpc.getBalance(admin.address).send()).value) / 1e9, "SOL");

// 1. ops key
if (!existsSync(OPS)) {
  mkdirSync(new URL("../keys/", import.meta.url).pathname, { recursive: true });
  const kp = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]) as CryptoKeyPair;
  const priv = new Uint8Array(await crypto.subtle.exportKey("pkcs8", kp.privateKey)).slice(-32);
  const pub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
  writeFileSync(OPS, JSON.stringify([...priv, ...pub]), { mode: 0o600 });
  console.log("created keys/ops.json");
}
const ops = await loadSigner(OPS);
console.log("ops wallet", ops.address);

// 2. fund ops up to 1 SOL
const opsBal = (await c.rpc.getBalance(ops.address).send()).value;
if (opsBal < 500_000_000n) {
  const top = 1_000_000_000n - opsBal;
  await c.sendTransaction([getTransferSolInstruction({ source: admin, destination: ops.address, amount: lamports(top) })]);
  console.log("funded ops with", Number(top) / 1e9, "SOL");
}

// 3. config
const cfg = await findConfigPda();
const cfgAcc = await c.rpc.getAccountInfo(cfg, { encoding: "base64" }).send();
if (!cfgAcc.value) {
  await c.sendTransaction([await initConfigIx(admin, admin.address, 100)]);
  console.log("config created: treasury", admin.address, "fee 1%");
} else console.log("config exists");

// 4. stand-in mints
const coins = JSON.parse(readFileSync(COINS, "utf8"));
for (const coin of coins) {
  if (coin.devnet) continue;
  const mint = await generateKeyPairSigner();
  await c.sendTransaction(await getCreateMintInstructionPlan(c, { payer: admin, newMint: mint, decimals: 6, mintAuthority: ops.address }));
  coin.devnet = mint.address;
  coin.decimals = 6;
  console.log(`stand-in ${coin.symbol}: ${mint.address}`);
  writeFileSync(COINS, JSON.stringify(coins, null, 2) + "\n");
}
console.log("done");
void getAddressEncoder;
