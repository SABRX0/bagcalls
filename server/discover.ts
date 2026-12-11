// Finding coins worth an option, straight from CoinGecko's onchain lists.
//   trending: what Solana is trading right now (trending_pools)
//   young:    3 to 60 day old pools with $20k+ liquidity that pass CoinGecko's GT score and honeypot checks (megafilter)
//   search:   any name, symbol or mint (search/pools)
import { cg } from "../pricing/engine";

// Base tokens that are money, not coins anyone wants an option on
const SKIP = new Set([
  "So11111111111111111111111111111111111111112", // wrapped SOL
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // USDT
]);

export type Candidate = { mint: string; symbol: string; name: string; image: string | null; liquidityUsd: number; volume24hUsd: number; poolCreatedAt: string; dex: string };

function candidates(d: any, limit: number): Candidate[] {
  const tokens = new Map<string, any>();
  for (const t of d.included ?? []) if (t.type === "token") tokens.set(t.id, t.attributes);
  const out = new Map<string, Candidate>();
  for (const p of d.data ?? []) {
    const id = p.relationships?.base_token?.data?.id as string | undefined;
    const mint = id?.replace(/^solana_/, "");
    if (!mint || SKIP.has(mint) || out.has(mint)) continue;
    const t = tokens.get(id!) ?? {};
    const a = p.attributes ?? {};
    out.set(mint, {
      mint, symbol: t.symbol ?? a.name?.split(" / ")[0] ?? "?", name: t.name ?? "", image: t.image_url && t.image_url !== "missing.png" ? t.image_url : null,
      liquidityUsd: Number(a.reserve_in_usd ?? 0), volume24hUsd: Number(a.volume_usd?.h24 ?? 0),
      poolCreatedAt: a.pool_created_at ?? "", dex: p.relationships?.dex?.data?.id ?? "?",
    });
    if (out.size >= limit) break;
  }
  return [...out.values()];
}

export type ListName = "trending" | "young";

export async function list(name: ListName, limit = 12): Promise<Candidate[]> {
  if (name === "trending") {
    const d = await cg(`/networks/solana/trending_pools?duration=24h&include=base_token`);
    // a pool a few hours old has no history to price from; need three days of hourly bars
    return candidates(d, 40).filter(c => Date.now() - Date.parse(c.poolCreatedAt) > 3 * 86400_000).slice(0, limit);
  }
  const d = await cg(
    `/pools/megafilter?networks=solana&sort=h24_volume_usd_desc&reserve_in_usd_min=20000` +
    `&pool_created_hour_min=72&pool_created_hour_max=1440&checks=good_gt_score,no_honeypot` +
    `&include_unknown_honeypot_tokens=true&include=base_token`,
  );
  return candidates(d, limit);
}

export async function search(q: string, limit = 8): Promise<Candidate[]> {
  const d = await cg(`/search/pools?query=${encodeURIComponent(q)}&network=solana&include=base_token`);
  return candidates(d, limit);
}
