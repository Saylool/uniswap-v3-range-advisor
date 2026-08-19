/**
 * Read-only composition layer for the demo advisor.
 *
 * It intentionally exposes the evidence needed by the UI, not raw candles or
 * backtest observations. Range choice, fee estimates and IL remain later
 * product decisions; this module only joins the existing Stage 1–3A results.
 */

import { backtestVolatilityRanges, type BandBacktestAggregate } from "./backtest";
import { loadPoolSeries, type LoadOptions } from "./pipeline";
import { generateVolatilityRanges, type RangeBand } from "./ranges";
import { calculateRealizedVolatility, type VolatilityAvailable } from "./volatility";
import type { Candle, PoolMeta, PoolSeries } from "./types";

export type AdvisorUnavailableStage = "volatility" | "ranges" | "backtest" | "latest-price";

export interface AdvisorDataQuality {
  source: PoolSeries["meta"]["source"];
  realHours: number;
  syntheticHours: number;
  longestSyntheticRun: number;
  repairedRows: number;
  droppedRows: number;
  subgraphLagHours: number;
  orientation: PoolSeries["meta"]["orientation"];
}

export interface AdvisorLatestPrice {
  price: number;
  timestamp: number;
}

export interface AdvisorBand {
  range: RangeBand;
  backtest: BandBacktestAggregate;
}

interface AdvisorBase {
  pool: PoolMeta;
  dataQuality: AdvisorDataQuality;
  latestPrice: AdvisorLatestPrice | null;
}

export interface AdvisorAvailable extends AdvisorBase {
  status: "available";
  volatility: VolatilityAvailable;
  bands: AdvisorBand[];
}

export interface AdvisorUnavailable extends AdvisorBase {
  status: "unavailable";
  stage: AdvisorUnavailableStage;
  code: string;
  reason: string;
  /** Available only when a later stage failed; never contains raw observations. */
  volatility?: VolatilityAvailable;
  /** Generated ranges may still be useful to inspect when backtesting failed. */
  ranges?: RangeBand[];
  /** Aggregate-only diagnostic; raw backtest observations never cross this boundary. */
  backtest?: BandBacktestAggregate[];
}

export type AdvisorResult = AdvisorAvailable | AdvisorUnavailable;

function isFinitePositive(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

/** Mirrors the range centre rule: skip synthetic tails, never invent a price. */
function latestRealPrice(candles: Candle[]): AdvisorLatestPrice | null {
  const newestReal = [...candles]
    .sort((a, b) => b.t - a.t)
    .find((candle) => !candle.synthetic);
  if (newestReal === undefined || !isFinitePositive(newestReal.close) || !Number.isFinite(newestReal.t)) {
    return null;
  }
  return { price: newestReal.close, timestamp: newestReal.t };
}

function baseFor(series: PoolSeries): AdvisorBase {
  return {
    pool: series.pool,
    latestPrice: latestRealPrice(series.candles),
    dataQuality: {
      source: series.meta.source,
      realHours: series.meta.realHours,
      syntheticHours: series.meta.syntheticHours,
      longestSyntheticRun: series.meta.longestSyntheticRun,
      repairedRows: series.meta.repairedRows,
      droppedRows: series.meta.droppedRows,
      subgraphLagHours: series.meta.subgraphLagHours,
      orientation: series.meta.orientation,
    },
  };
}

/**
 * Pure adapter used by the networked loader and deterministic fixtures.
 * It calls the existing engines rather than duplicating any sigma/range logic.
 */
export function advisePoolSeries(series: PoolSeries): AdvisorResult {
  const base = baseFor(series);
  if (base.latestPrice === null) {
    return {
      status: "unavailable",
      stage: "latest-price",
      code: "CENTER_PRICE_UNAVAILABLE",
      reason: "Cannot advise: no newest real candle with a finite positive close exists.",
      ...base,
    };
  }

  const volatility = calculateRealizedVolatility(series);
  if (volatility.status !== "available") {
    return {
      status: "unavailable",
      stage: "volatility",
      code: volatility.code,
      reason: volatility.reason,
      ...base,
    };
  }

  const ranges = generateVolatilityRanges(series, volatility);
  if (ranges.status !== "available") {
    return {
      status: "unavailable",
      stage: "ranges",
      code: ranges.code,
      reason: ranges.reason,
      volatility,
      ...base,
    };
  }

  const backtest = backtestVolatilityRanges(series);
  if (backtest.status !== "available") {
    return {
      status: "unavailable",
      stage: "backtest",
      code: backtest.code,
      reason: backtest.reason,
      volatility,
      ranges: ranges.bands,
      backtest: backtest.aggregates,
      ...base,
    };
  }

  const aggregateByRank = new Map(backtest.aggregates.map((aggregate) => [aggregate.rank, aggregate]));
  const bands: AdvisorBand[] = [];
  for (const range of ranges.bands) {
    const aggregate = aggregateByRank.get(range.rank);
    if (aggregate === undefined) {
      return {
        status: "unavailable",
        stage: "backtest",
        code: "BACKTEST_RANK_MISMATCH",
        reason: `Cannot advise: backtest aggregate for range rank ${range.rank} is missing.`,
        volatility,
        ranges: ranges.bands,
        backtest: backtest.aggregates,
        ...base,
      };
    }
    bands.push({ range, backtest: aggregate });
  }

  return { status: "available", volatility, bands, ...base };
}

/** Networked entry point for the advice route. */
export async function loadPoolAdvice(address: string, options: LoadOptions): Promise<AdvisorResult> {
  const { series } = await loadPoolSeries(address, options);
  return advisePoolSeries(series);
}
