// Bag Calls on Bun, for local runs: serves the built app and the API.
// Run: CG_KEY=$(security find-generic-password -a "$USER" -s coingecko -w) bun run server/server.ts
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createApp, secure } from "./app";
import { memoryStore } from "./devnet";
import { keyBytes } from "../shared/keyfile";

const PORT = Number(process.env.PORT ?? 8787);
const DIST = new URL("../app/dist/", import.meta.url).pathname;
const OPS_PATH = new URL("../keys/ops.json", import.meta.url).pathname;
const STANDINS_PATH = new URL("./standins.json", import.meta.url).pathname;

const app = createApp({
  store: memoryStore(),
  cgKey: process.env.CG_KEY,
  opsKey: existsSync(OPS_PATH) ? keyBytes(OPS_PATH) : null,
  loadAdded: async () => { try { return JSON.parse(readFileSync(STANDINS_PATH, "utf8")); } catch { return []; } },
  saveAdded: async added => writeFileSync(STANDINS_PATH, JSON.stringify(added, null, 2) + "\n"),
});

Bun.serve({
  port: PORT,
  hostname: process.env.HOST ?? "127.0.0.1",
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/api/")) return app.handle(req);
    const path = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1));
    if (path.includes("..")) return secure(new Response("bad path", { status: 400 }));
    const f = Bun.file(DIST + path);
    if (await f.exists()) return secure(new Response(f));
    return secure(new Response(Bun.file(DIST + "index.html"))); // single page app routes
  },
});
console.log(`Bag Calls on http://127.0.0.1:${PORT}`);
if (process.env.PRICER !== "off") {
  app.tick();
  setInterval(() => app.tick(), Number(process.env.PRICER_MS ?? 60_000));
}
