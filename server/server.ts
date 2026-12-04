// Bag Calls API: keeps the CoinGecko key on the server, serves quotes and the built app.
// Run: CG_KEY=$(security find-generic-password -a "$USER" -s coingecko -w) bun run server/server.ts
import { quote, topPool, hourlyCloses } from "../pricing/engine";
import demo from "./demo-coins.json";

const PORT = Number(process.env.PORT ?? 8787);
const DIST = new URL("../app/dist/", import.meta.url).pathname;

// 60s cache per (token, strike, days): CoinGecko hourly data does not change faster than that
const cache = new Map<string, { at: number; body: unknown }>();
async function cached<T>(key: string, ttlMs: number, fn: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.body as T;
  const body = await fn();
  cache.set(key, { at: Date.now(), body });
  return body;
}

// Suggested strike: aim for roughly a 1 in 6 chance of finishing in the money,
// so big coins get near strikes and wild small coins get far ones.
async function suggest(token: string, days: number) {
  const ladder = [1.1, 1.2, 1.3, 1.5, 2, 3, 5];
  const quotes = [];
  for (const k of ladder) quotes.push(await cached(`q:${token}:${k}:${days}`, 60_000, () => quote(token, k, days)));
  const pick = quotes.find(q => q.pItm <= 0.17) ?? quotes[quotes.length - 1];
  return { suggested: pick.strikeMult, ladder: quotes.map(q => ({ strike: q.strikeMult, premiumPct: q.premiumPctOfSpot, pItm: q.pItm })) };
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "access-control-allow-origin": "*" } });
}

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

Bun.serve({
  port: PORT,
  hostname: "127.0.0.1",
  async fetch(req) {
    const url = new URL(req.url);
    try {
      if (url.pathname === "/api/coins") return json(demo);
      if (url.pathname === "/api/quote" || url.pathname === "/api/suggest" || url.pathname === "/api/chart") {
        const token = url.searchParams.get("token") ?? "";
        if (!BASE58.test(token)) return json({ error: "bad token address" }, 400);
        const days = Math.min(Math.max(Number(url.searchParams.get("days") ?? 7), 1), 90);
        if (url.pathname === "/api/suggest") return json(await suggest(token, days));
        if (url.pathname === "/api/chart") {
          return json(await cached(`c:${token}`, 300_000, async () => {
            const p = await topPool(token);
            return { pool: p, closes: await hourlyCloses(p.address, token, 24 * 30) };
          }));
        }
        const k = Math.min(Math.max(Number(url.searchParams.get("strike") ?? 2), 1.01), 20);
        return json(await cached(`q:${token}:${k}:${days}`, 60_000, () => quote(token, k, days)));
      }
      // static app
      const path = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
      if (path.includes("..")) return new Response("no", { status: 400 });
      const f = Bun.file(DIST + path);
      if (await f.exists()) return new Response(f);
      return new Response(Bun.file(DIST + "index.html"));
    } catch (e: any) {
      return json({ error: e?.message ?? String(e) }, 502);
    }
  },
});
console.log(`Bag Calls API on http://127.0.0.1:${PORT}`);
