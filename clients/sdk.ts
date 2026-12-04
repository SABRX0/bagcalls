// Small hand-written layer over the generated client: PDA derivation and the
// account wiring each instruction needs, so the app and the tests build
// transactions the same way.
import {
  type Address, type TransactionSigner,
  getAddressEncoder, getProgramDerivedAddress, getU64Encoder, getUtf8Encoder,
} from "@solana/kit";
import { findAssociatedTokenPda, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import * as gen from "./bag_calls/src/generated";

export * from "./bag_calls/src/generated";
export const PROGRAM_ID = gen.BAG_CALLS_PROGRAM_ADDRESS;
export const NO_PRICER = "11111111111111111111111111111111" as Address;

const enc = getAddressEncoder();

export async function findOptPda(writer: Address, mint: Address, nonce: bigint): Promise<Address> {
  const [pda] = await getProgramDerivedAddress({
    programAddress: PROGRAM_ID,
    seeds: [getUtf8Encoder().encode("opt"), enc.encode(writer), enc.encode(mint), getU64Encoder().encode(nonce)],
  });
  return pda;
}

export async function findConfigPda(): Promise<Address> {
  const [pda] = await getProgramDerivedAddress({ programAddress: PROGRAM_ID, seeds: [getUtf8Encoder().encode("config")] });
  return pda;
}

export async function ata(owner: Address, mint: Address, tokenProgram: Address = TOKEN_PROGRAM_ADDRESS): Promise<Address> {
  const [a] = await findAssociatedTokenPda({ owner, mint, tokenProgram });
  return a;
}

export type WriteParams = {
  writer: TransactionSigner; mint: Address; nonce: bigint; amount: bigint;
  strikeLamports: bigint; premiumLamports: bigint; premiumFloorLamports?: bigint;
  pricer?: Address; offerDeadline: bigint; expiry: bigint; tokenProgram?: Address;
};

function args(p: WriteParams) {
  return {
    nonce: p.nonce, amount: p.amount, strikeLamports: p.strikeLamports, premiumLamports: p.premiumLamports,
    premiumFloorLamports: p.premiumFloorLamports ?? 0n, pricer: p.pricer ?? NO_PRICER,
    offerDeadline: p.offerDeadline, expiry: p.expiry,
  };
}

export async function writeCallIx(p: WriteParams) {
  const tp = p.tokenProgram ?? TOKEN_PROGRAM_ADDRESS;
  const opt = await findOptPda(p.writer.address, p.mint, p.nonce);
  return gen.getWriteCallInstruction({
    writer: p.writer, mint: p.mint, writerAta: await ata(p.writer.address, p.mint, tp),
    opt, vault: await ata(opt, p.mint, tp), tokenProgram: tp, args: args(p),
  });
}

export async function writePutIx(p: WriteParams) {
  return gen.getWritePutInstruction({
    writer: p.writer, mint: p.mint, opt: await findOptPda(p.writer.address, p.mint, p.nonce), args: args(p),
  });
}

export async function buyIx(buyer: TransactionSigner, opt: Address, writer: Address, treasury: Address, maxPremiumLamports: bigint) {
  return gen.getBuyInstruction({ buyer, writer, config: await findConfigPda(), treasury, opt, maxPremiumLamports });
}

export async function exerciseCallIx(holder: TransactionSigner, opt: Address, writer: Address, mint: Address, tokenProgram: Address = TOKEN_PROGRAM_ADDRESS) {
  return gen.getExerciseCallInstruction({
    holder, writer, opt, mint, vault: await ata(opt, mint, tokenProgram),
    holderAta: await ata(holder.address, mint, tokenProgram), tokenProgram,
  });
}

export async function exercisePutIx(holder: TransactionSigner, opt: Address, writer: Address, mint: Address, tokenProgram: Address = TOKEN_PROGRAM_ADDRESS) {
  return gen.getExercisePutInstruction({
    holder, writer, opt, mint, holderAta: await ata(holder.address, mint, tokenProgram),
    writerAta: await ata(writer, mint, tokenProgram), tokenProgram,
  });
}

export async function reclaimCallIx(writer: TransactionSigner, opt: Address, mint: Address, tokenProgram: Address = TOKEN_PROGRAM_ADDRESS) {
  return gen.getReclaimCallInstruction({
    writer, opt, mint, vault: await ata(opt, mint, tokenProgram),
    writerAta: await ata(writer.address, mint, tokenProgram), tokenProgram,
  });
}

export function reclaimPutIx(writer: TransactionSigner, opt: Address) {
  return gen.getReclaimPutInstruction({ writer, opt });
}

export function updatePremiumIx(authority: TransactionSigner, opt: Address, premiumLamports: bigint, offerDeadline: bigint) {
  return gen.getUpdatePremiumInstruction({ authority, opt, premiumLamports, offerDeadline });
}

export function transferHolderIx(holder: TransactionSigner, opt: Address, newHolder: Address) {
  return gen.getTransferHolderInstruction({ holder, opt, newHolder });
}

export async function initConfigIx(admin: TransactionSigner, treasury: Address, feeBps: number) {
  return gen.getInitConfigInstruction({ admin, treasury, config: await findConfigPda(), feeBps });
}

export async function setConfigIx(admin: TransactionSigner, treasury: Address, feeBps: number) {
  return gen.getSetConfigInstruction({ admin, config: await findConfigPda(), feeBps, treasury });
}
