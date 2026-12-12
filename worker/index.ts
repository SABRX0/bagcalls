// Bag Calls on Cloudflare Workers, free plan. Static app from app/dist (wrangler.toml [assets]);
// /api/* runs here. Secrets: CG_KEY (CoinGecko) and OPS_KEY (the devnet ops keypair, a JSON byte array).
// KV binding STORE keeps drip throttles and the coins visitors added. A cron reprices listings each minute.
import { createApp } from "../server/app";
import type { Store } from "../server/devnet";

// The few Workers runtime types used here, declared locally to avoid a types dependency
type KVNamespace = { get(k: string): Promise<string | null>; put(k: string, v: string, o?: { expirationTtl?: number }): Promise<void> };
type ExecutionContext = { waitUntil(p: Promise<unknown>): void };
type Env = { STORE: KVNamespace; CG_KEY: string; OPS_KEY?: string };

const kvStore = (kv: KVNamespace): Store => ({
  get: k => kv.get(k),
  put: (k, v, ttl) => kv.put(k, v, ttl ? { expirationTtl: Math.max(60, ttl) } : undefined),
});

let app: ReturnType<typeof createApp> | null = null;
function appFor(env: Env) {
  if (app) return app;
  app = createApp({
    store: kvStore(env.STORE),
    cgKey: env.CG_KEY,
    opsKey: env.OPS_KEY ? new Uint8Array(JSON.parse(env.OPS_KEY)) : null,
    loadAdded: async () => JSON.parse((await env.STORE.get("added")) ?? "[]"),
    saveAdded: async added => env.STORE.put("added", JSON.stringify(added)),
  });
  return app;
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    return appFor(env).handle(req);
  },
  // Free cron: 10ms of CPU, so a short replay and at most three reprices a minute.
  async scheduled(_e: unknown, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(appFor(env).tick({ paths: 2000, maxUpdates: 3 }));
  },
};
