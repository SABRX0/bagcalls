// Public devnet RPC answers 429 under the confirmation polling @solana/kit does. Retry those
// requests with backoff instead of failing the user's transaction. Only RPC hosts are retried.
export function installRpcRetry(rpcUrl: string, tries = 6) {
  const host = new URL(rpcUrl).host;
  const base = globalThis.fetch.bind(globalThis);
  const wrapped = async (input: any, init?: any) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.includes(host)) return base(input, init);
    for (let i = 0; ; i++) {
      const r = await base(input, init);
      if (r.status !== 429 || i >= tries) return r;
      await new Promise(res => setTimeout(res, 400 * 2 ** i + Math.random() * 300));
    }
  };
  globalThis.fetch = Object.assign(wrapped, base) as typeof fetch;
}
