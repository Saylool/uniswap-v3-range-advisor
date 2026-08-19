/**
 * Candle assembly: raw subgraph rows -> canonical, gap-free hourly series.
 *
 * Two distinct jobs live here:
 *   1. Apply the orientation decision made in orientation.ts (including the
 *      high/low swap that inversion forces).
 *   2. Fill the hours the subgraph never created, because `PoolHourData`
 *      entities only exist for hours in which the pool saw activity.
 */

import { DataLayerError, HOUR, type RawHourData } from "./subgraph";
import type { Candle } from "./types";

/** What the grid pass alone can know. */
export interface GridStats {
  realHours: number;
  syntheticHours: number;
  /** Longest run of consecutive synthetic (gap-filled) hours. */
  longestSyntheticRun: number;
}

export interface AssemblyStats extends GridStats {
  /** Raw rows whose own OHLC was internally inconsistent and was repaired. */
  repairedRows: number;
  /** Raw rows discarded as unusable (non-positive or non-finite price). */
  droppedRows: number;
}

export interface GridResult {
  candles: Candle[];
  stats: GridStats;
}

export interface AssemblyResult {
  candles: Candle[];
  stats: AssemblyStats;
}

/** Parse a subgraph BigInt field. Non-numeric or fractional input degrades to 0n. */
export function parseLiquidity(raw: string | null | undefined): bigint {
  if (raw === null || raw === undefined) return 0n;
  const trimmed = raw.trim();
  const intPart = trimmed.includes(".") ? trimmed.slice(0, trimmed.indexOf(".")) : trimmed;
  if (!/^-?\d+$/.test(intPart)) return 0n;
  try {
    const value = BigInt(intPart);
    return value < 0n ? 0n : value;
  } catch {
    return 0n;
  }
}

function num(raw: string | null | undefined): number {
  if (raw === null || raw === undefined) return Number.NaN;
  return Number(raw);
}

/**
 * Convert one raw row to canonical orientation.
 *
 * THE HIGH/LOW SWAP — the part that is easy to get wrong:
 * x -> 1/x is monotonically *decreasing* on x > 0, so it reverses order. The
 * hour's maximum price in one direction is its minimum in the other. Inverting
 * `high` in place would produce high < low, poisoning every range/volatility
 * computation downstream. So on inversion: newHigh = 1/low, newLow = 1/high.
 */
export function toCanonicalOHLC(
  ohlc: { open: number; high: number; low: number; close: number },
  inverted: boolean,
): { open: number; high: number; low: number; close: number } {
  if (!inverted) {
    return { open: ohlc.open, high: ohlc.high, low: ohlc.low, close: ohlc.close };
  }
  return {
    open: 1 / ohlc.open,
    high: 1 / ohlc.low, // <- swapped on purpose
    low: 1 / ohlc.high, // <- swapped on purpose
    close: 1 / ohlc.close,
  };
}

/** Hard invariant check. A failure here means a bug in this file, not bad data. */
export function assertCandleInvariants(c: Candle, where: string): void {
  const values = [c.open, c.high, c.low, c.close];
  if (values.some((v) => !Number.isFinite(v) || v <= 0)) {
    throw new DataLayerError(
      "INTERNAL",
      `${where}: candle at t=${c.t} has a non-positive or non-finite price (o=${c.open}, h=${c.high}, l=${c.low}, c=${c.close}).`,
      500,
    );
  }
  // Tolerance absorbs float noise from the reciprocal, nothing more. A real
  // forgotten high/low swap misses by orders of magnitude, not by 1e-12.
  const eps = 1e-9;
  const hi = Math.max(c.open, c.close);
  const lo = Math.min(c.open, c.close);
  if (c.high < c.low - eps * c.high) {
    throw new DataLayerError(
      "INTERNAL",
      `${where}: candle at t=${c.t} has high < low (${c.high} < ${c.low}). This is the classic symptom of inverting prices without swapping high and low.`,
      500,
    );
  }
  if (c.high < hi - eps * Math.abs(hi) || c.low > lo + eps * Math.abs(lo)) {
    throw new DataLayerError(
      "INTERNAL",
      `${where}: candle at t=${c.t} violates high >= max(open, close) >= min(open, close) >= low (o=${c.open}, h=${c.high}, l=${c.low}, c=${c.close}).`,
      500,
    );
  }
}

/**
 * Map raw rows to real (non-synthetic) canonical candles.
 *
 * Rows are sorted and de-duplicated, dirty rows are repaired, and unusable
 * rows are dropped. Repair happens *before* inversion and only fixes rows that
 * are internally inconsistent at the source (occasionally the subgraph reports
 * a `high` below its own `close`). We repair rather than throw so one bad hour
 * in a year cannot take down the endpoint — but we never repair after
 * inversion, so a genuine swap bug still trips the assertion above.
 */
export function candlesFromSubgraphRows(
  rows: RawHourData[],
  inverted: boolean,
): { candles: Candle[]; repairedRows: number; droppedRows: number } {
  const byHour = new Map<number, RawHourData>();
  for (const row of rows) {
    const t = Math.floor(Number(row.periodStartUnix) / HOUR) * HOUR;
    if (!Number.isFinite(t)) continue;
    byHour.set(t, row); // later row for the same hour wins
  }

  const hours = [...byHour.keys()].sort((a, b) => a - b);
  const candles: Candle[] = [];
  let repairedRows = 0;
  let droppedRows = 0;

  for (const t of hours) {
    const row = byHour.get(t);
    if (row === undefined) continue;

    let open = num(row.open);
    let high = num(row.high);
    let low = num(row.low);
    let close = num(row.close);

    if (![open, high, low, close].every((v) => Number.isFinite(v) && v > 0)) {
      droppedRows++;
      continue;
    }

    if (high < Math.max(open, close) || low > Math.min(open, close) || high < low) {
      // NOTE FOR STAGE 2: this repair can only ever WIDEN the high-low range,
      // never narrow it. A range-based volatility estimator — Parkinson,
      // sigma^2 ∝ ln(H/L)^2 — is therefore biased UPWARD by every repaired
      // row, which produces systematically over-wide range recommendations
      // with nothing throwing. The count is surfaced as meta.repairedRows so
      // the advisor can gate on it.
      const all = [open, high, low, close];
      high = Math.max(...all);
      low = Math.min(...all);
      repairedRows++;
    }

    const canonical = toCanonicalOHLC({ open, high, low, close }, inverted);
    const tickRaw = row.tick === null ? Number.NaN : Number(row.tick);
    const volumeUSD = num(row.volumeUSD);
    const tvlUSD = num(row.tvlUSD);

    const candle: Candle = {
      t,
      open: canonical.open,
      high: canonical.high,
      low: canonical.low,
      close: canonical.close,
      tick: Number.isFinite(tickRaw) ? tickRaw : null,
      volumeUSD: Number.isFinite(volumeUSD) && volumeUSD > 0 ? volumeUSD : 0,
      tvlUSD: Number.isFinite(tvlUSD) && tvlUSD > 0 ? tvlUSD : 0,
      // Active in-range liquidity at the END of the hour — a point sample used
      // as an approximation of the hour's average. TODO(step-2): surface this
      // as a methodology caveat wherever fee share is estimated.
      liquidity: parseLiquidity(row.liquidity),
      synthetic: false,
    };

    assertCandleInvariants(candle, "candlesFromSubgraphRows");
    candles.push(candle);
  }

  return { candles, repairedRows, droppedRows };
}

/**
 * Expand real candles onto a strict hourly grid.
 *
 * A missing hour means "no swaps happened", so price did not move: the whole
 * OHLC collapses to the previous close, volume is zero, and TVL/liquidity/tick
 * carry forward. Downstream volatility math needs the regular grid; the
 * `synthetic` flag lets it discount pools that are mostly filler.
 *
 * The grid starts at the FIRST real candle — we never invent history before
 * the pool's first observation — and ends at the last real candle, so the
 * series never fabricates a present the pool has not reached.
 *
 * Per the GRID CONVENTION in types.ts the result covers the half-open range
 * [first.t, last.t + 3600), i.e. `candles.length === (last.t + 3600 - first.t) / 3600`.
 */
export function fillHourlyGaps(real: Candle[]): GridResult {
  if (real.length === 0) {
    return {
      candles: [],
      stats: { realHours: 0, syntheticHours: 0, longestSyntheticRun: 0 },
    };
  }

  const first = real[0] as Candle;
  const last = real[real.length - 1] as Candle;
  const byHour = new Map<number, Candle>(real.map((c) => [c.t, c]));

  const out: Candle[] = [];
  let syntheticHours = 0;
  let longestSyntheticRun = 0;
  let currentGap = 0;
  let prev: Candle | null = null;

  for (let t = first.t; t <= last.t; t += HOUR) {
    const hit = byHour.get(t);
    if (hit !== undefined) {
      out.push(hit);
      prev = hit;
      currentGap = 0;
      continue;
    }
    if (prev === null) continue; // unreachable: the loop starts on a real candle

    const filled: Candle = {
      t,
      open: prev.close,
      high: prev.close,
      low: prev.close,
      close: prev.close,
      tick: prev.tick,
      volumeUSD: 0,
      tvlUSD: prev.tvlUSD,
      liquidity: prev.liquidity,
      synthetic: true,
    };
    assertCandleInvariants(filled, "fillHourlyGaps");
    out.push(filled);
    prev = filled;
    syntheticHours++;
    currentGap++;
    if (currentGap > longestSyntheticRun) longestSyntheticRun = currentGap;
  }

  return {
    candles: out,
    stats: { realHours: out.length - syntheticHours, syntheticHours, longestSyntheticRun },
  };
}

/**
 * Full subgraph-row -> canonical gap-free series pipeline.
 *
 * Fields are copied out explicitly rather than spread: `fillHourlyGaps` cannot
 * know the row-level repair counts, so a spread would let a future reordering
 * silently zero them.
 */
export function assembleSeries(rows: RawHourData[], inverted: boolean): AssemblyResult {
  const { candles, repairedRows, droppedRows } = candlesFromSubgraphRows(rows, inverted);
  const filled = fillHourlyGaps(candles);
  return {
    candles: filled.candles,
    stats: {
      realHours: filled.stats.realHours,
      syntheticHours: filled.stats.syntheticHours,
      longestSyntheticRun: filled.stats.longestSyntheticRun,
      repairedRows,
      droppedRows,
    },
  };
}
