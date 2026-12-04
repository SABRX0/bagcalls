// Bag Calls pricing engine.
// Prices a covered call on any Solana token from CoinGecko onchain data.
// Two prices: Black-Scholes on realised vol (the textbook number) and a
// bootstrap of the token's own hourly returns (keeps the fat tails that
// small coins actually have). The quote is the higher of the two plus a
// loading, so the seller is never paid less than the textbook price.

const BASE = "https://pro-api.coingecko.com/api/v3/onchain";
const KEY = process.env.CG_KEY;
if (!KEY) throw new Error("CG_KEY not set (read it from Keychain, never a file)");

async function cg(path: string): Promise<any> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await fetch(BASE + path, { headers: { "x-cg-pro-api-key": KEY! } });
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

// Block bootstrap: resample 24h blocks of real returns so pumps and dumps keep their shape.
export function bootstrapCall(returns: number[], k: number, hours: number, paths = 20000, block = 24): { price: number; pItm: number } {
  if (returns.length < block * 3) return { price: NaN, pItm: NaN };
  // de-mean: we price the shape of moves, not the trend of the last month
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
  // martingale correction: rescale so E[S_T] = spot, otherwise convexity alone inflates the call
  let payoff = 0, itm = 0;
  for (let p = 0; p < paths; p++) {
    const st = ends[p] / mean;
    if (st > k) { payoff += st - k; itm++; }
  }
  return { price: payoff / paths, pItm: itm / paths };
}

export type Quote = {
  token: string; pool: Pool; spotUsd: number; strikeMult: number; days: number;
  volAnnual: number; hoursOfData: number;
  bsPerToken: number; bootPerToken: number; premiumPerToken: number; premiumPctOfSpot: number;
  pItm: number; maxTokensSellable: number; warnings: string[];
  biggestHourUp: number; biggestHourDown: number; change30d: number;
};

const LOADING = 1.15; // 15% over fair value goes to the seller as edge for taking the other side

export async function quote(token: string, strikeMult = 2, days = 7): Promise<Quote> {
  const pool = await topPool(token);
  const series = await hourlyCloses(pool.address, token, 720);
  const closes = series.map(s => s.c);
  const rets = logReturns(closes);
  const spot = closes[closes.length - 1];
  const vol = ewmaVol(rets);
  const years = days / 365;
  const bs = bsCall(strikeMult, vol, years);
  const boot = bootstrapCall(rets, strikeMult, days * 24);
  const fair = Number.isFinite(boot.price) ? Math.max(bs, boot.price) : bs;
  const premiumFrac = fair * LOADING;
  const warnings: string[] = [];
  if (series.length < 24 * 7) warnings.push(`only ${series.length}h of history: price is a guess`);
  if (pool.liquidityUsd < 20000) warnings.push(`thin pool ($${Math.round(pool.liquidityUsd)}): exercising buyer may not be able to sell`);
  // How many tokens can be sold into the top pool for <=10% impact, assuming constant product, token side = half the reserve.
  const tokenReserve = (pool.liquidityUsd / 2) / spot;
  const maxSell = tokenReserve * (1 / 0.9 - 1);
  return {
    token, pool, spotUsd: spot, strikeMult, days, volAnnual: vol, hoursOfData: series.length,
    bsPerToken: bs * spot, bootPerToken: boot.price * spot, premiumPerToken: premiumFrac * spot,
    premiumPctOfSpot: premiumFrac * 100, pItm: boot.pItm, maxTokensSellable: maxSell, warnings,
    // shown next to every quote so a buyer can see why a premium is high
    biggestHourUp: Math.exp(Math.max(0, ...rets)) - 1,
    biggestHourDown: Math.exp(Math.min(0, ...rets)) - 1,
    change30d: closes[closes.length - 1] / closes[0] - 1,
  };
}

if (import.meta.main) {
  const [token, k, d] = process.argv.slice(2);
  const q = await quote(token, Number(k ?? 2), Number(d ?? 7));
  console.log(JSON.stringify(q, null, 2));
}
