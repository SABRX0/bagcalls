// The money maths the screens show. Every number here is in SOL unless the name says otherwise.

export const LAMPORTS = 1_000_000_000;
export const toLamports = (sol: number) => BigInt(Math.max(0, Math.round(sol * LAMPORTS)));
export const toSol = (l: bigint | number) => Number(l) / LAMPORTS;
export const toBase = (tokens: number, decimals: number) => BigInt(Math.round(tokens * 10 ** decimals));
export const fromBase = (base: bigint | number, decimals: number) => Number(base) / 10 ** decimals;

// Tokens on the token side of a constant product pool, from its USD liquidity.
export const tokenReserve = (liquidityUsd: number, spotUsd: number) => (liquidityUsd / 2) / spotUsd;

// What selling `q` tokens into the pool actually returns, in SOL, and what buying them costs.
export function sellProceedsSol(q: number, spotSol: number, reserve: number) {
  return reserve > 0 ? (q * spotSol * reserve) / (reserve + q) : 0;
}
export function buyCostSol(q: number, spotSol: number, reserve: number) {
  return q < reserve ? (q * spotSol * reserve) / (reserve - q) : Infinity;
}

export function terms(tokens: number, spotSol: number, strikeMult: number, premiumPct: number) {
  const notionalSol = tokens * spotSol;
  return {
    notionalSol,
    strikeSol: notionalSol * strikeMult,
    premiumSol: notionalSol * premiumPct / 100,
  };
}

// What exercising is worth right now, at the last price and after pool slippage.
export function exerciseValue(kind: "call" | "put", tokens: number, strikeSol: number, spotSol: number, reserve: number) {
  if (kind === "call") {
    const atLast = tokens * spotSol - strikeSol;
    const afterSlippage = sellProceedsSol(tokens, spotSol, reserve) - strikeSol;
    return { atLast, afterSlippage };
  }
  const atLast = strikeSol - tokens * spotSol;
  const afterSlippage = strikeSol - buyCostSol(tokens, spotSol, reserve);
  return { atLast, afterSlippage };
}

export const fmtSol = (s: number, dp = 3) =>
  !Number.isFinite(s) ? "n/a" : `${s < 0 ? "−" : ""}◎${Math.abs(s).toLocaleString(undefined, { minimumFractionDigits: Math.abs(s) < 1 ? dp : 2, maximumFractionDigits: Math.abs(s) < 1 ? dp : 2 })}`;
// Sizes, not prices: $1.2B, $45M, $820k
export const fmtBig = (u?: number | null) => {
  if (u == null || !Number.isFinite(u) || u <= 0) return "n/a";
  if (u >= 1e9) return `$${(u / 1e9).toFixed(u >= 1e10 ? 0 : 1)}B`;
  if (u >= 1e6) return `$${(u / 1e6).toFixed(u >= 1e8 ? 0 : 1)}M`;
  if (u >= 1e3) return `$${Math.round(u / 1e3)}k`;
  return `$${Math.round(u)}`;
};

export const fmtUsd = (u: number) => {
  if (!Number.isFinite(u)) return "n/a";
  if (u >= 1000) return `$${Math.round(u).toLocaleString()}`;
  if (u >= 1) return `$${u.toLocaleString(undefined, { maximumFractionDigits: 2 })}`;
  const digits = Math.max(2, -Math.floor(Math.log10(u)) + 2);
  return `$${u.toFixed(Math.min(digits, 10))}`;
};
export const fmtPct = (p: number, dp = 1) => `${p.toFixed(dp)}%`;
export const fmtChange = (f: number) => `${f >= 0 ? "+" : "−"}${Math.abs(f * 100).toFixed(0)}%`;
export const fmtTokens = (n: number) =>
  n >= 1e9 ? `${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : n.toLocaleString(undefined, { maximumFractionDigits: 2 });
export const odds = (p: number) => (p <= 0 ? "never" : p >= 0.5 ? `${Math.round(p * 100)}%` : `1 in ${Math.round(1 / p)}`);

export function timeLeft(unix: bigint | number) {
  const s = Number(unix) - Date.now() / 1000;
  if (s <= 0) return "expired";
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m}m` : `${m}m`;
}
