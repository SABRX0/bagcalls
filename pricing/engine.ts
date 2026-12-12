// Bag Calls pricing engine.
// Prices a covered call on any Solana token from CoinGecko onchain data.
// Two prices: Black-Scholes on realised vol (the textbook number) and a
// bootstrap of the token's own hourly returns (keeps the fat tails that
// small coins actually have). The quote is the higher of the two plus a
// loading, so the seller is never paid less than the textbook price.

const ROOT = "https://pro-api.coingecko.com/api/v3";
const BASE = ROOT + "/onchain";
// The key lives on the server only. Bun reads it from the environment; a Cloudflare Worker
// passes its secret in with setCgKey. The browser imports the pure pricing functions and never calls cg().
let KEY: string | undefined = typeof process !== "undefined" ? process.env?.CG_KEY : undefined;
export function setCgKey(k: string | undefined) { if (k) KEY = k; }

export async function cg(path: string, base = BASE): Promise<any> {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!KEY) throw new Error("CG_KEY not set (read it from Keychain, never a file)");
    const r = await fetch(base + path, { headers: { "x-cg-pro-api-key": KEY } });
    if (r.status === 429) { await new Promise(r => setTimeout(r, 1500 * (attempt + 1))); continue; }
    if (!r.ok) throw new Error(`CoinGecko ${r.status} on ${path}`);
    return r.json();
  }
  throw new Error(`CoinGecko rate limited on ${path}`);
}

export type Pool = {
  address: string; name: string; dex: string; liquidityUsd: number; volume24hUsd: number; createdAt: string;
  buyers24h: number; sellers24h: number; mcapUsd: number | null;
};

// Every pool CoinGecko tracks for the token, deepest first. Pools that claim millions in reserve
// but trade almost nothing are spoofed and get dropped: they would fake both depth and price.
export async function pools(token: string): Promise<Pool[]> {
  const d = await cg(`/networks/solana/tokens/${token}/pools?page=1`);
  const all: Pool[] = (d.data ?? []).map((p: any) => ({
    address: p.attributes.address,
    name: p.attributes.name,
    dex: p.relationships?.dex?.data?.id ?? "?",
    liquidityUsd: Number(p.attributes.reserve_in_usd ?? 0),
    volume24hUsd: Number(p.attributes.volume_usd?.h24 ?? 0),
    createdAt: p.attributes.pool_created_at,
    buyers24h: Number(p.attributes.transactions?.h24?.buyers ?? 0),
    sellers24h: Number(p.attributes.transactions?.h24?.sellers ?? 0),
    // circulating cap when CoinGecko has it, fully diluted otherwise
    mcapUsd: Number(p.attributes.market_cap_usd) || Number(p.attributes.fdv_usd) || null,
  }));
  const sane = all.filter(p => !(p.liquidityUsd > 1_000_000 && p.volume24hUsd < p.liquidityUsd * 0.001));
  if (!sane.length) throw new Error("no pools for this token on CoinGecko");
  return sane.sort((a, b) => b.liquidityUsd - a.liquidityUsd);
}

export async function topPool(token: string): Promise<Pool> {
  return (await pools(token))[0];
}

export type Holders = { whalePct: number | null; lpPct: number | null; holders7dPct: number | null };

// Who could dump on an option holder: the largest wallet that is not a pool, and whether
// the holder base is growing or shrinking this week. Both optional, the quote never waits on them.
export async function holders(token: string, poolAddrs: string[]): Promise<Holders> {
  const [top, chart] = await Promise.allSettled([
    cg(`/networks/solana/tokens/${token}/top_holders`),
    cg(`/networks/solana/tokens/${token}/holders_chart?days=7`),
  ]);
  let whalePct: number | null = null, lpPct: number | null = null, holders7dPct: number | null = null;
  if (top.status === "fulfilled") {
    const list: any[] = top.value.data?.attributes?.holders ?? [];
    const isPool = (h: any) => h.label === "LP" || poolAddrs.includes(h.address);
    lpPct = list.filter(isPool).reduce((a, h) => a + Number(h.percentage ?? 0), 0);
    const w = list.find(h => !isPool(h));
    whalePct = w ? Number(w.percentage ?? 0) : null;
  }
  if (chart.status === "fulfilled") {
    const pts: [string, number][] = chart.value.data?.attributes?.token_holders_list ?? [];
    // growth from a near empty base (a coin days old) says nothing, so only report it from 100 holders up
    if (pts.length > 1 && pts[0][1] >= 100) holders7dPct = (pts[pts.length - 1][1] / pts[0][1] - 1) * 100;
  }
  return { whalePct, lpPct, holders7dPct };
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

// Vol measured on overlapping 24 hour moves instead of single hours. Young coins pump and fade inside
// a day, so hourly vol scaled up by the square root of time overstates how far they travel in a week.
// Falls back to hourly when there are too few days to measure.
export function dailyVol(returns: number[], halfLifeHours = 72): number {
  if (returns.length < 24 + 24) return ewmaVol(returns, halfLifeHours);
  const d: number[] = [];
  let sum = 0;
  for (let i = 0; i < returns.length; i++) {
    sum += returns[i];
    if (i >= 24) sum -= returns[i - 24];
    if (i >= 23) d.push(sum);
  }
  const lambda = Math.pow(0.5, 1 / halfLifeHours);
  let v = 0, w = 0, k = 1;
  for (let i = d.length - 1; i >= 0; i--) { v += k * d[i] * d[i]; w += k; k *= lambda; }
  return Math.sqrt((v / w) * 365);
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
  liquidityAllUsd: number; poolCount: number; holders: Holders; sources: string[];
  volume24hAllUsd: number; buyers24h: number; sellers24h: number; mcapUsd: number | null;
};

export async function market(token: string): Promise<Market> {
  const [all, sec, sol] = await Promise.all([pools(token), safety(token), solUsd()]);
  const pool = all[0];
  const [series, hold] = await Promise.all([
    hourlyCloses(pool.address, token, 720),
    holders(token, all.map(p => p.address)).catch(() => ({ whalePct: null, lpPct: null, holders7dPct: null })),
  ]);
  // A buyer exiting through an aggregator reaches every pool, so depth is the sum of them.
  const liquidityAllUsd = all.reduce((a, p) => a + p.liquidityUsd, 0);
  if (series.length < 2) throw new Error("not enough price history on CoinGecko");
  const closes = series.map(s => s.c);
  // If the history starts inside our 30 day window the coin is young and its first hours are the launch.
  // Launch candles (thousands of percent in an hour) never repeat, and replaying them would price every
  // option near spot, so the first 12 hours are left out of the vol and the replay.
  const young = series.length < 700;
  const raw = logReturns(young ? closes.slice(12) : closes);
  // One candle counts at most as a doubling or a halving. A single 8x hour would otherwise carry
  // the whole EWMA and every quote would sit near spot; the replay still keeps every other jump.
  const CAP = Math.LN2;
  const rets = raw.map(r => Math.max(-CAP, Math.min(CAP, r)));
  const last6 = closes.length > 6 ? closes[closes.length - 1] / closes[closes.length - 7] - 1 : 0;
  const spot = closes[closes.length - 1];
  const warnings: string[] = [];
  if (Math.abs(last6) > 0.5) warnings.push(`Moved ${last6 > 0 ? "+" : ""}${Math.round(last6 * 100)}% in the last 6 hours. Quotes will swing until it settles.`);
  if (young) warnings.push("Launch hours are left out of the price: the first 12 hours of a coin never repeat.");
  if (series.length < 24 * 7) warnings.push(`Only ${Math.round(series.length / 24)} days of history, so this price is a rough guess.`);
  if (pool.liquidityUsd < 20000) warnings.push(`Thin pool ($${Math.round(pool.liquidityUsd).toLocaleString()}). Coins received on exercise may be hard to sell.`);
  if (sec.freezeAuthority) warnings.push("Freeze authority is live. The issuer could freeze the vault holding these coins.");
  if (sec.mintAuthority) warnings.push("Mint authority is live. The issuer can print more of this coin.");
  if (sec.honeypot === "yes") warnings.push("Flagged as a honeypot: coins may not be sellable at all.");
  if (hold.whalePct != null && hold.whalePct >= 15) warnings.push(`One wallet outside the pools holds ${hold.whalePct.toFixed(1)}% of supply. If it sells, the price can gap through a strike.`);
  // Constant product, token side holds half the reserve: tokens tradable for <=10% price impact either way.
  const tokenReserve = (liquidityAllUsd / 2) / spot;
  return {
    token, pool, safety: sec, spotUsd: spot, spotSol: spot / sol, volAnnual: dailyVol(rets), hoursOfData: series.length,
    returns: rets, biggestHourUp: Math.exp(Math.max(0, ...raw)) - 1, biggestHourDown: Math.exp(Math.min(0, ...raw)) - 1,
    change30d: closes[closes.length - 1] / closes[0] - 1, maxTokensTradable: tokenReserve * (1 / 0.9 - 1), warnings, closes: series,
    liquidityAllUsd, poolCount: all.length, holders: hold, sources: SOURCES,
    // Summed over pools. A wallet trading in two pools counts twice, close enough for a crowd gauge.
    volume24hAllUsd: all.reduce((a, p) => a + p.volume24hUsd, 0),
    buyers24h: all.reduce((a, p) => a + p.buyers24h, 0), sellers24h: all.reduce((a, p) => a + p.sellers24h, 0),
    mcapUsd: pool.mcapUsd,
  };
}

// The CoinGecko endpoints behind every quote, shown on the coin page.
export const SOURCES = [
  "onchain/networks/solana/tokens/{mint}/pools",
  "onchain/networks/solana/pools/{pool}/ohlcv/hour",
  "onchain/networks/solana/tokens/{mint}/info",
  "onchain/networks/solana/tokens/{mint}/top_holders",
  "onchain/networks/solana/tokens/{mint}/holders_chart",
  "simple/price",
];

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

if ((import.meta as any).main && typeof (globalThis as any).Bun !== "undefined") {
  const [token, kind, k, d] = (process as any).argv.slice(2);
  const m = await market(token);
  console.log(m.safety.symbol, "vol", (m.volAnnual * 100).toFixed(0) + "%", m.warnings);
  console.log(JSON.stringify(price(m, (kind ?? "call") as Kind, Number(k ?? 2), Number(d ?? 7)), null, 2));
}
