// Reads a Solana keypair file (a JSON array of 64 bytes). Bun and scripts only; the Worker gets its key from a secret.
import { readFileSync } from "node:fs";
import { createKeyPairSignerFromBytes, type KeyPairSigner } from "@solana/kit";

export function keyBytes(path: string): Uint8Array {
  return new Uint8Array(JSON.parse(readFileSync(path, "utf8")));
}
export async function loadSigner(path: string): Promise<KeyPairSigner> {
  return createKeyPairSignerFromBytes(keyBytes(path));
}
