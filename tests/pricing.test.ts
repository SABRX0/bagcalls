// Pricing maths, checked against known values and identities.
import { describe, expect, test } from "bun:test";
process.env.CG_KEY ??= "unused";
const { bsCall, bsPut, bootstrapEnds, payoffFromEnds, ewmaVol, dailyVol } = await import("../pricing/engine");

describe("Black-Scholes", () => {
  test("at the money call is about 0.4 x vol x sqrt(t)", () => {
    expect(bsCall(1, 0.8, 0.25)).toBeCloseTo(0.4 * 0.8 * 0.5, 2);
  });
  test("put-call parity holds", () => {
    for (const k of [0.5, 0.8, 1, 1.5, 3]) expect(bsCall(k, 2, 7 / 365) - bsPut(k, 2, 7 / 365)).toBeCloseTo(1 - k, 6);
  });
  test("far out of the money options on calm coins are worth nothing", () => {
    expect(bsCall(2, 1, 7 / 365)).toBeLessThan(1e-6);
    expect(bsPut(0.5, 1, 7 / 365)).toBeLessThan(1e-6);
  });
  test("value rises with volatility and time", () => {
    expect(bsCall(2, 5, 7 / 365)).toBeGreaterThan(bsCall(2, 3, 7 / 365));
    expect(bsCall(2, 3, 30 / 365)).toBeGreaterThan(bsCall(2, 3, 7 / 365));
  });
});

describe("bootstrap", () => {
  // synthetic coin: mostly quiet, occasional +80% and -50% hours
  const rets: number[] = [];
  for (let i = 0; i < 720; i++) rets.push(i % 97 === 0 ? Math.log(1.8) : i % 89 === 0 ? Math.log(0.5) : (Math.sin(i) * 0.02));
  const ends = bootstrapEnds(rets, 7 * 24, 20000)!;
  test("simulated end prices average to spot", () => {
    expect(ends.reduce((a, b) => a + b, 0) / ends.length).toBeCloseTo(1, 6);
  });
  test("call minus put equals 1 - k on the same paths", () => {
    for (const k of [0.5, 1, 2]) expect(payoffFromEnds(ends, k, "call").price - payoffFromEnds(ends, k, "put").price).toBeCloseTo(1 - k, 6);
  });
  test("refuses to price with under three days of data", () => {
    expect(bootstrapEnds(rets.slice(0, 50), 168)).toBeNull();
  });
  test("EWMA vol of a constant series is zero, and grows with bigger moves", () => {
    expect(ewmaVol(new Array(200).fill(0))).toBe(0);
    expect(ewmaVol(rets.map(x => x * 2))).toBeCloseTo(ewmaVol(rets) * 2, 6);
  });
});

test("24 hour vol ignores moves that reverse inside the day", () => {
  // +20% then back, every hour: wild hourly vol, but the coin goes nowhere over a day
  const chop = Array.from({ length: 480 }, (_, i) => (i % 2 ? -1 : 1) * Math.log(1.2));
  expect(ewmaVol(chop)).toBeGreaterThan(10);
  expect(dailyVol(chop)).toBeLessThan(0.5);
  // a steady random walk measures about the same either way
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) - 0.5;
  const walk = Array.from({ length: 720 }, () => rnd() * 0.05);
  expect(dailyVol(walk) / ewmaVol(walk)).toBeGreaterThan(0.6);
  expect(dailyVol(walk) / ewmaVol(walk)).toBeLessThan(1.6);
});
