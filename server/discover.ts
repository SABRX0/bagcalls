// Finding coins worth an option, straight from CoinGecko.
//   trending: what Solana is trading right now (onchain trending_pools), a week old and $1M+
//   large:    Solana native coins and memecoins worth $100M+ (coins/markets, mints from coins/list)
//   mid:      the same universe, $10M to $100M
//   tail:     $1M to $10M, usually not listed on CoinGecko's main site at all, so straight from
//             the onchain megafilter: pools a week or older, $20k+ liquidity, GT score and honeypot checks
//   search:   any name, symbol or mint (search/pools)
import { cg } from "../pricing/engine";

const ROOT = "https://pro-api.coingecko.com/api/v3";

// Base tokens that are money, not coins anyone wants an option on
const SKIP = new Set([
  "So11111111111111111111111111111111111111112", // wrapped SOL
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // USDT
]);

export type Candidate = { mint: string; symbol: string; name: string; image: string | null; liquidityUsd: number; volume24hUsd: number; poolCreatedAt: string; dex: string; mcapUsd?: number | null };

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
      mcapUsd: Number(a.market_cap_usd) || Number(a.fdv_usd) || null,
    });
    if (out.size >= limit) break;
  }
  return [...out.values()];
}

// The floor for any coin on a board or added to the demo: a week of trading, so a 7 day option has
// at least one full week of its own history behind it, and $1M of market cap.
export const MIN_DAYS = 7;
export const MIN_MCAP = 1_000_000;
const listable = (c: Candidate) =>
  Date.now() - Date.parse(c.poolCreatedAt) > MIN_DAYS * 86400_000 && (c.mcapUsd ?? 0) >= MIN_MCAP;

export type ListName = "trending" | "large" | "mid" | "tail";

// ---- large and mid caps ----
// Universe: every Solana memecoin, plus Solana ecosystem coins that live only on Solana (bridged LINK
// or AAVE carry an Ethereum or BNB address and are dropped), minus anything that tracks something
// else: stablecoins, staked SOL, wrapped or bridged coins, tokenized stocks, RWAs, LP tokens.
// Built to fit a free Cloudflare Worker (50 outgoing requests, 10ms of CPU): two category pages, then
// one small coins/{id} lookup per candidate for its Solana mint and categories, remembered for a week.
// finished values only: a Worker request can't await a promise another request started
const memo = new Map<string, { at: number; v: any }>();
async function remember<T>(key: string, f: () => Promise<T>, ms: number): Promise<T> {
  const h = memo.get(key);
  if (h && Date.now() - h.at < ms) return h.v;
  const v = await f();
  memo.set(key, { at: Date.now(), v });
  return v;
}
const markets = (cat: string) => remember(`cat:${cat}`, () =>
  cg(`/coins/markets?vs_currency=usd&category=${cat}&order=market_cap_desc&per_page=120`, ROOT) as Promise<any[]>, 30 * 60_000);
type Info = { mint: string | null; bridged: boolean; tracker: boolean };
const info = (id: string) => remember<Info>(`coin:${id}`, async () => {
  const d = await cg(`/coins/${id}?localization=false&tickers=false&market_data=false&community_data=false&developer_data=false&sparkline=false`, ROOT);
  const p: Record<string, string> = d.platforms ?? {};
  const cats: string[] = (d.categories ?? []).filter(Boolean);
  return {
    mint: p.solana || null,
    bridged: ["ethereum", "binance-smart-chain"].some(k => p[k]),
    tracker: cats.some(c => TRACKER.test(c)),
  };
}, 7 * 86400_000);

const TRACKER = /stablecoin|liquid (re)?staking tokens|wrapped|bridged|tokenized|real world asset|xstocks|liquidity provider/i;
// cheap screen before spending a lookup: names that are obviously a dollar, a wrapper or a staked coin
const OBVIOUS = (c: any) => /usd|eur|btc|eth/i.test(c.symbol) || /staked|wrapped|bridged|dollar|treasury|fund|gold|liquidity provider/i.test(c.name);

async function byCap(min: number, max: number, limit: number): Promise<Candidate[]> {
  const [memes, eco] = await Promise.all([markets("solana-meme-coins"), markets("solana-ecosystem")]);
  const memeIds = new Set(memes.map((c: any) => c.id));
  const seen = new Set<string>();
  const pool = [...memes, ...eco]
    .filter(c => !seen.has(c.id) && seen.add(c.id))
    .filter(c => (c.market_cap ?? 0) >= min && (c.market_cap ?? 0) < max)
    // a coin nobody trades can't back an option: $50k a day is the floor
    .filter(c => (c.total_volume ?? 0) >= 50_000 && !OBVIOUS(c))
    .sort((a, b) => (b.market_cap ?? 0) - (a.market_cap ?? 0))
    .slice(0, 36);
  const out = new Map<string, Candidate>();
  // look coins up ten at a time, biggest first, until the board is full
  for (let i = 0; i < pool.length && out.size < limit; i += 10) {
    const batch = pool.slice(i, i + 10);
    const infos = await Promise.all(batch.map(c => info(c.id).catch(() => null)));
    batch.forEach((c, j) => {
      const f = infos[j];
      if (!f?.mint || SKIP.has(f.mint) || out.has(f.mint) || out.size >= limit) return;
      if (f.tracker || (!memeIds.has(c.id) && f.bridged)) return;
      out.set(f.mint, {
        mint: f.mint, symbol: String(c.symbol).toUpperCase(), name: c.name, image: c.image ?? null,
        liquidityUsd: 0, volume24hUsd: c.total_volume ?? 0, poolCreatedAt: "", dex: "", mcapUsd: c.market_cap,
      });
    });
  }
  return [...out.values()];
}

export async function list(name: ListName, limit = 12): Promise<Candidate[]> {
  if (name === "trending") {
    const d = await cg(`/networks/solana/trending_pools?duration=24h&include=base_token`);
    return candidates(d, 40).filter(listable).slice(0, limit);
  }
  if (name === "large") return byCap(100e6, Infinity, limit);
  if (name === "mid") return byCap(10e6, 100e6, limit);
  const d = await cg(
    `/pools/megafilter?networks=solana&sort=h24_volume_usd_desc&reserve_in_usd_min=20000&fdv_usd_min=${MIN_MCAP}&fdv_usd_max=10000000` +
    `&pool_created_hour_min=${MIN_DAYS * 24}&checks=good_gt_score,no_honeypot` +
    `&include_unknown_honeypot_tokens=true&include=base_token`,
  );
  return candidates(d, limit);
}

export async function search(q: string, limit = 8): Promise<Candidate[]> {
  const d = await cg(`/search/pools?query=${encodeURIComponent(q)}&network=solana&include=base_token`);
  return candidates(d, limit);
}
