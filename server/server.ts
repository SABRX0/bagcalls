// Bag Calls API. Keeps the CoinGecko key on the server; the browser never sees it.
// Run: CG_KEY=$(security find-generic-password -a "$USER" -s coingecko -w) bun run server/server.ts
import { market, ladder, price, type Kind, type Market } from "../pricing/engine";
import demo from "./demo-coins.json";
import { faucet, ops, startPricer } from "./devnet";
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

type DemoCoin = { symbol: string; name: string; mainnet: string; kind: string; devnet: string | null; decimals?: number };
const coins = demo as DemoCoin[];
const byAny = (t: string) => coins.find(c => c.mainnet === t || c.devnet === t);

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

async function api(url: URL, req: Request): Promise<Response> {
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

  if (url.pathname === "/api/coins") {
    // one row per demo coin: price, vol, and what a writer earns at the suggested strike this week
    const rows = await Promise.all(coins.map(async c => {
      try {
        const m = await getMarket(c.mainnet);
        const calls = ladder(m, "call", 7), puts = ladder(m, "put", 7);
        const sc = calls.rungs.find(r => r.strikeMult === calls.suggested)!;
        const sp = puts.rungs.find(r => r.strikeMult === puts.suggested)!;
        return { ...c, image: m.safety.image, spotUsd: m.spotUsd, spotSol: m.spotSol, volAnnual: m.volAnnual,
          change30d: m.change30d, liquidityUsd: m.pool.liquidityUsd, warnings: m.warnings,
          call: { strike: calls.suggested, premiumPct: sc.premiumPct, pItm: sc.pItm },
          put: { strike: puts.suggested, premiumPct: sp.premiumPct, pItm: sp.pItm } };
      } catch (e: any) {
        return { ...c, error: e?.message ?? String(e) };
      }
    }));
    return json(rows);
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
      if (url.pathname.startsWith("/api/")) return await api(url, req);
      const path = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1));
      if (path.includes("..")) return new Response("bad path", { status: 400 });
      const f = Bun.file(DIST + path);
      if (await f.exists()) return new Response(f);
      return new Response(Bun.file(DIST + "index.html")); // single page app routes
    } catch (e: any) {
      return json({ error: e?.message ?? String(e) }, 502);
    }
  },
});
console.log(`Bag Calls on http://127.0.0.1:${PORT}`);
if (process.env.PRICER !== "off") startPricer(coins, getMarket);
