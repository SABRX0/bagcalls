// Bag Calls API. Keeps the CoinGecko key on the server; the browser never sees it.
// Run: CG_KEY=$(security find-generic-password -a "$USER" -s coingecko -w) bun run server/server.ts
import { market, ladder, price, type Kind, type Market } from "../pricing/engine";
import demo from "./demo-coins.json";
import { faucet, loadStandins, ops, standin, startPricer, type Coin } from "./devnet";
import { list, search, MIN_DAYS, MIN_MCAP, type Candidate, type ListName } from "./discover";
import { isAddress, type Address } from "@solana/kit";

const PORT = Number(process.env.PORT ?? 8787);
const DIST = new URL("../app/dist/", import.meta.url).pathname;

// Market data per token for 2 minutes: hourly candles do not move faster than that,
// and it keeps us far inside the API rate limit.
const inflight = new Map<string, { at: number; p: Promise<Market> }>();
function getMarket(token: string): Promise<Market> {
  const hit = inflight.get(token);
  if (hit && Date.now() - hit.at < 120_000) return hit.p;
  const p = market(token);
  inflight.set(token, { at: Date.now(), p });
  p.catch(() => inflight.delete(token));
  return p;
}

// What the browser gets: everything except the raw return series
function publicMarket(m: Market) {
  const { returns, ...rest } = m;
  return rest;
}

// Curated demo coins, then every coin a visitor added. The pricer watches both.
const demoCoins = demo as Coin[];
const coins: Coin[] = [...demoCoins, ...loadStandins()];
const byAny = (t: string) => coins.find(c => c.mainnet === t || c.devnet === t);

// One board row: price, vol, and what a writer earns at the suggested strike this week
async function row(c: Coin & { image?: string | null; mcapUsd?: number | null }) {
  try {
    const m = await getMarket(c.mainnet);
    const calls = ladder(m, "call", 7), puts = ladder(m, "put", 7);
    const sc = calls.rungs.find(r => r.strikeMult === calls.suggested)!;
    const sp = puts.rungs.find(r => r.strikeMult === puts.suggested)!;
    return { ...c, image: m.safety.image ?? c.image ?? null, spotUsd: m.spotUsd, spotSol: m.spotSol, volAnnual: m.volAnnual,
      change30d: m.change30d, liquidityUsd: m.liquidityAllUsd, warnings: m.warnings, whalePct: m.holders.whalePct,
      holders7dPct: m.holders.holders7dPct, hoursOfData: m.hoursOfData,
      mcapUsd: c.mcapUsd ?? m.mcapUsd, volume24hUsd: m.volume24hAllUsd, buyers24h: m.buyers24h, sellers24h: m.sellers24h,
      call: { strike: calls.suggested, premiumPct: sc.premiumPct, pItm: sc.pItm },
      put: { strike: puts.suggested, premiumPct: sp.premiumPct, pItm: sp.pItm } };
  } catch (e: any) {
    return { ...c, error: e?.message ?? String(e) };
  }
}

function ageLabel(iso: string) {
  const d = Math.floor((Date.now() - Date.parse(iso)) / 86400_000);
  return d < 1 ? "pool under a day old" : d === 1 ? "pool 1 day old" : `pool ${d} days old`;
}
const asCoin = (c: Candidate): Coin & { image: string | null; mcapUsd: number | null } => {
  const known = byAny(c.mint);
  return { symbol: c.symbol, name: c.name, mainnet: c.mint, devnet: known?.devnet ?? null, decimals: known?.decimals,
    kind: c.poolCreatedAt ? `${ageLabel(c.poolCreatedAt)} · ${c.dex}` : c.name, image: c.image, mcapUsd: c.mcapUsd ?? null };
};

// Discovery lists cost one CoinGecko call plus a market per coin: cache five minutes.
const lists = new Map<string, { at: number; p: Promise<unknown> }>();
function cached<T>(key: string, ms: number, f: () => Promise<T>): Promise<T> {
  const hit = lists.get(key);
  if (hit && Date.now() - hit.at < ms) return hit.p as Promise<T>;
  const p = f();
  lists.set(key, { at: Date.now(), p });
  p.catch(() => lists.delete(key));
  return p;
}

// The app works with devnet stand-in mints; prices always come from the mainnet token.
function mainnetOf(t: string) { return byAny(t)?.mainnet ?? t; }

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const num = (v: string | null, d: number, lo: number, hi: number) => {
  const n = Number(v ?? d);
  return Number.isFinite(n) ? Math.min(Math.max(n, lo), hi) : d;
};

// Every response: no framing (a wallet page inside someone else's frame can be clickjacked),
// no MIME sniffing, no referrer leaking a wallet's coin page to outside sites.
const SECURITY_HEADERS: Record<string, string> = {
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": "frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};
function secure(r: Response): Response {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) r.headers.set(k, v);
  return r;
}

async function api(url: URL, req: Request): Promise<Response> {
  // POSTs must be JSON. A browser can't send that cross-site without a CORS preflight, which this
  // server never answers, so another website can't fire faucet drips or coin adds through a visitor.
  if (req.method === "POST" && !(req.headers.get("content-type") ?? "").startsWith("application/json")) {
    return json({ error: "send JSON" }, 415);
  }
  if (url.pathname === "/api/config") {
    const c = await ops();
    return json({ pricer: c?.payer.address ?? null, cluster: "devnet" });
  }
  if (url.pathname === "/api/faucet" && req.method === "POST") {
    const body = await req.json().catch(() => ({}));
    const owner = String(body?.owner ?? "");
    if (!isAddress(owner)) return json({ error: "bad wallet address" }, 400);
    return json(await faucet(owner as Address, coins, getMarket));
  }

  if (url.pathname === "/api/coins") return json(await Promise.all(demoCoins.map(row)));

  if (url.pathname === "/api/discover") {
    const asked = url.searchParams.get("list") as ListName;
    const name: ListName = (["trending", "large", "mid", "tail"] as const).includes(asked) ? asked : "trending";
    const rows = await cached(`list:${name}`, 300_000, async () => {
      const cands = await list(name);
      const out = await Promise.all(cands.map(c => row(asCoin(c))));
      // size tabs read biggest first; trending and the long tail lead with the best weekly income for a call writer
      if (name === "large" || name === "mid") return out.sort((a: any, b: any) => (b.mcapUsd ?? -1) - (a.mcapUsd ?? -1));
      return out.sort((a: any, b: any) => (b.call?.premiumPct ?? -1) - (a.call?.premiumPct ?? -1));
    });
    return json(rows);
  }

  if (url.pathname === "/api/search") {
    const q = (url.searchParams.get("q") ?? "").trim().slice(0, 64);
    if (q.length < 2) return json([]);
    const hits = await cached(`search:${q.toLowerCase()}`, 300_000, () => search(q));
    return json(hits.map(c => ({ ...c, devnet: byAny(c.mint)?.devnet ?? null })));
  }

  if (url.pathname === "/api/standin" && req.method === "POST") {
    const body = await req.json().catch(() => ({}));
    const owner = String(body?.owner ?? ""), mint = String(body?.mint ?? "");
    if (!isAddress(owner)) return json({ error: "bad wallet address" }, 400);
    if (!BASE58.test(mint)) return json({ error: "bad token address" }, 400);
    const main = mainnetOf(mint);
    const m = await getMarket(main);
    // the floors gate new coins; a coin already on devnet can always be dripped
    const exists = coins.some(x => x.mainnet === main && x.devnet);
    if (!exists && m.hoursOfData < MIN_DAYS * 24) return json({ error: "Under a week of price history, too little to price a week long option." }, 400);
    if (!exists && (m.mcapUsd ?? 0) < MIN_MCAP) return json({ error: "Under $1M market cap, too small to list." }, 400);
    if (!exists && m.liquidityAllUsd < 10_000) return json({ error: "Under $10k of pool liquidity, too thin to exercise into." }, 400);
    if (!exists && m.safety.honeypot === "yes") return json({ error: "CoinGecko flags this coin as a honeypot." }, 400);
    const r = await standin(owner as Address, main, coins,
      { symbol: m.safety.symbol, name: m.safety.name, kind: `added · ${m.pool.dex}` }, m);
    return json({ devnet: r.coin.devnet, minted: r.minted, symbol: r.coin.symbol, sol: r.sol });
  }

  const token = url.searchParams.get("token") ?? "";
  if (!BASE58.test(token)) return json({ error: "bad token address" }, 400);
  const m = await getMarket(mainnetOf(token));
  const days = num(url.searchParams.get("days"), 7, 1, 90);
  const kind: Kind = url.searchParams.get("kind") === "put" ? "put" : "call";

  if (url.pathname === "/api/market") return json({ coin: byAny(token) ?? null, market: publicMarket(m) });
  if (url.pathname === "/api/ladder") return json(ladder(m, kind, days));
  if (url.pathname === "/api/quote") {
    const k = num(url.searchParams.get("strike"), kind === "call" ? 2 : 0.5, 0.05, 20);
    return json({ quote: price(m, kind, k, days), spotUsd: m.spotUsd, spotSol: m.spotSol, warnings: m.warnings, maxTokensTradable: m.maxTokensTradable });
  }
  return json({ error: "not found" }, 404);
}

Bun.serve({
  port: PORT,
  hostname: process.env.HOST ?? "127.0.0.1",
  async fetch(req) {
    const url = new URL(req.url);
    try {
      if (url.pathname.startsWith("/api/")) return secure(await api(url, req));
      const path = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1));
      if (path.includes("..")) return secure(new Response("bad path", { status: 400 }));
      const f = Bun.file(DIST + path);
      if (await f.exists()) return secure(new Response(f));
      return secure(new Response(Bun.file(DIST + "index.html"))); // single page app routes
    } catch (e: any) {
      return secure(json({ error: e?.message ?? String(e) }, 502));
    }
  },
});
console.log(`Bag Calls on http://127.0.0.1:${PORT}`);
if (process.env.PRICER !== "off") startPricer(coins, getMarket);
