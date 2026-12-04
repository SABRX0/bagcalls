// Sending with plain-language status: what is happening, then a link to the explorer.
import type { Instruction } from "@solana/kit";
import { useSyncExternalStore } from "react";
import { client, explorerTx } from "./client";

export type Toast = { id: number; tone: "busy" | "ok" | "bad"; text: string; link?: string };
let toasts: Toast[] = [];
const subs = new Set<() => void>();
const emit = () => subs.forEach(f => f());
let seq = 0;

function put(t: Toast) { toasts = [...toasts.filter(x => x.id !== t.id), t]; emit(); }
export function dismiss(id: number) { toasts = toasts.filter(t => t.id !== id); emit(); }
export function useToasts() {
  return useSyncExternalStore(f => (subs.add(f), () => subs.delete(f)), () => toasts);
}

// Program errors, said the way a person would want to hear them.
const PROGRAM_ERRORS: Record<number, string> = {
  6000: "Amount must be above zero.", 6001: "Strike must be above zero.", 6002: "That expiry is in the past.",
  6003: "Expiry can be at most 90 days out.", 6004: "The offer deadline has to be before expiry.",
  6005: "Premium is below the writer's floor.", 6006: "Fee above the cap.", 6007: "Only the writer or their pricer can reprice.",
  6008: "This option is no longer for sale.", 6009: "This option has not been bought yet.", 6010: "This option has expired.",
  6011: "This offer has lapsed and is waiting to be repriced.", 6012: "The option is still live, wait for expiry.",
  6013: "You can't buy your own option.", 6014: "The price changed while you were signing. Check the new premium.",
  6015: "Wrong writer account.", 6016: "Only the holder can do that.", 6017: "Wrong treasury account.", 6018: "Wrong option type.",
};

export function explain(e: unknown): string {
  const s = JSON.stringify(e, Object.getOwnPropertyNames(e ?? {})) + String((e as any)?.message ?? "");
  const m = s.match(/custom program error: (0x[0-9a-f]+)/i) ?? s.match(/"code":\s?(60\d\d)/);
  if (m) {
    const code = m[1].startsWith("0x") ? parseInt(m[1], 16) : Number(m[1]);
    if (PROGRAM_ERRORS[code]) return PROGRAM_ERRORS[code];
  }
  if (/reject|denied|declined/i.test(s)) return "You cancelled in the wallet.";
  if (/insufficient (funds|lamports)|0x1\b/i.test(s)) return "Not enough SOL in this wallet. Grab devnet SOL from the faucet page.";
  if (/blockhash/i.test(s)) return "The network was slow and the transaction timed out. Try again.";
  if (/AccountNotInitialized|could not find account|0xbc4/i.test(s)) return "You don't hold the tokens this needs.";
  return (e as any)?.message?.slice(0, 160) ?? "Something went wrong.";
}

export async function send(label: string, ixs: Instruction[], done?: () => void): Promise<string | null> {
  const id = ++seq;
  put({ id, tone: "busy", text: `${label}: confirm in your wallet` });
  try {
    const res: any = await client.sendTransaction(ixs);
    const sig = res?.context?.signature ?? res?.signature ?? String(res);
    put({ id, tone: "ok", text: `${label}: done`, link: explorerTx(sig) });
    setTimeout(() => dismiss(id), 9000);
    done?.();
    return sig;
  } catch (e) {
    put({ id, tone: "bad", text: `${label}: ${explain(e)}` });
    return null;
  }
}
