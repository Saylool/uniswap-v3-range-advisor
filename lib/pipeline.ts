/**
 * Composition root for the data layer.
 *
 * The route handler and the sanity-check script must exercise the *same* code
 * path, or the script stops being evidence about production behaviour. That is
 * why the orchestration lives here rather than inside the route module (which
 * a plain node script cannot import cleanly).
 *
 * Order of operations:
 *   subgraph pool meta -> hourly rows -> orientation (tick-calibrated)
 *   -> canonical candles -> gap fill -> cache
 * with a GeckoTerminal fallback whenever the subgraph path fails or is thin.
 */

import { orientationCache, poolMetaCache, seriesCache, seriesKey } from "./cache";
import { fetchFallbackSeries, FALLBACK_LIMITATIONS } from "./fallback";
import { detectOrientation, toOrientation, type OrientationDetail } from "./orientation";
import { assembleSeries, type AssemblyStats } from "./normalize";
import {
  DataLayerError,
  fetchNewestHour,
  fetchPoolHourData,
  fetchPoolMeta,
  HOUR,
  SUBGRAPH_PHASE_BUDGET_MS,
  type HourDataWindowFailure,
  type RawHourData,
} from "./subgraph";
import { priceFromTick, type Candle, type PoolMeta, type PoolSeries } from "./types";

/** Internal signal: the window fetch was skipped, not attempted and failed. */
class SkipWindowFetch extends Error {}

export const ADDRESS_RE = /^0x[a-f0-9]{40}$/;
export const MAX_DAYS = 365;
export const MIN_DAYS = 1;
/** Below this much history the subgraph result is considered unusable. */
export const MIN_COVERAGE_DAYS = 30;
/**
 * How far behind wall-clock the newest indexed hour may be.
 *
 * Deliberately loose: indexers lag, and a few hours behind is normal
 * operation. This catches "months behind", not "ten minutes behind".
 */
export const MAX_SUBGRAPH_LAG_HOURS = 24;

export interface LoadOptions {
  days: number;
  refresh?: boolean;
  now?: number;
  signal?: AbortSignal;
  /** Disable the fallback (used by the sanity check to test the primary path). */
  allowFallback?: boolean;
}

export interface Diagnostics {
  source: "subgraph" | "fallback" | "cache";
  cacheHit: boolean;
  /** GraphQL requests issued (window queries + any overflow re-fetches). */
  requests: number;
  /** Time windows the range was split into, and how many never returned. */
  windows: number;
  /** Windows re-fetched by cursor because they came back full. */
  overflowWindows: number;
  /** Windows the cursor path rescued after the window query failed. */
  cursorRescues: number;
  failedWindows: HourDataWindowFailure[];
  rawRowCount: number;
  /** Most recent raw subgraph row, kept so the sanity report can show raw vs canonical. */
  lastRawRow: RawHourData | null;
  currentTick: number | null;
  stats: AssemblyStats;
  orientationDetail: Pick<OrientationDetail, "residualDirect" | "residualInverted"> | null;
  fallbackReason: string | null;
  limitations: string | null;
  elapsedMs: number;
}

export interface LoadResult {
  series: PoolSeries;
  diagnostics: Diagnostics;
}

export function normalizeAddress(input: string): string {
  return input.trim().toLowerCase();
}

export function isValidAddress(address: string): boolean {
  return ADDRESS_RE.test(address);
}

export function clampDays(input: number | string | null | undefined): number {
  const parsed = typeof input === "number" ? input : Number(input);
  if (!Number.isFinite(parsed)) return MAX_DAYS;
  return Math.min(MAX_DAYS, Math.max(MIN_DAYS, Math.floor(parsed)));
}

/**
 * Is this subgraph result rich enough to build on?
 *
 * "Fewer than 30 days" is the rule, but a pool created last week cannot
 * possibly have 30 days of history, and falling back for it would swap good
 * data for worse. So the bar is the smaller of 30 days, the pool's own age and
 * the requested window.
 */
/** The coverage bar a series must clear, in seconds. Shared by both sources. */
function requiredCoverageSec(meta: PoolMeta, days: number, now: number): number {
  const poolAgeSec = Math.max(0, now - meta.createdAtTimestamp);
  return Math.min(MIN_COVERAGE_DAYS * 24 * HOUR, poolAgeSec * 0.9, days * 24 * HOUR * 0.9);
}

function coverageShortfall(
  rows: RawHourData[],
  meta: PoolMeta,
  days: number,
  now: number,
): string | null {
  if (rows.length === 0) return "subgraph returned zero hourly rows";

  const first = Number(rows[0]?.periodStartUnix ?? 0);
  const last = Number(rows[rows.length - 1]?.periodStartUnix ?? 0);
  // Half-open span: the last row covers its own hour too.
  const spanSec = Math.max(0, last + HOUR - first);
  const requiredSec = requiredCoverageSec(meta, days, now);

  if (spanSec < requiredSec) {
    return `subgraph covered only ${(spanSec / 86400).toFixed(1)} days (needed ~${(
      requiredSec / 86400
    ).toFixed(1)})`;
  }
  return null;
}

/** Half-open span of an assembled series, in seconds. */
function seriesSpanSec(candles: Candle[]): number {
  const first = candles[0];
  const last = candles[candles.length - 1];
  if (first === undefined || last === undefined) return 0;
  return last.t + HOUR - first.t;
}

/** Fetch pool metadata, falling back to a cached copy if the subgraph is down. */
async function loadPoolMeta(
  address: string,
  signal: AbortSignal | undefined,
): Promise<{ meta: PoolMeta; currentTick: number | null; stale: boolean }> {
  try {
    const result = await fetchPoolMeta(address, signal ? { signal } : {});
    if (result === null) {
      throw new DataLayerError(
        "POOL_NOT_FOUND",
        `No Uniswap v3 pool found at ${address} on Ethereum mainnet. Check the address, and check that UNISWAP_V3_SUBGRAPH_ID points at the current mainnet subgraph.`,
        404,
      );
    }
    poolMetaCache.set(address, result.meta);
    return { meta: result.meta, currentTick: result.currentTick, stale: false };
  } catch (err) {
    // A missing/invalid config or a genuinely absent pool must surface as
    // itself. Masking a CONFIG_ERROR behind cached metadata would let a
    // misconfigured deployment quietly serve degraded fallback data forever,
    // which is the opposite of failing loudly.
    if (
      err instanceof DataLayerError &&
      (err.code === "POOL_NOT_FOUND" || err.code === "CONFIG_ERROR" || err.code === "SCHEMA_MISMATCH")
    ) {
      throw err;
    }
    const cached = poolMetaCache.getStale(address);
    if (cached !== undefined) {
      console.warn(
        `[datalayer] pool meta fetch failed for ${address}; using cached metadata. Cause: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return { meta: cached, currentTick: null, stale: true };
    }
    throw err;
  }
}

function fmtRange(start: number, end: number): string {
  return `[${start}..${end}) = ${new Date(start * 1000).toISOString()} .. ${new Date(
    end * 1000,
  ).toISOString()}`;
}

/**
 * The series has a hole and no complete alternative was available.
 *
 * The message names every missing range explicitly, so the cause is readable
 * from the error alone without cross-referencing diagnostics.
 */
function incompleteSeriesError(
  address: string,
  days: number,
  failedWindows: HourDataWindowFailure[],
  fallbackCause?: string,
): DataLayerError {
  const missingHours = failedWindows.reduce((sum, w) => sum + (w.end - w.start) / HOUR, 0);
  const ranges = failedWindows.map((w) => `  - ${fmtRange(w.start, w.end)} : ${w.error}`).join("\n");
  return new DataLayerError(
    "INCOMPLETE_SERIES",
    `Refusing to return an incomplete series for pool ${address}: ${failedWindows.length} time window(s) ` +
      `could not be fetched after the window query, its retry and the cursor fallback. ` +
      `${missingHours} hour(s) (${(missingHours / 24).toFixed(1)} days) of the ${days}-day request are missing ` +
      `from the INTERIOR of the series, where a span-based coverage check cannot see them.\n` +
      `Missing ranges:\n${ranges}` +
      (fallbackCause === undefined ? "" : `\nThe GeckoTerminal fallback also failed: ${fallbackCause}`),
    502,
  );
}

export async function loadPoolSeries(
  addressInput: string,
  options: LoadOptions,
): Promise<LoadResult> {
  const startedAt = Date.now();
  const address = normalizeAddress(addressInput);
  if (!isValidAddress(address)) {
    throw new DataLayerError(
      "BAD_REQUEST",
      `Invalid pool address "${addressInput}". Expected a lowercase 0x-prefixed 40-hex-character address.`,
      400,
    );
  }

  const days = clampDays(options.days);
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const refresh = options.refresh === true;
  const allowFallback = options.allowFallback !== false;
  const key = seriesKey(address, days);

  if (!refresh) {
    const cached = seriesCache.get(key);
    if (cached !== undefined) {
      return {
        series: cached,
        diagnostics: {
          source: "cache",
          cacheHit: true,
          requests: 0,
          windows: 0,
          overflowWindows: 0,
          cursorRescues: 0,
          failedWindows: [],
          rawRowCount: cached.candles.length,
          lastRawRow: null,
          currentTick: null,
          stats: {
            realHours: cached.meta.realHours,
            syntheticHours: cached.meta.syntheticHours,
            longestSyntheticRun: cached.meta.longestSyntheticRun,
            repairedRows: 0,
            droppedRows: 0,
          },
          orientationDetail: null,
          fallbackReason: null,
          limitations: cached.meta.source === "fallback" ? FALLBACK_LIMITATIONS : null,
          elapsedMs: Date.now() - startedAt,
        },
      };
    }
  }

  const { meta, currentTick } = await loadPoolMeta(address, options.signal);

  // GRID CONVENTION (types.ts): half-open [gridStart, gridEnd). gridEnd is the
  // END of the current hour, so the range holds exactly days*24 hours — a
  // closed range would silently ask for days*24 + 1.
  const gridEnd = Math.floor(now / HOUR) * HOUR + HOUR;
  const gridStart = gridEnd - days * 24 * HOUR;

  let rows: RawHourData[] = [];
  let requests = 0;
  let windowCount = 0;
  let overflowWindows = 0;
  let cursorRescues = 0;
  let failedWindows: HourDataWindowFailure[] = [];
  let fallbackReason: string | null = null;

  /*
   * FRESHNESS PREFLIGHT — one query, before the 13-window fetch.
   *
   * A stale index is a bad-source problem: it cannot be retried away, and
   * falling back to GeckoTerminal would hide the very fact we need to see. So
   * this throws and is non-maskable, like CONFIG_ERROR and SCHEMA_MISMATCH.
   *
   * The same result answers "does this pool have any hourly data at all",
   * which lets us skip the window fetch entirely when it does not.
   */
  let subgraphLagHours = -1;
  let newestHour: RawHourData | null = null;
  let preflightFailed = false;
  try {
    newestHour = await fetchNewestHour(address, options.signal ? { signal: options.signal } : {});
    if (newestHour !== null) {
      const newestTs = Number(newestHour.periodStartUnix);
      subgraphLagHours = Math.max(0, Math.round(((now - newestTs) / HOUR) * 10) / 10);
      if (subgraphLagHours > MAX_SUBGRAPH_LAG_HOURS) {
        throw new DataLayerError(
          "STALE_SUBGRAPH",
          `Subgraph is ${subgraphLagHours} hours behind (${(subgraphLagHours / 24).toFixed(1)} days) for pool ${address}: ` +
            `the newest indexed hour is ${newestTs} (${new Date(newestTs * 1000).toISOString()}) against a wall-clock of ` +
            `${now} (${new Date(now * 1000).toISOString()}), and the limit is ${MAX_SUBGRAPH_LAG_HOURS} hours. ` +
            `Refusing to build a series on it: volatility computed from stale data would produce confident advice about a market that has since moved, ` +
            `and nothing downstream would throw. Check that UNISWAP_V3_SUBGRAPH_ID points at a subgraph that is still indexing.`,
          502,
        );
      }
    }
  } catch (err) {
    if (err instanceof DataLayerError && err.code === "STALE_SUBGRAPH") throw err;
    if (
      err instanceof DataLayerError &&
      (err.code === "CONFIG_ERROR" || err.code === "SCHEMA_MISMATCH")
    ) {
      throw err;
    }
    if (options.signal?.aborted === true) throw err;
    // A preflight that cannot run is treated like any other upstream failure.
    preflightFailed = true;
    console.warn(
      `[datalayer] freshness preflight failed for ${address}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }

  // Paging is sequential, so bound the whole phase, not just each request.
  const budget = AbortSignal.timeout(SUBGRAPH_PHASE_BUDGET_MS);
  const phaseSignal =
    options.signal === undefined ? budget : AbortSignal.any([options.signal, budget]);
  // The signal alone cannot say how much budget is LEFT, which is what lets a
  // slow subgraph starve the retry/escalation chain. Pass the deadline too.
  const deadlineAt = Date.now() + SUBGRAPH_PHASE_BUDGET_MS;

  if (newestHour === null && !preflightFailed) {
    // Preflight already proved the pool has no hourly data — 13 windows would
    // all come back empty.
    fallbackReason = "subgraph has no hourly data for this pool";
  }

  try {
    if (fallbackReason !== null) throw new SkipWindowFetch();
    const page = await fetchPoolHourData(address, gridStart, gridEnd, {
      signal: phaseSignal,
      deadlineAt,
    });
    rows = page.rows;
    requests = page.requests;
    windowCount = page.windows;
    overflowWindows = page.overflowWindows;
    cursorRescues = page.cursorRescues;
    failedWindows = page.failedWindows;
    fallbackReason = coverageShortfall(rows, meta, days, now);

    // A failed window leaves a hole in the INTERIOR of the series, which a
    // span-based coverage check cannot see: the first and last hours are still
    // present, so the span looks complete while a month is missing from the
    // middle. Downstream volatility maths would run straight across it with
    // nothing throwing — the same class of silent corruption as a flipped
    // price. So a hole is never tolerated: we try the fallback (which returns a
    // COMPLETE series from another source) and otherwise refuse outright.
    if (failedWindows.length > 0) {
      const missingHours = failedWindows.reduce((sum, w) => sum + (w.end - w.start) / HOUR, 0);
      fallbackReason =
        `${failedWindows.length}/${page.windows} subgraph windows failed after retries and cursor escalation ` +
        `(${missingHours} hours missing from the interior of the series)`;
    }
  } catch (err) {
    if (err instanceof SkipWindowFetch) {
      // fallbackReason is already set; nothing to fetch.
    } else {
    // If the client hung up there is nobody to serve; spending a fallback
    // request on an abandoned response would just waste the API budget.
    if (options.signal?.aborted === true) throw err;
    // A dead key or a schema mismatch means the layer is broken, not that the
    // upstream is temporarily degraded. Falling back would hide it.
    if (
      err instanceof DataLayerError &&
      (err.code === "CONFIG_ERROR" || err.code === "SCHEMA_MISMATCH")
    ) {
      throw err;
    }
    if (!allowFallback) throw err;
    fallbackReason = `subgraph request failed: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  if (fallbackReason === null) {
    // ---- primary path: tick-calibrated, full-quality ----------------------
    const orientation = detectOrientation(rows, meta.token0.decimals, meta.token1.decimals, {
      poolAddress: address,
      symbol0: meta.token0.symbol,
      symbol1: meta.token1.symbol,
    });

    const assembled = assembleSeries(rows, orientation.inverted);
    const lastCandle = assembled.candles[assembled.candles.length - 1];

    // Remember this verdict: the tick-less fallback path has no other way to
    // know which direction a pool's prices run.
    if (lastCandle !== undefined) {
      orientationCache.set(address, {
        orientation: toOrientation(orientation),
        referencePrice: lastCandle.close,
        at: Date.now(),
      });
    }

    const series: PoolSeries = {
      pool: meta,
      candles: assembled.candles,
      meta: {
        source: "subgraph",
        orientation: toOrientation(orientation),
        requestedDays: days,
        realHours: assembled.stats.realHours,
        syntheticHours: assembled.stats.syntheticHours,
        longestSyntheticRun: assembled.stats.longestSyntheticRun,
        subgraphLagHours,
        // Always empty on a served subgraph series: a non-empty value means a
        // hole, and the layer throws INCOMPLETE_SERIES rather than return one.
        failedWindows: [],
        repairedRows: assembled.stats.repairedRows,
        droppedRows: assembled.stats.droppedRows,
        fetchedAt: Date.now(),
      },
    };

    seriesCache.set(key, series);

    return {
      series,
      diagnostics: {
        source: "subgraph",
        cacheHit: false,
        requests,
        windows: windowCount,
        overflowWindows,
        cursorRescues,
        failedWindows,
        rawRowCount: rows.length,
        lastRawRow: rows[rows.length - 1] ?? null,
        currentTick,
        stats: assembled.stats,
        orientationDetail: {
          residualDirect: orientation.residualDirect,
          residualInverted: orientation.residualInverted,
        },
        fallbackReason: null,
        limitations: null,
        elapsedMs: Date.now() - startedAt,
      },
    };
  }

  // ---- degraded path ------------------------------------------------------
  if (!allowFallback) {
    if (failedWindows.length > 0) throw incompleteSeriesError(address, days, failedWindows);
    throw new DataLayerError(
      "INSUFFICIENT_DATA",
      `Subgraph data unusable and fallback disabled: ${fallbackReason}`,
      502,
    );
  }

  console.warn(`[datalayer] falling back for pool ${address}: ${fallbackReason}`);

  /*
   * CONDITION (b): prefer LIVE partial data over the cache.
   *
   * When only some windows failed we still hold thousands of real,
   * tick-bearing rows. Calibrating orientation on those is both stronger and
   * more current than a cached last-known-good verdict, so the cache is used
   * only when the subgraph produced no rows at all.
   */
  let memo = orientationCache.getStale(address);
  if (rows.length > 0) {
    try {
      const live = detectOrientation(rows, meta.token0.decimals, meta.token1.decimals, {
        poolAddress: address,
        symbol0: meta.token0.symbol,
        symbol1: meta.token1.symbol,
      });
      const liveCandles = assembleSeries(rows, live.inverted).candles;
      const liveLast = liveCandles[liveCandles.length - 1];
      if (liveLast !== undefined) {
        memo = { orientation: toOrientation(live), referencePrice: liveLast.close, at: Date.now() };
        orientationCache.set(address, memo);
        console.warn(
          `[datalayer] orientation for ${address} calibrated on ${rows.length} live partial rows (method=${live.method}), not on the cache.`,
        );
      }
    } catch (orientationErr) {
      // Partial data was not enough to calibrate; the cached memo stands.
      console.warn(
        `[datalayer] could not calibrate orientation on partial rows for ${address}; using cached memo. Cause: ${
          orientationErr instanceof Error ? orientationErr.message : String(orientationErr)
        }`,
      );
    }
  }

  const referencePrice =
    memo?.referencePrice ??
    (currentTick !== null
      ? priceFromTick(currentTick, meta.token0.decimals, meta.token1.decimals)
      : null);

  let fallback;
  try {
    fallback = await fetchFallbackSeries({
      pool: meta,
      days,
      now,
      memo,
      referencePrice,
    });
  } catch (fallbackErr) {
    const cause = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
    // Holes take priority in the error: it is the more actionable diagnosis.
    if (failedWindows.length > 0) {
      throw incompleteSeriesError(address, days, failedWindows, cause);
    }
    throw new DataLayerError(
      "INSUFFICIENT_DATA",
      `Subgraph unusable (${fallbackReason}) and the GeckoTerminal fallback also failed: ${cause}`,
      502,
    );
  }

  /*
   * CONDITION (a): do not trade a small hole for a bigger shortfall.
   *
   * The fallback must clear the same coverage bar the subgraph path faces, and
   * must not cover LESS than the partial subgraph result already did. Handing
   * 335 days with a 30-day hole over to a 90-day fallback is a strictly larger
   * loss, just a different shape.
   */
  const fallbackSpan = seriesSpanSec(fallback.candles);
  const requiredSec = requiredCoverageSec(meta, days, now);
  // Compare REAL HOURS DELIVERED, not spans: the partial subgraph result still
  // spans the full window — the hole is in its interior — so a span comparison
  // would reject a fallback that actually carries more usable data.
  const subgraphRealHours = rows.length;
  const fallbackRealHours = fallback.stats.realHours;

  if (fallbackSpan < requiredSec || fallbackRealHours < subgraphRealHours) {
    const detail =
      fallbackSpan < requiredSec
        ? `the fallback covers ${(fallbackSpan / 86400).toFixed(1)} days, below the ${(
            requiredSec / 86400
          ).toFixed(1)}-day bar`
        : `the fallback carries ${fallbackRealHours} real hours against the ${subgraphRealHours} the subgraph already returned` +
          ` — handing over would trade a hole for a strictly larger shortfall`;
    if (failedWindows.length > 0) throw incompleteSeriesError(address, days, failedWindows, detail);
    throw new DataLayerError(
      "INSUFFICIENT_DATA",
      `Subgraph unusable (${fallbackReason}) and ${detail}.`,
      502,
    );
  }

  const series: PoolSeries = {
    pool: meta,
    candles: fallback.candles,
    meta: {
      source: "fallback",
      orientation: fallback.orientation,
      requestedDays: days,
      realHours: fallback.stats.realHours,
      syntheticHours: fallback.stats.syntheticHours,
      longestSyntheticRun: fallback.stats.longestSyntheticRun,
      subgraphLagHours,
      // The fallback series itself is complete; these are the SUBGRAPH windows
      // that failed and caused the handover, kept so the cause stays inspectable.
      failedWindows: failedWindows.map((w) => ({ start: w.start, end: w.end, code: w.code })),
      repairedRows: fallback.stats.repairedRows,
      droppedRows: fallback.stats.droppedRows,
      fetchedAt: Date.now(),
    },
  };

  seriesCache.set(key, series);

  return {
    series,
    diagnostics: {
      source: "fallback",
      cacheHit: false,
      requests,
      windows: windowCount,
      overflowWindows,
      cursorRescues,
      failedWindows,
      rawRowCount: rows.length,
      lastRawRow: rows[rows.length - 1] ?? null,
      currentTick,
      stats: fallback.stats,
      orientationDetail: null,
      fallbackReason,
      limitations: fallback.limitations,
      elapsedMs: Date.now() - startedAt,
    },
  };
}
