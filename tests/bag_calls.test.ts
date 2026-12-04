// Every path of the program, both success and refusal, run in an in-process SVM.
import { beforeEach, describe, expect, test } from "bun:test";
import { createClient, generateKeyPairSigner, lamports, type Address, type Instruction, type TransactionSigner } from "@solana/kit";
import { litesvm } from "@solana/kit-plugin-litesvm";
import { airdropSigner, generatedSigner } from "@solana/kit-plugin-signer";
import { getCreateMintInstructionPlan, getMintToATAInstructionPlan, TOKEN_PROGRAM_ADDRESS, fetchToken } from "@solana-program/token";
import { TOKEN_2022_PROGRAM_ADDRESS } from "@solana-program/token-2022";
import * as sdk from "../clients/sdk";

const SOL = 1_000_000_000n;
const DECIMALS = 6;
const AMOUNT = 1_000_000n * 10n ** BigInt(DECIMALS); // 1M tokens
const STRIKE = 2n * SOL;
const PREMIUM = SOL / 2n;
const FEE_BPS = 100;
const ERR = [
  "ZeroAmount", "ZeroStrike", "ExpiryInPast", "ExpiryTooFar", "BadDeadline", "BelowFloor", "FeeTooHigh",
  "NotPricer", "NotListed", "NotSold", "Expired", "OfferExpired", "StillLive", "SelfTrade", "PremiumChanged",
  "WrongWriter", "WrongHolder", "WrongTreasury", "WrongKind", "Math",
] as const;

async function newClient() {
  const c = await createClient().use(generatedSigner()).use(litesvm()).use(airdropSigner(lamports(100n * SOL)));
  c.svm.addProgramFromFile(sdk.PROGRAM_ID, "target/deploy/bag_calls.so");
  return c;
}
type Client = Awaited<ReturnType<typeof newClient>>;

let c: Client;
let writer: TransactionSigner, buyer: TransactionSigner, other: TransactionSigner, treasury: TransactionSigner;
let mint: Address;
let nonce = 0n;

const now = () => c.svm.getClock().unixTimestamp;
function warp(seconds: bigint) {
  const clock = c.svm.getClock();
  clock.unixTimestamp += seconds;
  c.svm.setClock(clock);
}
const bal = (a: Address) => c.svm.getBalance(a) ?? 0n;
async function tokens(owner: Address, tp: Address = TOKEN_PROGRAM_ADDRESS) {
  const acc = c.svm.getAccount(await sdk.ata(owner, mint, tp));
  if (!acc.exists) return 0n;
  return (await fetchToken(c.rpc, await sdk.ata(owner, mint, tp))).data.amount;
}
// fresh blockhash every send, so two identical instructions are two transactions
const send = (ixs: Instruction[]) => { c.svm.expireBlockhash(); return c.sendTransaction(ixs); };
async function expectErr(p: Promise<unknown>, name: (typeof ERR)[number]) {
  const code = 6000 + ERR.indexOf(name);
  let msg = "";
  try { await p; } catch (e: any) { msg = JSON.stringify(e, Object.getOwnPropertyNames(e)) + String(e?.cause?.message ?? "") ; }
  expect(msg.length).toBeGreaterThan(0);
  const hex = "0x" + code.toString(16);
  expect(msg.includes(String(code)) || msg.includes(hex) || msg.includes(name)).toBe(true);
}

async function funded() {
  const s = await generateKeyPairSigner();
  c.svm.airdrop(s.address, lamports(50n * SOL));
  return s;
}

async function makeMint(tp: Address = TOKEN_PROGRAM_ADDRESS) {
  const m = await generateKeyPairSigner();
  await c.sendTransaction(await getCreateMintInstructionPlan(c, { payer: c.payer, newMint: m, decimals: DECIMALS, mintAuthority: c.payer.address }, { tokenProgram: tp }));
  return m.address;
}
async function mintTo(owner: Address, amount: bigint, m: Address = mint, tp: Address = TOKEN_PROGRAM_ADDRESS) {
  await c.sendTransaction(getMintToATAInstructionPlan({
    payer: c.payer, ata: await sdk.ata(owner, m, tp), owner, mint: m, mintAuthority: c.payer, amount, decimals: DECIMALS,
  }, { tokenProgram: tp }));
}

async function write(kind: "call" | "put", over: Partial<sdk.WriteParams> = {}) {
  nonce += 1n;
  const p: sdk.WriteParams = {
    writer, mint, nonce, amount: AMOUNT, strikeLamports: STRIKE, premiumLamports: PREMIUM,
    offerDeadline: now() + 3600n, expiry: now() + 7n * 86400n, ...over,
  };
  await send([kind === "call" ? await sdk.writeCallIx(p) : await sdk.writePutIx(p)]);
  return sdk.findOptPda(p.writer.address, p.mint, p.nonce);
}
const buy = async (opt: Address, who = buyer, max = PREMIUM) => send([await sdk.buyIx(who, opt, writer.address, treasury.address, max)]);
const exists = (a: Address) => c.svm.getAccount(a).exists;

beforeEach(async () => {
  c = await newClient();
  writer = await funded(); buyer = await funded(); other = await funded(); treasury = await funded();
  await send([await sdk.initConfigIx(c.payer, treasury.address, FEE_BPS)]);
  mint = await makeMint();
  await mintTo(writer.address, AMOUNT * 5n);
  await mintTo(buyer.address, AMOUNT * 2n); // for puts
});

describe("calls", () => {
  test("write, buy, exercise: everyone ends up with the right SOL and tokens", async () => {
    const opt = await write("call");
    const vault = await sdk.ata(opt, mint);
    expect(await tokens(opt)).toBe(AMOUNT);

    const w0 = bal(writer.address), t0 = bal(treasury.address);
    await buy(opt);
    const fee = PREMIUM * BigInt(FEE_BPS) / 10_000n;
    expect(bal(treasury.address) - t0).toBe(fee);
    expect(bal(writer.address) - w0).toBe(PREMIUM - fee);
    const o = await sdk.fetchOpt(c.rpc, opt);
    expect(o.data.holder).toBe(buyer.address);

    const w1 = bal(writer.address), buyerTok0 = await tokens(buyer.address);
    await send([await sdk.exerciseCallIx(buyer, opt, writer.address, mint)]);
    expect(await tokens(buyer.address) - buyerTok0).toBe(AMOUNT);
    // writer gets the strike plus the rent of the option account and the vault
    expect(bal(writer.address) - w1).toBeGreaterThan(STRIKE);
    expect(exists(opt)).toBe(false);
    expect(exists(vault)).toBe(false);
  });

  test("unsold call can be reclaimed at once", async () => {
    const opt = await write("call");
    const before = await tokens(writer.address);
    await send([await sdk.reclaimCallIx(writer, opt, mint)]);
    expect(await tokens(writer.address) - before).toBe(AMOUNT);
    expect(exists(opt)).toBe(false);
  });

  test("sold call: writer cannot reclaim before expiry, buyer cannot exercise after, writer reclaims after", async () => {
    const opt = await write("call");
    await buy(opt);
    await expectErr(send([await sdk.reclaimCallIx(writer, opt, mint)]), "StillLive");
    warp(7n * 86400n + 1n);
    c.svm.expireBlockhash();
    await expectErr(send([await sdk.exerciseCallIx(buyer, opt, writer.address, mint)]), "Expired");
    await send([await sdk.reclaimCallIx(writer, opt, mint)]);
    expect(await tokens(writer.address)).toBe(AMOUNT * 5n);
  });

  test("only the holder can exercise; a transferred call moves the right", async () => {
    const opt = await write("call");
    await buy(opt);
    await expectErr(send([await sdk.exerciseCallIx(other, opt, writer.address, mint)]), "WrongHolder");
    await expectErr(send([sdk.transferHolderIx(other, opt, other.address)]), "WrongHolder");
    await send([sdk.transferHolderIx(buyer, opt, other.address)]);
    await expectErr(send([await sdk.exerciseCallIx(buyer, opt, writer.address, mint)]), "WrongHolder");
    await send([await sdk.exerciseCallIx(other, opt, writer.address, mint)]);
    expect(await tokens(other.address)).toBe(AMOUNT);
  });

  test("a sold call cannot be bought twice", async () => {
    const opt = await write("call");
    await buy(opt);
    await expectErr(buy(opt, other), "NotListed");
  });

  test("works with a Token-2022 mint", async () => {
    const m22 = await makeMint(TOKEN_2022_PROGRAM_ADDRESS);
    await mintTo(writer.address, AMOUNT, m22, TOKEN_2022_PROGRAM_ADDRESS);
    nonce += 1n;
    const p = { writer, mint: m22, nonce, amount: AMOUNT, strikeLamports: STRIKE, premiumLamports: PREMIUM, offerDeadline: now() + 3600n, expiry: now() + 86400n, tokenProgram: TOKEN_2022_PROGRAM_ADDRESS };
    await send([await sdk.writeCallIx(p)]);
    const opt = await sdk.findOptPda(writer.address, m22, nonce);
    await buy(opt);
    await send([await sdk.exerciseCallIx(buyer, opt, writer.address, m22, TOKEN_2022_PROGRAM_ADDRESS)]);
    const a = await sdk.ata(buyer.address, m22, TOKEN_2022_PROGRAM_ADDRESS);
    expect((await fetchToken(c.rpc, a)).data.amount).toBe(AMOUNT);
  });
});

describe("puts", () => {
  test("write locks the strike in SOL; buy; exercise swaps tokens for SOL", async () => {
    const w0 = bal(writer.address);
    const opt = await write("put");
    expect(w0 - bal(writer.address)).toBeGreaterThan(STRIKE); // strike plus rent
    await buy(opt);

    const b0 = bal(buyer.address), bt0 = await tokens(buyer.address), wt0 = await tokens(writer.address);
    await send([await sdk.exercisePutIx(buyer, opt, writer.address, mint)]);
    expect(await tokens(buyer.address)).toBe(bt0 - AMOUNT);
    expect(await tokens(writer.address)).toBe(wt0 + AMOUNT);
    // buyer receives the strike, minus the fee for the transaction
    expect(bal(buyer.address) - b0).toBeGreaterThan(STRIKE - SOL / 100n);
    expect(exists(opt)).toBe(false);
  });

  test("unexercised put returns strike and rent to the writer after expiry", async () => {
    const opt = await write("put");
    await buy(opt);
    await expectErr(send([sdk.reclaimPutIx(writer, opt)]), "StillLive");
    warp(7n * 86400n + 1n);
    c.svm.expireBlockhash();
    await expectErr(send([await sdk.exercisePutIx(buyer, opt, writer.address, mint)]), "Expired");
    const w0 = bal(writer.address);
    await send([sdk.reclaimPutIx(writer, opt)]);
    expect(bal(writer.address) - w0).toBeGreaterThan(STRIKE);
    expect(exists(opt)).toBe(false);
  });

  test("a holder without the tokens cannot exercise a put", async () => {
    const opt = await write("put");
    await buy(opt, other); // `other` holds no tokens
    let failed = false;
    try { await send([await sdk.exercisePutIx(other, opt, writer.address, mint)]); } catch { failed = true; }
    expect(failed).toBe(true);
    expect(exists(opt)).toBe(true);
  });

  test("call and put instructions refuse the other kind", async () => {
    const put = await write("put");
    await buy(put);
    // a put has no token vault, so the call instruction is refused before it reaches the kind check
    let failed = false;
    try { await send([await sdk.exerciseCallIx(buyer, put, writer.address, mint)]); } catch { failed = true; }
    expect(failed).toBe(true);
    expect(exists(put)).toBe(true);
    const call = await write("call");
    await buy(call);
    await expectErr(send([await sdk.exercisePutIx(buyer, call, writer.address, mint)]), "WrongKind");
  });
});

describe("pricing and offers", () => {
  test("buyer's ceiling protects against a raised premium", async () => {
    const opt = await write("call");
    await send([sdk.updatePremiumIx(writer, opt, PREMIUM * 2n, now() + 600n)]);
    await expectErr(buy(opt, buyer, PREMIUM), "PremiumChanged");
    await buy(opt, buyer, PREMIUM * 2n);
  });

  test("pricer can reprice, never below the floor; strangers cannot", async () => {
    const pricer = await funded();
    const opt = await write("call", { pricer: pricer.address, premiumFloorLamports: PREMIUM / 2n });
    await send([sdk.updatePremiumIx(pricer, opt, PREMIUM / 2n, now() + 600n)]);
    expect((await sdk.fetchOpt(c.rpc, opt)).data.premiumLamports).toBe(PREMIUM / 2n);
    await expectErr(send([sdk.updatePremiumIx(pricer, opt, PREMIUM / 4n, now() + 600n)]), "BelowFloor");
    await expectErr(send([sdk.updatePremiumIx(other, opt, PREMIUM, now() + 600n)]), "NotPricer");
  });

  test("a pricer cannot reprice a sold option", async () => {
    const pricer = await funded();
    const opt = await write("call", { pricer: pricer.address });
    await buy(opt);
    await expectErr(send([sdk.updatePremiumIx(pricer, opt, PREMIUM * 3n, now() + 600n)]), "NotListed");
  });

  test("a lapsed offer cannot be bought until repriced", async () => {
    const opt = await write("call", { offerDeadline: now() + 60n });
    warp(61n);
    c.svm.expireBlockhash();
    await expectErr(buy(opt), "OfferExpired");
    await send([sdk.updatePremiumIx(writer, opt, PREMIUM, now() + 600n)]);
    await buy(opt);
  });

  test("writer cannot buy their own option", async () => {
    const opt = await write("call");
    await expectErr(buy(opt, writer), "SelfTrade");
  });

  test("fees go only to the configured treasury", async () => {
    const opt = await write("call");
    await expectErr(send([await sdk.buyIx(buyer, opt, writer.address, other.address, PREMIUM)]), "WrongTreasury");
  });

  test("premium cannot be routed to someone other than the writer", async () => {
    const opt = await write("call");
    await expectErr(send([await sdk.buyIx(buyer, opt, other.address, treasury.address, PREMIUM)]), "WrongWriter");
  });
});

describe("validation", () => {
  test("bad write parameters are refused", async () => {
    await expectErr(write("call", { amount: 0n }), "ZeroAmount");
    await expectErr(write("call", { strikeLamports: 0n }), "ZeroStrike");
    await expectErr(write("call", { expiry: now() - 1n }), "ExpiryInPast");
    await expectErr(write("call", { expiry: now() + 91n * 86400n, offerDeadline: now() + 60n }), "ExpiryTooFar");
    await expectErr(write("call", { offerDeadline: now() + 8n * 86400n }), "BadDeadline");
    await expectErr(write("call", { premiumFloorLamports: PREMIUM + 1n }), "BelowFloor");
  });

  test("fee is capped at 5% and only the admin can change it", async () => {
    await expectErr(send([await sdk.setConfigIx(c.payer, treasury.address, 501)]), "FeeTooHigh");
    let failed = false;
    try { await send([await sdk.setConfigIx(other, treasury.address, 50)]); } catch { failed = true; }
    expect(failed).toBe(true);
    await send([await sdk.setConfigIx(c.payer, treasury.address, 50)]);
  });

  test("writer cannot reclaim someone else's option", async () => {
    const opt = await write("call");
    await expectErr(send([await sdk.reclaimCallIx(other, opt, mint)]), "WrongWriter");
  });
});
