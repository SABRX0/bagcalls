// Typed calls to our pricing API, plus onchain reads of every option.
import type { Address } from "@solana/kit";
import { getBase58Decoder } from "@solana/kit";
import { getOptDecoder, getOptSize, OptKind, OptState, PROGRAM_ID, type Opt } from "../../clients/sdk";
import { client } from "./client";
// AIDEV-NOTE: pricing runs here in the browser, from market data the server fetched. A free
// Cloudflare Worker gets 10ms of CPU per request, and one ladder takes about 14ms.
import { ladder as engineLadder, price as enginePrice } from "../../pricing/engine";

export type Kind = "call" | "put";

export type CoinRow = {
  symbol: string; name: string; mainnet: string; devnet: string | null; kind: string; decimals?: number;
  image?: string | null; spotUsd?: number; spotSol?: number; volAnnual?: number; change30d?: number; liquidityUsd?: number;
  warnings?: string[]; call?: { strike: number; premiumPct: number; pItm: number }; put?: { strike: number; premiumPct: number; pItm: number };
  whalePct?: number | null; holders7dPct?: number | null; hoursOfData?: number;
  mcapUsd?: number | null; volume24hUsd?: number; buyers24h?: number; sellers24h?: number;
  error?: string;
};

export type SearchHit = { mint: string; symbol: string; name: string; image: string | null; liquidityUsd: number; volume24hUsd: number; poolCreatedAt: string; dex: string; devnet: string | null };

export type Market = {
  token: string; spotUsd: number; spotSol: number; volAnnual: number; hoursOfData: number;
  biggestHourUp: number; biggestHourDown: number; change30d: number; maxTokensTradable: number; warnings: string[];
  closes: { t: number; c: number }[]; returns: number[];
  mcapUsd: number | null; volume24hAllUsd: number; buyers24h: number; sellers24h: number;
  liquidityAllUsd: number; poolCount: number; sources: string[];
  holders: { whalePct: number | null; lpPct: number | null; holders7dPct: number | null };
  pool: { address: string; name: string; dex: string; liquidityUsd: number; volume24hUsd: number; createdAt: string };
  safety: { name: string; symbol: string; image: string | null; mintAuthority: boolean; freezeAuthority: boolean; honeypot: string; holders: number | null; top10Pct: number | null; gtScore: number | null; categories: string[] };
};

export type Rung = { kind: Kind; strikeMult: number; days: number; strikeUsd: number; bsPct: number; bootPct: number; fairPct: number; premiumPct: number; premiumPerTokenUsd: number; pItm: number };
export type Ladder = { kind: Kind; days: number; suggested: number; rungs: Rung[] };

async function get<T>(path: string): Promise<T> {
  const r = await fetch(path);
  const j = await r.json();
  if (!r.ok || j?.error) throw new Error(j?.error ?? `HTTP ${r.status}`);
  return j as T;
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json();
  if (!r.ok || j?.error) throw new Error(j?.error ?? `HTTP ${r.status}`);
  return j as T;
}

export const api = {
  coins: () => get<CoinRow[]>("/api/coins"),
  discover: (list: "trending" | "large" | "mid" | "tail") => get<CoinRow[]>(`/api/discover?list=${list}`),
  search: (q: string) => get<SearchHit[]>(`/api/search?q=${encodeURIComponent(q)}`),
  standin: (owner: string, mint: string) => post<{ devnet: string; minted: number; symbol: string; sol?: number }>("/api/standin", { owner, mint }),
  market: (token: string) => get<{ coin: CoinRow | null; market: Market }>(`/api/market?token=${token}`),
  faucet: (owner: string) => post<{ signature: string; minted: { symbol: string; amount: number }[]; sol?: number }>("/api/faucet", { owner }),
};

export const ladderOf = (m: Market, kind: Kind, days: number): Ladder => engineLadder(m as any, kind, days);
export const quoteOf = (m: Market, kind: Kind, strike: number, days: number): Rung => enginePrice(m as any, kind, strike, days);

// A board row from a coin's market: price, crowd, and what a writer earns at the suggested strike this week
export function rowOf(c: CoinRow, m: Market): CoinRow {
  const calls = ladderOf(m, "call", 7), puts = ladderOf(m, "put", 7);
  const sc = calls.rungs.find(r => r.strikeMult === calls.suggested)!;
  const sp = puts.rungs.find(r => r.strikeMult === puts.suggested)!;
  return {
    ...c, image: m.safety.image ?? c.image ?? null, spotUsd: m.spotUsd, spotSol: m.spotSol, volAnnual: m.volAnnual,
    change30d: m.change30d, liquidityUsd: m.liquidityAllUsd, warnings: m.warnings, whalePct: m.holders.whalePct,
    holders7dPct: m.holders.holders7dPct, hoursOfData: m.hoursOfData,
    mcapUsd: c.mcapUsd ?? m.mcapUsd, volume24hUsd: m.volume24hAllUsd, buyers24h: m.buyers24h, sellers24h: m.sellers24h,
    call: { strike: calls.suggested, premiumPct: sc.premiumPct, pItm: sc.pItm },
    put: { strike: puts.suggested, premiumPct: sp.premiumPct, pItm: sp.pItm },
  };
}

// Prices a whole board: one market request per coin, six at a time
export async function priceRows(coins: CoinRow[]): Promise<CoinRow[]> {
  const out: CoinRow[] = new Array(coins.length);
  let next = 0;
  const worker = async () => {
    while (next < coins.length) {
      const i = next++;
      try { out[i] = rowOf(coins[i], (await api.market(coins[i].devnet ?? coins[i].mainnet)).market); }
      catch (e: any) { out[i] = { ...coins[i], error: e?.message ?? String(e) }; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, coins.length) }, worker));
  return out;
}

export type OptRow = Opt & { address: Address; kindName: Kind; listed: boolean };

// All options on the program, optionally for one mint. Option accounts are small and few on devnet.
// Mint sits after the 8 byte discriminator, 1 byte kind, writer and holder: offset 73.
export async function fetchOptions(mint?: string): Promise<OptRow[]> {
  const dec = getOptDecoder();
  const filters: any[] = [{ dataSize: BigInt(getOptSize()) }];
  if (mint) filters.push({ memcmp: { offset: 73n, bytes: mint, encoding: "base58" } });
  const accs = await client.rpc.getProgramAccounts(PROGRAM_ID, { encoding: "base64", filters }).send();
  return accs.map((a: any) => {
    const bytes = Uint8Array.from(atob(a.account.data[0]), ch => ch.charCodeAt(0));
    const o = dec.decode(bytes);
    return { ...o, address: a.pubkey as Address, kindName: o.kind === OptKind.Call ? "call" : "put", listed: o.state === OptState.Listed } as OptRow;
  });
}

export const b58 = getBase58Decoder();
