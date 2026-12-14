// Records the demo video: a real devnet session in a headless browser, start to finish.
// Two throwaway devnet wallets (holder and buyer) are generated in memory for this run only and
// plugged into the page as Wallet Standard wallets. Their keys never reach the page or the disk:
// the page hands each transaction to this script, which signs it.
//   bun run scripts/record-demo.ts   (server running on :8787)
import { chromium } from "/Users/s/.claude/skills/gstack/node_modules/playwright";
import {
  createClient, generateKeyPairSigner, getAddressEncoder, getTransactionDecoder, getTransactionEncoder, lamports, type KeyPairSigner,
} from "@solana/kit";
import { signer } from "@solana/kit-plugin-signer";
import { getTransferSolInstruction } from "@solana-program/system";
import { pollingRpc as solanaRpc } from "../shared/pollingRpc";
import { RPC_URL } from "../server/devnet";
import { loadSigner } from "../shared/keyfile";

const APP = process.env.APP ?? "http://127.0.0.1:8787";
const OUT = process.env.OUT ?? new URL("../demo/", import.meta.url).pathname;
const COIN = process.env.COIN ?? "JOB";
const LOCK = process.env.LOCK ?? "5000";

// ---- wallets ----
const holder = await generateKeyPairSigner();
const buyer = await generateKeyPairSigner();
const who: Record<string, KeyPairSigner> = { "Test wallet, holder": holder, "Test wallet, buyer": buyer };

// The buyer pays the premium in SOL, so it starts with a little from the demo wallet.
const ops = await loadSigner(new URL("../keys/ops.json", import.meta.url).pathname);
const c = await createClient().use(signer(ops)).use(solanaRpc({ rpcUrl: RPC_URL, transactionConfig: { version: 0 } }));
// Both test wallets get fee money (and the buyer its premium) from the demo wallet.
await c.sendTransaction([
  getTransferSolInstruction({ source: ops, destination: holder.address, amount: lamports(30_000_000n) }),
  getTransferSolInstruction({ source: ops, destination: buyer.address, amount: lamports(200_000_000n) }),
]);
console.log("holder", holder.address, "buyer", buyer.address);

const icon = (fill: string) => "data:image/svg+xml;base64," + btoa(`<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="${fill}"/></svg>`);
const WALLETS = Object.entries(who).map(([name, s], i) => ({
  name, address: s.address, pubkey: [...getAddressEncoder().encode(s.address)], icon: icon(i ? "#c4211a" : "#0a7a36"),
}));

const INIT = `(() => {
  const WALLETS = ${JSON.stringify(WALLETS)};
  const make = w => {
    const account = { address: w.address, publicKey: new Uint8Array(w.pubkey), chains: ["solana:devnet"], features: ["solana:signTransaction"], label: w.name };
    let on = false; const evs = { change: [] };
    const wallet = {
      version: "1.0.0", name: w.name, icon: w.icon, chains: ["solana:devnet"],
      get accounts() { return on ? [account] : []; },
      features: {
        "standard:connect": { version: "1.0.0", connect: async () => { on = true; evs.change.forEach(f => f({ accounts: wallet.accounts })); return { accounts: wallet.accounts }; } },
        "standard:disconnect": { version: "1.0.0", disconnect: async () => { on = false; evs.change.forEach(f => f({ accounts: [] })); } },
        "standard:events": { version: "1.0.0", on: (e, f) => { (evs[e] = evs[e] || []).push(f); return () => { evs[e] = evs[e].filter(x => x !== f); }; } },
        "solana:signTransaction": { version: "1.0.0", supportedTransactionVersions: ["legacy", 0],
          signTransaction: async (...inputs) => {
            window.__approve && await window.__approve(w.name);
            return Promise.all(inputs.map(async i => {
              let s = ""; for (const b of i.transaction) s += String.fromCharCode(b);
              const out = await window.__bcSign(w.name, btoa(s));
              return { signedTransaction: Uint8Array.from(atob(out), ch => ch.charCodeAt(0)) };
            }));
          } },
      },
    };
    return wallet;
  };
  const ws = WALLETS.map(make);
  const reg = api => ws.forEach(w => api.register(w));
  window.addEventListener("wallet-standard:app-ready", e => reg(e.detail));
  try { window.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: reg })); } catch {}

  // stage furniture: a caption bar, a cursor, a wallet approval sheet, title cards
  addEventListener("DOMContentLoaded", () => {
    const st = document.createElement("style");
    st.textContent = \`
      #cap { position: fixed; left: 50%; bottom: 28px; transform: translateX(-50%); background: #111; color: #fff; font: 600 21px/1.35 "Helvetica Neue", Arial, sans-serif;
             padding: 12px 20px; max-width: 980px; z-index: 9999; opacity: 0; transition: opacity .25s; text-align: center; }
      #cap.on { opacity: 1; }
      #cur { position: fixed; left: 720px; top: 450px; width: 18px; height: 18px; border-radius: 50%; background: rgba(255, 196, 0, .9); border: 2px solid #111;
             z-index: 10000; pointer-events: none; transform: translate(-50%, -50%); transition: left .6s ease, top .6s ease, width .15s, height .15s; }
      #cur.down { width: 12px; height: 12px; }
      #sheet { position: fixed; right: 24px; top: 60px; width: 320px; background: #fff; border: 2px solid #111; z-index: 9998; font: 14px "Helvetica Neue", Arial;
               padding: 14px; display: none; }
      #sheet b { display: block; font-size: 15px; margin-bottom: 6px; } #sheet .ok { margin-top: 10px; background: #111; color: #fff; padding: 8px; text-align: center; font-weight: 700; }
      #card { position: fixed; inset: 0; background: #111; color: #fff; z-index: 10001; display: none; flex-direction: column; justify-content: center; padding: 0 140px;
              font-family: "Helvetica Neue", Arial, sans-serif; }
      #card h1 { font-size: 64px; margin: 0 0 16px; letter-spacing: -.02em; } #card p { font-size: 26px; margin: 0 0 10px; color: #ccc; max-width: 900px; }\`;
    document.head.appendChild(st);
    for (const id of ["cap", "cur", "sheet", "card"]) { const d = document.createElement("div"); d.id = id; document.body.appendChild(d); }
  });
})();`;

// ---- browser ----
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, recordVideo: { dir: OUT, size: { width: 1440, height: 900 } } });
await ctx.exposeFunction("__bcSign", async (name: string, b64: string) => {
  const s = who[name];
  const tx = getTransactionDecoder().decode(Uint8Array.from(Buffer.from(b64, "base64")));
  const [sigs] = await s.signTransactions([tx]);
  return Buffer.from(getTransactionEncoder().encode({ ...tx, signatures: { ...tx.signatures, ...sigs } })).toString("base64");
});
// show a wallet approval sheet for a beat before signing, the way a real wallet would
await ctx.exposeFunction("__approveDelay", async () => { await Bun.sleep(1600); });
await ctx.addInitScript(INIT + `
  window.__approve = async (name) => {
    const s = document.getElementById("sheet"); if (!s) return;
    s.innerHTML = "<b>" + name + "</b>Approve transaction on Solana devnet<div class=ok>Approve</div>"; s.style.display = "block";
    await window.__approveDelay(); s.style.display = "none";
  };`);
const page = await ctx.newPage();
page.setDefaultTimeout(90_000);

const sleep = (ms: number) => page.waitForTimeout(ms);
async function cap(text: string, hold = 0) {
  await page.evaluate(t => { const c = document.getElementById("cap")!; c.textContent = t; c.className = t ? "on" : ""; }, text);
  if (hold) await sleep(hold);
}
async function card(lines: string[] | null, hold = 0) {
  await page.evaluate(l => {
    const c = document.getElementById("card")!;
    if (!l) { c.style.display = "none"; return; }
    c.innerHTML = "<h1>" + l[0] + "</h1>" + l.slice(1).map(x => "<p>" + x + "</p>").join("");
    c.style.display = "flex";
  }, lines);
  if (hold) await sleep(hold);
}
async function point(loc: any) {
  await loc.scrollIntoViewIfNeeded();
  const b = await loc.boundingBox();
  if (!b) return;
  await page.evaluate(([x, y]) => { const c = document.getElementById("cur")!; c.style.left = x + "px"; c.style.top = y + "px"; }, [b.x + b.width / 2, b.y + b.height / 2]);
  await sleep(700);
}
async function click(loc: any) {
  await point(loc);
  await page.evaluate(() => document.getElementById("cur")!.classList.add("down"));
  await loc.click();
  await sleep(150);
  await page.evaluate(() => document.getElementById("cur")!.classList.remove("down"));
}
async function scrollTo(y: number) {
  await page.evaluate(y => scrollTo({ top: y, behavior: "smooth" }), y);
  await sleep(900);
}
async function connect(name: string) {
  await click(page.getByRole("button", { name: "Connect wallet" }));
  await sleep(500);
  await click(page.locator(".wallet-menu button", { hasText: name }));
  await page.locator(".wallet.on").waitFor();
  await sleep(600);
}
async function toastDone(label: string) {
  const ok = page.locator(".toast.ok", { hasText: label }), bad = page.locator(".toast.bad", { hasText: label });
  await Promise.race([ok.waitFor({ timeout: 120_000 }), bad.waitFor({ timeout: 120_000 })]);
  if (await bad.count()) {
    await page.screenshot({ path: OUT + "fail.png" });
    throw new Error("toast: " + (await bad.first().innerText()));
  }
}

// ---- the story ----
await page.goto(APP);
await card(["Bag Calls", "Options on any Solana coin, priced from its own CoinGecko history.", "Holders sell a week of upside for SOL. Buyers get the upside, or a floor, for a fixed premium."], 5500);
await card(null);
await page.locator(".board-row:not(.ghost)").first().waitFor();

await cap("Every coin is priced live from CoinGecko. Here are the large caps: a week of upside sells for 1 to 2%.");
await click(page.getByRole("button", { name: "Large caps" }));
await page.locator(".board-row:not(.ghost)").first().waitFor();
await sleep(3200);
await cap("Mid caps pay a little more.");
await click(page.getByRole("button", { name: "Mid caps" }));
await page.locator(".board-row:not(.ghost)").first().waitFor();
await sleep(2600);
await cap("The long tail pays 5 to 30% a week, because these coins really move. That's the market nobody offers options on.");
await click(page.getByRole("button", { name: "Long tail" }));
await page.locator(".board-row:not(.ghost)").first().waitFor();
await sleep(3500);
await cap("Market cap, volume and buyers versus sellers all come from CoinGecko's onchain pool data.");
await point(page.locator(".board-head span", { hasText: "Buyers / sellers" }));
await sleep(3200);

const row = page.locator("a.board-row", { hasText: COIN }).first();
await cap(`Let's open ${COIN}.`);
await click(row);
await page.locator(".facts").waitFor();
await cap(`The price model reads ${COIN}'s own 30 days of hourly candles, and holder data flags any wallet big enough to gap a strike.`, 4500);
await scrollTo(420);
await cap("Every strike shows its premium and the odds it pays out. The suggested strike pays about one week in six.", 4200);
await scrollTo(1150);
await cap("And every number on the page links back to the CoinGecko endpoint behind it.", 3800);
await scrollTo(0);

await cap("A holder connects a devnet wallet.");
await connect("Test wallet, holder");
// a coin already on devnet shows "Get $500 of X"; a new one shows "Add X and send me some"
const get = page.getByRole("button", { name: /Get \$500 of|and send me some/ });
await cap(`No ${COIN} on devnet yet? One tap mints a devnet twin at the real price.`);
await click(get);
await Promise.race([
  page.locator(".drip em").waitFor({ timeout: 120_000 }),
  page.locator(".ticket input[inputmode=decimal]").first().waitFor({ timeout: 120_000 }),
]);
await sleep(1800);

await cap(`Lock ${Number(LOCK).toLocaleString()} ${COIN} and sell a call on them.`);
const qty = page.locator(".ticket input[inputmode=decimal]").first();
await click(qty);
await qty.pressSequentially(LOCK, { delay: 90 });
await sleep(1500);
await point(page.locator(".plain"));
await cap("Plain English terms: the SOL you get now, and exactly when the buyer can take your coins.", 3800);
await cap("Write it. The coins go into the program's vault, so the option is fully backed.");
await click(page.getByRole("button", { name: /Write and list for/ }));
await toastDone("Write");
await sleep(1200);
await cap("Listed. The pricer reprices it every minute from live CoinGecko data, never below the holder's floor.");
await page.locator(".book .slip").first().waitFor({ timeout: 60_000 });
await point(page.locator(".book .slip").first());
await sleep(3000);

await cap("Now a buyer, on a second wallet.");
await click(page.locator(".wallet.on"));
await sleep(600);
await connect("Test wallet, buyer");
await cap("The buyer pays the premium in SOL, and it goes straight to the holder.");
const buy = page.locator(".book button.go", { hasText: "buy" }).first();
await buy.waitFor();
await click(buy);
await toastDone("Buy");
await sleep(1200);

await cap("The buyer now holds the call. If the coin ends above the strike, they pay the strike in SOL and take the coins.");
await click(page.getByRole("link", { name: "My options" }));
await page.locator(".portfolio").waitFor();
await sleep(4500);
await cap("Settled by delivery: no oracle, and nobody gets liquidated.", 3200);
await cap("");

await card(["Bag Calls", "Options on the long tail of Solana.", "Priced from CoinGecko onchain data: pools, hourly candles, holders, security checks.", "Live on Solana devnet."], 5000);

const video = page.video();
await ctx.close();
await browser.close();
console.log("video", await video?.path());
