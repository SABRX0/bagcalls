// Bag Calls pricing engine.
// Prices a covered call on any Solana token from CoinGecko onchain data.
// Two prices: Black-Scholes on realised vol (the textbook number) and a
// bootstrap of the token's own hourly returns (keeps the fat tails that
// small coins actually have). The quote is the higher of the two plus a
// loading, so the seller is never paid less than the textbook price.

const ROOT = "https://pro-api.coingecko.com/api/v3";
const BASE = ROOT + "/onchain";
const KEY = process.env.CG_KEY;

async function cg(path: string, base = BASE): Promise<any> {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!KEY) throw new Error("CG_KEY not set (read it from Keychain, never a file)");
    const r = await fetch(base + path, { headers: { "x-cg-pro-api-key": KEY } });
    if (r.status === 429) { await Bun.sleep(1500 * (attempt + 1)); continue; }
    if (!r.ok) throw new Error(`CoinGecko ${r.status} on ${path}`);
    return r.json();
  }
  throw new Error(`CoinGecko rate limited on ${path}`);
}

export type Pool = { address: string; name: string; dex: string; liquidityUsd: number; volume24hUsd: number; createdAt: string };

export async function topPool(token: string): Promise<Pool> {
  const d = await cg(`/networks/solana/tokens/${token}/pools?page=1`);
  const pools: Pool[] = (d.data ?? []).map((p: any) => ({
    address: p.attributes.address,
    name: p.attributes.name,
    dex: p.relationships?.dex?.data?.id ?? "?",
    liquidityUsd: Number(p.attributes.reserve_in_usd ?? 0),
    volume24hUsd: Number(p.attributes.volume_usd?.h24 ?? 0),
    createdAt: p.attributes.pool_created_at,
  }));
  if (!pools.length) throw new Error("no pools for this token on CoinGecko");
  pools.sort((a, b) => b.liquidityUsd - a.liquidityUsd);
  return pools[0];
}

// Hourly closes, oldest first. Up to `hours` back (CoinGecko caps 1000 per call).
export async function hourlyCloses(pool: string, token: string, hours = 720): Promise<{ t: number; c: number }[]> {
  const out: { t: number; c: number }[] = [];
  let before = Math.floor(Date.now() / 1000);
  while (out.length < hours) {
    const lim = Math.min(1000, hours - out.length);
    const d = await cg(`/networks/solana/pools/${pool}/ohlcv/hour?aggregate=1&limit=${lim}&before_timestamp=${before}&token=${token}`);
    const rows: number[][] = d.data?.attributes?.ohlcv_list ?? [];
    if (!rows.length) break;
    for (const r of rows) out.push({ t: r[0], c: r[4] });
    before = rows[rows.length - 1][0] - 1;
    if (rows.length < lim) break;
  }
  out.sort((a, b) => a.t - b.t);
  // CoinGecko skips hours with no trades; forward-fill so a quiet hour counts as zero return
  const filled: { t: number; c: number }[] = [];
  for (const p of out) {
    const last = filled[filled.length - 1];
    if (last) for (let t = last.t + 3600; t < p.t; t += 3600) filled.push({ t, c: last.c });
    filled.push(p);
  }
  return filled;
}

const HOURS_PER_YEAR = 24 * 365;

function logReturns(closes: number[]): number[] {
  const r: number[] = [];
  for (let i = 1; i < closes.length; i++) if (closes[i] > 0 && closes[i - 1] > 0) r.push(Math.log(closes[i] / closes[i - 1]));
  return r;
}

// EWMA vol, half-life 3 days, annualised. Recent moves matter more for coins that change character fast.
export function ewmaVol(returns: number[], halfLifeHours = 72): number {
  const lambda = Math.pow(0.5, 1 / halfLifeHours);
  let v = 0, w = 0, k = 1;
  for (let i = returns.length - 1; i >= 0; i--) { v += k * returns[i] * returns[i]; w += k; k *= lambda; }
  return Math.sqrt((v / w) * HOURS_PER_YEAR);
}

function normCdf(x: number): number {
  // Abramowitz-Stegun 7.1.26
  const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-(x * x) / 2);
  return x >= 0 ? 0.5 * (1 + y) : 0.5 * (1 - y);
}

// Call value as a fraction of spot, r = 0. k = strike / spot.
export function bsCall(k: number, vol: number, years: number): number {
  if (vol <= 0 || years <= 0) return Math.max(1 - k, 0);
  const s = vol * Math.sqrt(years);
  const d1 = (-Math.log(k) + 0.5 * s * s) / s;
  return normCdf(d1) - k * normCdf(d1 - s);
}

export type Kind = "call" | "put";

// Black-Scholes put by put-call parity (r = 0): P = C - (1 - k)
export function bsPut(k: number, vol: number, years: number): number {
  return Math.max(bsCall(k, vol, years) - (1 - k), 0);
}

// Block bootstrap: resample 24h blocks of real returns so pumps and dumps keep their shape.
// Returns end prices as multiples of spot, rescaled so their mean is exactly 1.
export function bootstrapEnds(returns: number[], hours: number, paths = 20000, block = 24): Float64Array | null {
  if (returns.length < block * 3) return null;
  // de-mean: price the shape of moves, not the trend of the last month
  const mu = returns.reduce((a, b) => a + b, 0) / returns.length;
  const r = returns.map(x => x - mu);
  const nBlocks = Math.ceil(hours / block);
  const ends = new Float64Array(paths);
  let mean = 0;
  for (let p = 0; p < paths; p++) {
    let lr = 0, h = 0;
    for (let b = 0; b < nBlocks; b++) {
      const start = Math.floor(Math.random() * (r.length - block));
      for (let j = 0; j < block && h < hours; j++, h++) lr += r[start + j];
    }
    ends[p] = Math.exp(lr);
    mean += ends[p];
  }
  mean /= paths;
  // martingale correction: E[S_T] = spot, otherwise convexity alone inflates calls
  for (let p = 0; p < paths; p++) ends[p] /= mean;
  return ends;
}

export function payoffFromEnds(ends: Float64Array, k: number, kind: Kind): { price: number; pItm: number } {
  let pay = 0, itm = 0;
  for (const st of ends) {
    const v = kind === "call" ? st - k : k - st;
    if (v > 0) { pay += v; itm++; }
  }
  return { price: pay / ends.length, pItm: itm / ends.length };
}

// SOL/USD, cached for a minute: strikes and premiums settle in SOL
let solCache = { at: 0, usd: 0 };
export async function solUsd(): Promise<number> {
  if (Date.now() - solCache.at < 60_000 && solCache.usd > 0) return solCache.usd;
  const d = await cg("/simple/price?ids=solana&vs_currencies=usd", ROOT);
  solCache = { at: Date.now(), usd: Number(d.solana.usd) };
  return solCache.usd;
}

export type Safety = {
  name: string; symbol: string; image: string | null; mintAuthority: boolean; freezeAuthority: boolean;
  honeypot: string; holders: number | null; top10Pct: number | null; gtScore: number | null; categories: string[];
};

export async function safety(token: string): Promise<Safety> {
  const a = (await cg(`/networks/solana/tokens/${token}/info`)).data?.attributes ?? {};
  return {
    name: a.name ?? "?", symbol: a.symbol ?? "?", image: a.image_url ?? null,
    mintAuthority: a.mint_authority === "yes", freezeAuthority: a.freeze_authority === "yes",
    honeypot: a.is_honeypot ?? "unknown", holders: a.holders?.count ?? null,
    top10Pct: a.holders?.distribution_percentage?.top_10 != null ? Number(a.holders.distribution_percentage.top_10) : null,
    gtScore: a.gt_score ?? null, categories: a.categories ?? [],
  };
}

// Everything that does not depend on strike: fetched once per token, reused for every strike and expiry.
export type Market = {
  token: string; pool: Pool; safety: Safety; spotUsd: number; spotSol: number; volAnnual: number;
  hoursOfData: number; returns: number[]; biggestHourUp: number; biggestHourDown: number; change30d: number;
  maxTokensTradable: number; warnings: string[]; closes: { t: number; c: number }[];
};

export async function market(token: string): Promise<Market> {
  const [pool, sec, sol] = await Promise.all([topPool(token), safety(token), solUsd()]);
  const series = await hourlyCloses(pool.address, token, 720);
  if (series.length < 2) throw new Error("not enough price history on CoinGecko");
  const closes = series.map(s => s.c);
  const rets = logReturns(closes);
  const spot = closes[closes.length - 1];
  const warnings: string[] = [];
  if (series.length < 24 * 7) warnings.push(`Only ${Math.round(series.length / 24)} days of history, so this price is a rough guess.`);
  if (pool.liquidityUsd < 20000) warnings.push(`Thin pool ($${Math.round(pool.liquidityUsd).toLocaleString()}). Coins received on exercise may be hard to sell.`);
  if (sec.freezeAuthority) warnings.push("Freeze authority is live. The issuer could freeze the vault holding these coins.");
  if (sec.mintAuthority) warnings.push("Mint authority is live. The issuer can print more of this coin.");
  if (sec.honeypot === "yes") warnings.push("Flagged as a honeypot: coins may not be sellable at all.");
  // Constant product, token side holds half the reserve: tokens tradable for <=10% price impact either way.
  const tokenReserve = (pool.liquidityUsd / 2) / spot;
  return {
    token, pool, safety: sec, spotUsd: spot, spotSol: spot / sol, volAnnual: ewmaVol(rets), hoursOfData: series.length,
    returns: rets, biggestHourUp: Math.exp(Math.max(0, ...rets)) - 1, biggestHourDown: Math.exp(Math.min(0, ...rets)) - 1,
    change30d: closes[closes.length - 1] / closes[0] - 1, maxTokensTradable: tokenReserve * (1 / 0.9 - 1), warnings, closes: series,
  };
}

export type Quote = {
  kind: Kind; strikeMult: number; days: number; strikeUsd: number;
  bsPct: number; bootPct: number; fairPct: number; premiumPct: number; premiumPerTokenUsd: number; pItm: number;
};

export const LOADING = 1.15; // 15% over fair value goes to the writer as edge for taking the other side

// Prices one strike from a Market. Pass shared `ends` to price a whole ladder off the same simulated paths.
export function price(m: Market, kind: Kind, strikeMult: number, days: number, ends?: Float64Array | null): Quote {
  const years = days / 365;
  const bs = kind === "call" ? bsCall(strikeMult, m.volAnnual, years) : bsPut(strikeMult, m.volAnnual, years);
  const e = ends === undefined ? bootstrapEnds(m.returns, days * 24) : ends;
  const boot = e ? payoffFromEnds(e, strikeMult, kind) : { price: NaN, pItm: NaN };
  const fair = Number.isFinite(boot.price) ? Math.max(bs, boot.price) : bs;
  const prem = fair * LOADING;
  return {
    kind, strikeMult, days, strikeUsd: strikeMult * m.spotUsd,
    bsPct: bs * 100, bootPct: boot.price * 100, fairPct: fair * 100, premiumPct: prem * 100,
    premiumPerTokenUsd: prem * m.spotUsd, pItm: boot.pItm,
  };
}

export const CALL_LADDER = [1.1, 1.2, 1.3, 1.5, 2, 3, 5];
export const PUT_LADDER = [0.9, 0.8, 0.7, 0.5, 0.3];

// Whole ladder for one kind and expiry, plus the suggested strike: the first rung with
// roughly a one in six chance of finishing in the money.
export function ladder(m: Market, kind: Kind, days: number) {
  const ends = bootstrapEnds(m.returns, days * 24);
  const rungs = (kind === "call" ? CALL_LADDER : PUT_LADDER).map(k => price(m, kind, k, days, ends));
  const pick = rungs.find(q => q.pItm <= 0.17) ?? rungs[rungs.length - 1];
  return { kind, days, suggested: pick.strikeMult, rungs };
}

if (import.meta.main) {
  const [token, kind, k, d] = process.argv.slice(2);
  const m = await market(token);
  console.log(m.safety.symbol, "vol", (m.volAnnual * 100).toFixed(0) + "%", m.warnings);
  console.log(JSON.stringify(price(m, (kind ?? "call") as Kind, Number(k ?? 2), Number(d ?? 7)), null, 2));
}
