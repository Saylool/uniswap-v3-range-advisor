// Canonical internal convention — DO NOT deviate anywhere outside the UI layer.
//
//   price  ==  amount of token1 per 1 token0, in HUMAN units (decimals applied)
//
// Derived from tick as:  P = 1.0001^tick * 10^(dec0 - dec1)
//
// Every producer of price data must return this orientation. Orientation
// detection happens once, in orientation.ts, against tick-derived truth.
// The UI layer flips to "USD per ETH" style at render time only.

export interface TokenMeta {
  address: string;   // lowercase
  symbol: string;
  decimals: number;
}

export interface PoolMeta {
  address: string;
  token0: TokenMeta;
  token1: TokenMeta;
  feeTier: number;      // 100 | 500 | 3000 | 10000
  tickSpacing: number;  // 1 | 10 | 60 | 200
  createdAtTimestamp: number;
}

/**
 * GRID CONVENTION — every hourly range in this layer is HALF-OPEN: [start, end).
 *
 * A series covers [candles[0].t, candles[n-1].t + 3600), so its length is
 * ALWAYS exactly:
 *
 *     candles.length === (candles[n-1].t + 3600 - candles[0].t) / 3600
 *
 * with no endpoint-inclusion term anywhere. The same rule applies to the
 * requested window (`days` * 24 hours exactly, ending at the end of the current
 * hour) and to the fetch windows in subgraph.ts.
 *
 * This exists because stage 2 indexes into `candles` for rolling volatility
 * windows and backtest slices. A one-hour drift between two ranges that each
 * look correct in isolation would land in tick alignment, where it is very hard
 * to see. One convention, stated once, obeyed everywhere.
 */

/** One hourly observation, already normalised to canonical orientation. */
export interface Candle {
  t: number;         // unix seconds, start of hour
  open: number;
  high: number;
  low: number;
  close: number;
  tick: number | null;
  volumeUSD: number;
  tvlUSD: number;
  liquidity: bigint; // active in-range liquidity at end of hour
  synthetic: boolean; // true => gap-filled, no real activity this hour
}

export interface PoolSeries {
  pool: PoolMeta;
  candles: Candle[];
  meta: {
    source: "subgraph" | "fallback";
    orientation: Orientation;
    requestedDays: number;
    realHours: number;
    syntheticHours: number;
    /** longest consecutive run of synthetic candles, in hours */
    longestSyntheticRun: number;
    /**
     * Window ranges that failed all retries including the cursor fallback.
     * `code` is a DataErrorCode value (kept as string here to avoid a circular
     * import), so callers never have to parse prose to classify a failure.
     */
    failedWindows: Array<{ start: number; end: number; code: string }>;
    /**
     * Raw rows whose own OHLC was internally inconsistent and was WIDENED to fit.
     * Repair only ever widens high-low, so these rows bias any range-based
     * volatility estimator (Parkinson: sigma^2 ∝ ln(H/L)^2) UPWARD. Gate on this.
     */
    repairedRows: number;
    /** raw rows discarded as unusable (non-positive or non-finite price) */
    droppedRows: number;
    /**
     * Hours between the newest indexed hour and wall-clock at fetch time.
     * -1 when the subgraph could not be reached to measure it (fallback path).
     */
    subgraphLagHours: number;
    fetchedAt: number;
  };
}

export interface Orientation {
  /** true => subgraph price fields were 1/canonical and have been inverted */
  inverted: boolean;
  /** median |log(candidate/tickPrice)| — level-based secondary check */
  residual: number;
  /** Pearson corr of Δln(close) vs Δtick. null if too few movement samples. */
  correlation: number | null;
  /** consecutive real candle pairs with |Δtick| >= 1 */
  movementSamples: number;
  /** how many candles had a tick to check against */
  samples: number;
  confident: boolean;
  method: "correlation" | "residual";
}

export const TICK_SPACING: Record<number, number> = {
  100: 1,
  500: 10,
  3000: 60,
  10000: 200,
};

/** Price implied by a tick, in canonical orientation (token1 per token0, human). */
export function priceFromTick(tick: number, dec0: number, dec1: number): number {
  return Math.pow(1.0001, tick) * Math.pow(10, dec0 - dec1);
}

/** Inverse of priceFromTick. Not snapped to tickSpacing. */
export function tickFromPrice(price: number, dec0: number, dec1: number): number {
  return Math.log(price / Math.pow(10, dec0 - dec1)) / Math.log(1.0001);
}

/** Snap a raw tick to the pool's spacing. dir: -1 widens down, +1 widens up. */
export function snapTick(tick: number, spacing: number, dir: -1 | 1): number {
  const f = dir === -1 ? Math.floor : Math.ceil;
  return f(tick / spacing) * spacing;
}
