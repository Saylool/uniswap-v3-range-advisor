/**
 * Deterministic Uniswap v3 price-range construction.
 *
 * This module deliberately stops at mechanically valid ranges. It does not
 * rank them, estimate fees or impermanent loss, backtest them, or talk to an
 * API. Those decisions belong to later stages; this one only turns a usable
 * realised-volatility estimate into nine auditable mint-ready tick intervals.
 */

import { priceFromTick, tickFromPrice, type Candle, type PoolSeries } from "./types";
import type { VolatilityResult } from "./volatility";

/** The only horizons used by the fixed Stage 2B range matrix. */
export const RANGE_HORIZON_DAYS = [30, 7, 1] as const;

/** The fixed in-range targets; these are labels, not statistical guarantees. */
export const RANGE_CONFIDENCE_TARGETS = [0.9, 0.7, 0.5] as const;

/**
 * Fixed half-width multipliers for the in-range target labels above.
 *
 * They deliberately form a documented product matrix rather than an implied
 * normal-distribution quantile calculation. Changing one is a product-policy
 * change and must be reviewed alongside all nine bands.
 */
export const CONFIDENCE_MULTIPLIER: Record<(typeof RANGE_CONFIDENCE_TARGETS)[number], number> = {
  0.9: 2.0,
  0.7: 1.44,
  0.5: 1.15,
};

/** Stable identities for the nine matrix cells, ordered by raw width. */
export interface RangeBandTemplate {
  rank: number;
  horizonDays: (typeof RANGE_HORIZON_DAYS)[number];
  confidence: (typeof RANGE_CONFIDENCE_TARGETS)[number];
  confidenceMultiplier: number;
}

/**
 * A positive sigma multiplies every width by the same value, so this ordering
 * is stable even before a particular estimate exists. Backtests consume these
 * identities to report skips for all nine bands without copying range math.
 */
export const RANGE_BAND_TEMPLATES: readonly RangeBandTemplate[] = [
  { rank: 1, horizonDays: 30, confidence: 0.9, confidenceMultiplier: 2.0 },
  { rank: 2, horizonDays: 30, confidence: 0.7, confidenceMultiplier: 1.44 },
  { rank: 3, horizonDays: 30, confidence: 0.5, confidenceMultiplier: 1.15 },
  { rank: 4, horizonDays: 7, confidence: 0.9, confidenceMultiplier: 2.0 },
  { rank: 5, horizonDays: 7, confidence: 0.7, confidenceMultiplier: 1.44 },
  { rank: 6, horizonDays: 7, confidence: 0.5, confidenceMultiplier: 1.15 },
  { rank: 7, horizonDays: 1, confidence: 0.9, confidenceMultiplier: 2.0 },
  { rank: 8, horizonDays: 1, confidence: 0.7, confidenceMultiplier: 1.44 },
  { rank: 9, horizonDays: 1, confidence: 0.5, confidenceMultiplier: 1.15 },
] as const;

/** Tick bounds enforced by the Uniswap v3 core protocol. */
export const MIN_UNISWAP_V3_TICK = -887272;
export const MAX_UNISWAP_V3_TICK = 887272;

export type RangeWarning = "MINIMUM_TICK_WIDTH_ENFORCED" | "DEGRADED_VOLATILITY_INPUT";

export type RangeUnavailableCode =
  | "VOLATILITY_UNAVAILABLE"
  | "CENTER_PRICE_UNAVAILABLE"
  | "INVALID_POOL_METADATA"
  | "NUMERIC_FAILURE"
  | "TICK_OUT_OF_BOUNDS"
  | "RANGE_ORDERING_FAILURE";

export interface PriceBounds {
  lower: number;
  upper: number;
}

export interface TickBounds {
  lower: number;
  upper: number;
}

/** One of the nine fixed matrix combinations, ordered wide to narrow. */
export interface RangeBand {
  /** 1 is the widest mechanically constructed band, 9 is the narrowest. */
  rank: number;
  horizonDays: (typeof RANGE_HORIZON_DAYS)[number];
  /** Target expressed as a fraction: 0.9 means 90%. */
  confidence: (typeof RANGE_CONFIDENCE_TARGETS)[number];
  confidenceMultiplier: number;
  centerPrice: number;
  /** `multiplier * annualizedSigma * sqrt(horizonDays / 365)`. */
  logHalfWidth: number;
  rawPrices: PriceBounds;
  snappedPrices: PriceBounds;
  rawTicks: TickBounds;
  snappedTicks: TickBounds;
  warnings: RangeWarning[];
}

export interface RangeQuality {
  /** Propagated from the volatility engine; fallback price data remains degraded. */
  degraded: boolean;
  warnings: RangeWarning[];
}

export interface RangeGenerationAvailable {
  status: "available";
  /** The newest real candle used as the centre; synthetic candles are never centres. */
  center: { price: number; timestamp: number };
  bands: RangeBand[];
  quality: RangeQuality;
}

export interface RangeGenerationUnavailable {
  status: "unavailable";
  code: RangeUnavailableCode;
  reason: string;
  quality: RangeQuality;
}

export type RangeGenerationResult = RangeGenerationAvailable | RangeGenerationUnavailable;

interface RangeSpec {
  rank: number;
  horizonDays: (typeof RANGE_HORIZON_DAYS)[number];
  confidence: (typeof RANGE_CONFIDENCE_TARGETS)[number];
  confidenceMultiplier: number;
  logHalfWidth: number;
}

function unavailable(
  code: RangeUnavailableCode,
  reason: string,
  quality: RangeQuality,
): RangeGenerationUnavailable {
  return { status: "unavailable", code, reason, quality };
}

function isFinitePositive(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

/**
 * Select the newest *real* source observation. We intentionally do not walk
 * further back after finding an invalid real close: that would silently centre
 * a recommendation on stale price discovery. Synthetic tails are different;
 * they are filler and must simply be skipped.
 */
function newestRealCenter(candles: Candle[]): { price: number; timestamp: number } | null {
  const sorted = [...candles].sort((a, b) => b.t - a.t);
  const newestReal = sorted.find((candle) => !candle.synthetic);
  if (newestReal === undefined || !isFinitePositive(newestReal.close) || !Number.isFinite(newestReal.t)) {
    return null;
  }
  return { price: newestReal.close, timestamp: newestReal.t };
}

function hasUsablePoolMetadata(series: PoolSeries): boolean {
  const { decimals: dec0 } = series.pool.token0;
  const { decimals: dec1 } = series.pool.token1;
  const { tickSpacing } = series.pool;
  return (
    Number.isInteger(dec0) &&
    Number.isInteger(dec1) &&
    dec0 >= 0 &&
    dec1 >= 0 &&
    Number.isInteger(tickSpacing) &&
    tickSpacing > 0
  );
}

function snappedTickIsUsable(tick: number, spacing: number): boolean {
  return (
    Number.isFinite(tick) &&
    Number.isInteger(tick) &&
    tick % spacing === 0 &&
    tick >= MIN_UNISWAP_V3_TICK &&
    tick <= MAX_UNISWAP_V3_TICK
  );
}

/**
 * Build all combinations, then sort by their actual raw width rather than by
 * display coordinates. For example, 1d/90% is slightly wider than 7d/50%; a
 * wide-to-narrow ladder must reflect that fact before snapping, not reverse it
 * merely because the matrix was written in horizon-major order.
 */
function rangeSpecs(annualizedSigma: number): RangeSpec[] {
  return RANGE_BAND_TEMPLATES.map((template) => ({
    ...template,
    logHalfWidth:
      template.confidenceMultiplier * annualizedSigma * Math.sqrt(template.horizonDays / 365),
  }));
}

/**
 * Construct nine snapped price/tick bands from a volatility result.
 *
 * The union input is deliberate: normal callers pass `VolatilityAvailable`,
 * but accepting the engine's complete result makes an accidental hand-off of
 * `VolatilityUnavailable` explicit and machine-readable rather than forcing a
 * caller to cast or fabricate ranges.
 */
export function generateVolatilityRanges(
  series: PoolSeries,
  volatility: VolatilityResult,
): RangeGenerationResult {
  const commonQuality: RangeQuality = {
    degraded: volatility.quality.degraded,
    warnings: volatility.quality.degraded ? ["DEGRADED_VOLATILITY_INPUT"] : [],
  };

  if (volatility.status !== "available") {
    return unavailable(
      "VOLATILITY_UNAVAILABLE",
      `Cannot generate ranges: volatility is unavailable (${volatility.code}). ${volatility.reason}`,
      commonQuality,
    );
  }
  if (!hasUsablePoolMetadata(series)) {
    return unavailable(
      "INVALID_POOL_METADATA",
      "Cannot generate ranges: token decimals and tickSpacing must be finite non-negative integers, with tickSpacing > 0.",
      commonQuality,
    );
  }
  if (!Number.isFinite(volatility.annualizedSigma) || volatility.annualizedSigma < 0) {
    return unavailable(
      "NUMERIC_FAILURE",
      "Cannot generate ranges: annualized volatility must be finite and non-negative.",
      commonQuality,
    );
  }

  const center = newestRealCenter(series.candles);
  if (center === null) {
    return unavailable(
      "CENTER_PRICE_UNAVAILABLE",
      "Cannot generate ranges: no newest real candle with a finite positive close exists.",
      commonQuality,
    );
  }

  const { decimals: dec0 } = series.pool.token0;
  const { decimals: dec1 } = series.pool.token1;
  const spacing = series.pool.tickSpacing;
  const centerTick = tickFromPrice(center.price, dec0, dec1);
  if (!Number.isFinite(centerTick)) {
    return unavailable("NUMERIC_FAILURE", "Cannot generate ranges: centre price could not be converted to a finite tick.", commonQuality);
  }

  const bands: RangeBand[] = [];
  for (const spec of rangeSpecs(volatility.annualizedSigma)) {
    if (!Number.isFinite(spec.logHalfWidth) || spec.logHalfWidth < 0) {
      return unavailable("NUMERIC_FAILURE", "Cannot generate ranges: log half-width was non-finite.", commonQuality);
    }
    const rawPrices: PriceBounds = {
      lower: center.price * Math.exp(-spec.logHalfWidth),
      upper: center.price * Math.exp(spec.logHalfWidth),
    };
    if (!isFinitePositive(rawPrices.lower) || !isFinitePositive(rawPrices.upper) || rawPrices.lower > rawPrices.upper) {
      return unavailable("NUMERIC_FAILURE", "Cannot generate ranges: price bounds overflowed, underflowed, or became invalid.", commonQuality);
    }

    const rawTicks: TickBounds = {
      lower: tickFromPrice(rawPrices.lower, dec0, dec1),
      upper: tickFromPrice(rawPrices.upper, dec0, dec1),
    };
    if (!Number.isFinite(rawTicks.lower) || !Number.isFinite(rawTicks.upper) || rawTicks.lower > rawTicks.upper) {
      return unavailable("NUMERIC_FAILURE", "Cannot generate ranges: raw price bounds could not be converted to finite ticks.", commonQuality);
    }

    let lowerTick = Math.floor(rawTicks.lower / spacing) * spacing;
    let upperTick = Math.ceil(rawTicks.upper / spacing) * spacing;
    const warnings = [...commonQuality.warnings];

    // A zero/tiny sigma can snap both sides to the same initialized tick. Mint
    // requires a strict interval, so widen around the centre by at least one
    // spacing on each side. This is expansion only: it never narrows raw risk.
    if (lowerTick >= upperTick || rawTicks.lower === rawTicks.upper) {
      lowerTick = Math.floor(centerTick / spacing) * spacing - spacing;
      upperTick = Math.ceil(centerTick / spacing) * spacing + spacing;
      warnings.push("MINIMUM_TICK_WIDTH_ENFORCED");
    }

    if (!snappedTickIsUsable(lowerTick, spacing) || !snappedTickIsUsable(upperTick, spacing)) {
      return unavailable(
        "TICK_OUT_OF_BOUNDS",
        `Cannot generate ranges: snapped ticks [${lowerTick}, ${upperTick}] fall outside valid Uniswap v3 tick bounds or spacing.`,
        commonQuality,
      );
    }
    if (lowerTick >= upperTick || lowerTick > rawTicks.lower || upperTick < rawTicks.upper) {
      return unavailable(
        "RANGE_ORDERING_FAILURE",
        "Cannot generate ranges: snapped ticks would narrow or invert the raw interval.",
        commonQuality,
      );
    }

    const snappedPrices: PriceBounds = {
      lower: priceFromTick(lowerTick, dec0, dec1),
      upper: priceFromTick(upperTick, dec0, dec1),
    };
    if (!isFinitePositive(snappedPrices.lower) || !isFinitePositive(snappedPrices.upper)) {
      return unavailable("NUMERIC_FAILURE", "Cannot generate ranges: snapped tick prices were non-finite or non-positive.", commonQuality);
    }

    bands.push({
      rank: spec.rank,
      horizonDays: spec.horizonDays,
      confidence: spec.confidence,
      confidenceMultiplier: spec.confidenceMultiplier,
      centerPrice: center.price,
      logHalfWidth: spec.logHalfWidth,
      rawPrices,
      snappedPrices,
      rawTicks,
      snappedTicks: { lower: lowerTick, upper: upperTick },
      warnings,
    });
  }

  // Flooring a lower tick and ceilinging an upper tick preserve nesting. Keep
  // this assertion at the source nevertheless: a future change must refuse
  // rather than emit a deceptively ordered-looking ladder with one reversal.
  const nested = bands.every((band, index) => {
    const wider = bands[index - 1];
    return (
      index === 0 ||
      (wider !== undefined &&
        wider.snappedTicks.lower <= band.snappedTicks.lower &&
        wider.snappedTicks.upper >= band.snappedTicks.upper)
    );
  });
  if (!nested) {
    return unavailable("RANGE_ORDERING_FAILURE", "Cannot generate ranges: snapped ladder is not nested wide to narrow.", commonQuality);
  }

  return { status: "available", center, bands, quality: commonQuality };
}
