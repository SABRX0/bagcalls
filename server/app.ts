// Bag Calls API, runtime neutral. The Bun server (server/server.ts) and the Cloudflare Worker
// (worker/index.ts) both wrap this. It keeps the CoinGecko key and the devnet ops key on the server,
// fetches and summarises market data, and signs devnet transactions. Option prices are computed in
// the browser from the market data, so no request here does heavy math (a free Worker gets 10ms of CPU).
import { isAddress, type Address } from "@solana/kit";
import { market, setCgKey, type Market } from "../pricing/engine";
import demo from "./demo-coins.json";
import { faucet, ops, pricerTick, setOpsKey, standin, type Coin, type Store } from "./devnet";
import { list, search, MIN_DAYS, MIN_MCAP, type Candidate, type ListName } from "./discover";

export type AppOptions = {
  store: Store;
  loadAdded: () => Promise<Coin[]>;          // coins visitors added to the demo
  saveAdded: (added: Coin[]) => Promise<void>;
  cgKey?: string;
  opsKey?: Uint8Array | null;
};

// Every response: no framing (a wallet page inside someone else's frame can be clickjacked),
// no MIME sniffing, no referrer leaking a wallet's coin page to outside sites.
export const SECURITY_HEADERS: Record<string, string> = {
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": "frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};
export function secure(r: Response): Response {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) r.headers.set(k, v);
  return r;
}
export function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const demoCoins = demo as Coin[];

function ageLabel(iso: string) {
  const d = Math.floor((Date.now() - Date.parse(iso)) / 86400_000);
  return d < 1 ? "pool under a day old" : d === 1 ? "pool 1 day old" : `pool ${d} days old`;
}

export function createApp(o: AppOptions) {
  setCgKey(o.cgKey);
  if (o.opsKey !== undefined) setOpsKey(o.opsKey);

  // Demo coins plus every coin a visitor added. A Worker runs as many copies, so the added list
  // is re-read from storage once a minute.
  const coins: Coin[] = [...demoCoins];
  let loadedAt = 0;
  async function refreshCoins() {
    if (Date.now() - loadedAt < 60_000) return;
    loadedAt = Date.now();
    const added = await o.loadAdded().catch(() => []);
    for (const c of added) if (!coins.some(x => x.devnet === c.devnet)) coins.push(c);
  }
  const byAny = (t: string) => coins.find(c => c.mainnet === t || c.devnet === t);
  const mainnetOf = (t: string) => byAny(t)?.mainnet ?? t;

  // Market data per token for 2 minutes: hourly candles do not move faster than that,
  // and it keeps us far inside the API rate limit.
  const markets = new Map<string, { at: number; p: Promise<Market> }>();
  function getMarket(token: string): Promise<Market> {
    const hit = markets.get(token);
    if (hit && Date.now() - hit.at < 120_000) return hit.p;
    const p = market(token);
    markets.set(token, { at: Date.now(), p });
    p.catch(() => markets.delete(token));
    return p;
  }

  // Lists and searches for five minutes
  const lists = new Map<string, { at: number; p: Promise<unknown> }>();
  function cached<T>(key: string, ms: number, f: () => Promise<T>): Promise<T> {
    const hit = lists.get(key);
    if (hit && Date.now() - hit.at < ms) return hit.p as Promise<T>;
    const p = f();
    lists.set(key, { at: Date.now(), p });
    p.catch(() => lists.delete(key));
    return p;
  }

  const asCoin = (c: Candidate) => {
    const known = byAny(c.mint);
    return {
      symbol: c.symbol, name: c.name, mainnet: c.mint, devnet: known?.devnet ?? null, decimals: known?.decimals,
      kind: c.poolCreatedAt ? `${ageLabel(c.poolCreatedAt)} · ${c.dex}` : c.name, image: c.image, mcapUsd: c.mcapUsd ?? null,
    };
  };

  async function api(url: URL, req: Request): Promise<Response> {
    // POSTs must be JSON. A browser can't send that cross-site without a CORS preflight, which this
    // server never answers, so another website can't fire faucet drips or coin adds through a visitor.
    if (req.method === "POST" && !(req.headers.get("content-type") ?? "").startsWith("application/json")) {
      return json({ error: "send JSON" }, 415);
    }
    await refreshCoins();

    if (url.pathname === "/api/config") {
      const c = await ops();
      return json({ pricer: c?.payer.address ?? null, cluster: "devnet" });
    }
    if (url.pathname === "/api/faucet" && req.method === "POST") {
      const body = await req.json().catch(() => ({}));
      const owner = String(body?.owner ?? "");
      if (!isAddress(owner)) return json({ error: "bad wallet address" }, 400);
      return json(await faucet(o.store, owner as Address, coins.filter(c => !c.kind?.startsWith("added")), getMarket));
    }

    // Coin lists carry no prices: the browser fetches each coin's market and prices it.
    if (url.pathname === "/api/coins") return json(demoCoins);

    if (url.pathname === "/api/discover") {
      const asked = url.searchParams.get("list") as ListName;
      const name: ListName = (["trending", "large", "mid", "tail"] as const).includes(asked) ? asked : "trending";
      const cands = await cached(`list:${name}`, 300_000, () => list(name));
      return json(cands.map(asCoin));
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
      const r = await standin(o.store, owner as Address, main, coins,
        { symbol: m.safety.symbol, name: m.safety.name, kind: `added · ${m.pool.dex}`, image: m.safety.image }, m, o.saveAdded);
      return json({ devnet: r.coin.devnet, minted: r.minted, symbol: r.coin.symbol, sol: r.sol });
    }

    if (url.pathname === "/api/market") {
      const token = url.searchParams.get("token") ?? "";
      if (!BASE58.test(token)) return json({ error: "bad token address" }, 400);
      return json({ coin: byAny(token) ?? null, market: await getMarket(mainnetOf(token)) });
    }
    return json({ error: "not found" }, 404);
  }

  return {
    async handle(req: Request): Promise<Response> {
      try {
        return secure(await api(new URL(req.url), req));
      } catch (e: any) {
        return secure(json({ error: e?.message ?? String(e) }, 502));
      }
    },
    // One pricer pass. The Worker caps it to fit a free cron; Bun runs it in full.
    async tick(opts?: { paths?: number; maxUpdates?: number }) {
      await refreshCoins();
      await pricerTick(coins, getMarket, console.log, opts);
    },
  };
}
