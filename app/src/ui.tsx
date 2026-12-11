import { useEffect, useState } from "react";
import { dismiss, useToasts } from "./tx";

export function useAsync<T>(fn: () => Promise<T>, deps: unknown[], refreshMs?: number) {
  const [state, set] = useState<{ data?: T; error?: string; loading: boolean }>({ loading: true });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let live = true;
    set(s => ({ ...s, loading: true }));
    fn().then(d => live && set({ data: d, loading: false })).catch(e => live && set({ error: e?.message ?? String(e), loading: false }));
    return () => { live = false; };
  }, [...deps, tick]);
  useEffect(() => {
    if (!refreshMs) return;
    const t = setInterval(() => setTick(x => x + 1), refreshMs);
    return () => clearInterval(t);
  }, [refreshMs]);
  return { ...state, reload: () => setTick(x => x + 1) };
}

export function Toasts() {
  const list = useToasts();
  return (
    <div className="toasts">
      {list.map(t => (
        <div key={t.id} className={`toast ${t.tone}`} onClick={() => t.tone !== "busy" && dismiss(t.id)}>
          <span>{t.text}</span>
          {t.link && <a href={t.link} target="_blank" rel="noreferrer">view ↗</a>}
        </div>
      ))}
    </div>
  );
}

export function CoinMark({ image, symbol, size = 28 }: { image?: string | null; symbol: string; size?: number }) {
  return image
    ? <img className="coinmark" src={image} alt="" width={size} height={size} />
    : <span className="coinmark blank" style={{ width: size, height: size }}>{symbol.slice(0, 1)}</span>;
}

// Volatility as a thermometer: 100% a year is calm for crypto, 1000% is a pump.fun coin in week three.
export function VolBar({ vol }: { vol: number }) {
  const pct = Math.min(100, (Math.log10(Math.max(vol, 0.3)) - Math.log10(0.3)) / (Math.log10(12) - Math.log10(0.3)) * 100);
  return (
    <span className="volbar" title={`${(vol * 100).toFixed(0)}% a year`}>
      <span style={{ width: `${pct}%` }} />
      <em>{(vol * 100).toFixed(0)}%</em>
    </span>
  );
}

// Hourly closes as a line, with optional strike lines drawn across.
export function Chart({ closes, spot, strikes = [] }: { closes: { t: number; c: number }[]; spot: number; strikes?: { price: number; tone: "call" | "put"; label: string }[] }) {
  const W = 640, H = 220, P = 6;
  if (closes.length < 2) return <div className="chart empty">No chart data</div>;
  const ys = [...closes.map(c => c.c), ...strikes.map(s => s.price)];
  const lo = Math.min(...ys) * 0.96, hi = Math.max(...ys) * 1.04;
  const logY = (v: number) => H - P - (Math.log(v / lo) / Math.log(hi / lo)) * (H - 2 * P);
  const x = (i: number) => P + (i / (closes.length - 1)) * (W - 2 * P);
  const d = closes.map((c, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${logY(c.c).toFixed(1)}`).join("");
  return (
    <svg className="chart" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label="30 day price, log scale">
      <path d={`${d}L${W - P},${H}L${P},${H}Z`} className="area" />
      <path d={d} className="line" />
      {strikes.map(s => (
        <g key={s.label} className={`strike ${s.tone}`}>
          <line x1={0} x2={W} y1={logY(s.price)} y2={logY(s.price)} />
          <text x={10} y={logY(s.price) < 18 ? logY(s.price) + 16 : logY(s.price) - 6} textAnchor="start" paintOrder="stroke">{s.label}</text>
        </g>
      ))}
      <circle cx={x(closes.length - 1)} cy={logY(spot)} r={4} className="dot" />
    </svg>
  );
}

export function Warnings({ list }: { list?: string[] }) {
  if (!list?.length) return null;
  return <ul className="warnings">{list.map(w => <li key={w}>{w}</li>)}</ul>;
}
