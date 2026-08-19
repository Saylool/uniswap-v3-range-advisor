#!/usr/bin/env tsx
/**
 * Standalone verification of the data layer.
 *
 *   npx tsx scripts/sanity-check.ts [poolAddress] [--days=365] [--allow-fallback] [--refresh]
 *
 * There is no test framework in this project on purpose — this script is the
 * test. It exercises exactly the code path the route handler uses, prints
 * everything a human needs to eyeball, and exits non-zero if any assertion
 * fails.
 *
 * With no pool argument it checks BOTH default pools, one per supported pool
 * class that the data layer must be able to hand to a range engine:
 *
 *   - volatile: ETH/USDC 0.05% — the pool the inversion logic most needs to
 *     get right (token0 = USDC, 6 decimals; token1 = WETH, 18).
 *   - pegged:   DAI/USDC 0.01% — priced at ~1.0, where the level residual
 *     CANNOT separate the two hypotheses. This pool must still be accepted,
 *     via the co-movement signal. If it ever starts failing, the pegged class
 *     has been stranded in the data layer.
 *
 * Both addresses were verified against a live source (GeckoTerminal), not
 * recalled. Pass an address to check a different pool.
 */

// MUST be first: populates process.env before lib/* evaluates its config check.
import "./load-env";

import { loadPoolSeries, type Diagnostics } from "../lib/pipeline";
import { priceFromTick, type Candle, type PoolSeries } from "../lib/types";
import { DataLayerError } from "../lib/subgraph";

const HOUR = 3600;
const USD_STABLES = new Set(["USDC", "USDT", "DAI", "USDS", "TUSD", "FRAX", "USDC.E", "LUSD"]);
const ETH_SYMBOLS = new Set(["WETH", "ETH"]);

interface PoolTarget {
  address: string;
  label: string;
  /** Expected orientation method, when the pool class implies one. */
  expectMethod?: "correlation" | "residual";
  /** Canonical (token1-per-token0) price band, for pegged pairs. */
  canonicalBand?: [number, number];
  /** Check the human-readable ETH price band, for stable/ETH pairs. */
  expectEthBand?: boolean;
}

const DEFAULT_POOLS: PoolTarget[] = [
  {
    address: "0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640",
    label: "volatile — Uniswap v3 ETH/USDC 0.05%",
    expectEthBand: true,
  },
  {
    address: "0x5777d92f208679db4b9778590fa3cab3ac9e2168",
    label: "pegged — Uniswap v3 DAI/USDC 0.01%",
    expectMethod: "correlation",
    canonicalBand: [0.9, 1.1],
  },
];

// --------------------------------------------------------------------------
// Reporting helpers
// --------------------------------------------------------------------------

let failures = 0;

function assert(label: string, ok: boolean, detail = ""): void {
  const tag = ok ? "PASS" : "FAIL";
  if (!ok) failures++;
  console.log(`  [${tag}] ${label}${detail === "" ? "" : ` — ${detail}`}`);
}

function heading(text: string): void {
  console.log(`\n${text}\n${"-".repeat(text.length)}`);
}

function banner(text: string): void {
  console.log(`\n${"=".repeat(76)}\n${text}\n${"=".repeat(76)}`);
}

function fmtPrice(x: number): string {
  if (!Number.isFinite(x)) return String(x);
  if (x !== 0 && Math.abs(x) < 0.001) return x.toExponential(8);
  return x.toLocaleString("en-US", { maximumFractionDigits: 8 });
}

function fmtTime(ts: number): string {
  return `${ts} (${new Date(ts * 1000).toISOString()})`;
}

interface Args {
  pools: PoolTarget[];
  days: number;
  allowFallback: boolean;
  refresh: boolean;
}

function parseArgs(argv: string[]): Args {
  let pools = DEFAULT_POOLS;
  let days = 365;
  let allowFallback = false;
  let refresh = false;
  for (const arg of argv) {
    if (arg.startsWith("--days=")) days = Number(arg.slice("--days=".length));
    else if (arg === "--allow-fallback") allowFallback = true;
    else if (arg === "--refresh") refresh = true;
    else if (arg.startsWith("0x")) {
      pools = [{ address: arg.toLowerCase(), label: "user-supplied pool" }];
    }
  }
  return { pools, days, allowFallback, refresh };
}

// --------------------------------------------------------------------------
// Assertions over the assembled series
// --------------------------------------------------------------------------

function checkCandleInvariants(candles: Candle[]): void {
  let ohlcViolations = 0;
  let firstOhlcViolation = "";
  let spacingViolations = 0;
  let firstSpacingViolation = "";
  let numericViolations = 0;
  let firstNumericViolation = "";

  for (let i = 0; i < candles.length; i++) {
    const c = candles[i] as Candle;

    const hi = Math.max(c.open, c.close);
    const lo = Math.min(c.open, c.close);
    if (!(c.high >= hi) || !(c.low <= lo) || !(c.high >= c.low)) {
      ohlcViolations++;
      if (firstOhlcViolation === "")
        firstOhlcViolation = `t=${c.t} o=${c.open} h=${c.high} l=${c.low} c=${c.close}`;
    }

    const values = [c.open, c.high, c.low, c.close, c.volumeUSD, c.tvlUSD, c.t];
    if (values.some((v) => !Number.isFinite(v))) {
      numericViolations++;
      if (firstNumericViolation === "") firstNumericViolation = `t=${c.t} has a NaN/Infinity field`;
    } else if ([c.open, c.high, c.low, c.close].some((v) => v <= 0)) {
      numericViolations++;
      if (firstNumericViolation === "") firstNumericViolation = `t=${c.t} has a non-positive price`;
    }

    if (i > 0) {
      const prev = candles[i - 1] as Candle;
      if (c.t - prev.t !== HOUR) {
        spacingViolations++;
        if (firstSpacingViolation === "")
          firstSpacingViolation = `t=${prev.t} -> ${c.t} (delta ${c.t - prev.t}s)`;
      }
    }
  }

  assert(
    "high >= max(open, close) and low <= min(open, close) for every candle",
    ohlcViolations === 0,
    ohlcViolations === 0
      ? `${candles.length} candles checked`
      : `${ohlcViolations} violations, first: ${firstOhlcViolation}`,
  );
  assert(
    "candles strictly ascending in t, spaced exactly 3600s",
    spacingViolations === 0,
    spacingViolations === 0
      ? "regular hourly grid"
      : `${spacingViolations} gaps, first: ${firstSpacingViolation}`,
  );
  assert(
    "no NaN, no non-positive prices",
    numericViolations === 0,
    numericViolations === 0
      ? "all fields finite and positive"
      : `${numericViolations} violations, first: ${firstNumericViolation}`,
  );
}

/**
 * For a stable/ETH pool, flip the canonical price into the human-readable
 * "USD per ETH" the UI would show, and check it is in a sane band. This is the
 * end-to-end guard: an orientation bug that survives everything else shows up
 * here as 0.0005 instead of ~1900.
 */
function checkHumanPriceBand(series: PoolSeries): void {
  const { token0, token1 } = series.pool;
  const s0 = token0.symbol.toUpperCase();
  const s1 = token1.symbol.toUpperCase();
  const last = series.candles[series.candles.length - 1];
  if (last === undefined) {
    assert("ETH price falls in a sane band (100–100000 USD)", false, "no candles");
    return;
  }

  // canonical price = token1 per token0
  let usdPerEth: number | null = null;
  if (USD_STABLES.has(s0) && ETH_SYMBOLS.has(s1)) usdPerEth = 1 / last.close;
  else if (ETH_SYMBOLS.has(s0) && USD_STABLES.has(s1)) usdPerEth = last.close;

  if (usdPerEth === null) {
    console.log(
      `  [SKIP] ETH price band check — ${s0}/${s1} is not a USD-stable/ETH pair, nothing to compare against`,
    );
    return;
  }

  assert(
    "ETH price falls in a sane band (100–100000 USD)",
    usdPerEth >= 100 && usdPerEth <= 100000,
    `${fmtPrice(usdPerEth)} USD per ETH`,
  );
}

// --------------------------------------------------------------------------
// Per-pool report
// --------------------------------------------------------------------------

function report(target: PoolTarget, series: PoolSeries, diagnostics: Diagnostics): void {
  const { pool, candles, meta } = series;

  // 1 — pool metadata
  heading("1. Pool metadata");
  console.log(`  address       ${pool.address}`);
  console.log(
    `  token0        ${pool.token0.symbol} (${pool.token0.decimals} dec) ${pool.token0.address}`,
  );
  console.log(
    `  token1        ${pool.token1.symbol} (${pool.token1.decimals} dec) ${pool.token1.address}`,
  );
  console.log(`  feeTier       ${pool.feeTier} (${(pool.feeTier / 10000).toFixed(2)}%)`);
  console.log(`  tickSpacing   ${pool.tickSpacing}  (derived from feeTier)`);
  console.log(`  createdAt     ${fmtTime(pool.createdAtTimestamp)}`);
  console.log(`  canonical     1 ${pool.token0.symbol} = P ${pool.token1.symbol}`);
  console.log(
    `  source        ${meta.source}${
      diagnostics.fallbackReason === null ? "" : ` (reason: ${diagnostics.fallbackReason})`
    }`,
  );
  if (diagnostics.limitations !== null) console.log(`  limitations   ${diagnostics.limitations}`);
  console.log(
    `  fetch         ${diagnostics.windows} window(s), bounded concurrency, ${diagnostics.requests} request(s), ${diagnostics.rawRowCount} raw rows, ${diagnostics.elapsedMs}ms`,
  );
  console.log(
    `  escalations   ${diagnostics.overflowWindows ?? 0} overflow re-fetch(es), ${diagnostics.cursorRescues ?? 0} cursor rescue(s)`,
  );
  if (diagnostics.failedWindows.length > 0) {
    console.log(`  FAILED WINDOWS ${diagnostics.failedWindows.length} — hours below are gap-filled`);
    for (const w of diagnostics.failedWindows) {
      console.log(`                [${w.start}..${w.end}) ${w.error}`);
    }
  }
  console.log(
    `  data hygiene  ${meta.repairedRows} row(s) repaired (widens H-L => biases Parkinson sigma UP), ${meta.droppedRows} row(s) dropped`,
  );

  // 2 — orientation
  heading("2. Orientation detection");
  console.log(`  inverted      ${meta.orientation.inverted}`);
  console.log(`  method        ${meta.orientation.method}`);
  console.log(
    `  correlation   ${
      meta.orientation.correlation === null ? "null" : meta.orientation.correlation.toFixed(6)
    }  (Δln(close) vs Δtick, over ${meta.orientation.movementSamples} moving pairs)`,
  );
  console.log(
    `  residual      ${meta.orientation.residual.toExponential(4)}  (level check, ${meta.orientation.samples} samples)`,
  );
  console.log(`  confident     ${meta.orientation.confident}`);
  if (diagnostics.orientationDetail !== null) {
    console.log(
      `  candidates    direct=${diagnostics.orientationDetail.residualDirect.toExponential(
        4,
      )}  inverted=${diagnostics.orientationDetail.residualInverted.toExponential(4)}`,
    );
    const separated =
      Math.min(
        diagnostics.orientationDetail.residualDirect,
        diagnostics.orientationDetail.residualInverted,
      ) *
        5 <
      Math.max(
        diagnostics.orientationDetail.residualDirect,
        diagnostics.orientationDetail.residualInverted,
      );
    console.log(
      `  level signal  ${separated ? "decisive (5x separation)" : "INCONCLUSIVE — level cannot separate these (price near 1.0); co-movement decided"}`,
    );
    console.log(
      `  verdict       subgraph close was ${
        meta.orientation.inverted ? "1/canonical (flipped)" : "already canonical"
      }`,
    );
  }

  // 3/4 — latest candle, raw vs canonical, and the tick-implied price
  heading("3. Latest candle — raw subgraph vs canonical");
  const lastReal = [...candles].reverse().find((c) => !c.synthetic) ?? candles[candles.length - 1];
  const rawRow = diagnostics.lastRawRow;
  if (lastReal !== undefined) {
    console.log(`  t             ${fmtTime(lastReal.t)}${lastReal.synthetic ? " (synthetic)" : ""}`);
    console.log(`  raw close     ${rawRow === null ? "n/a (fallback source)" : rawRow.close}`);
    console.log(
      `  canonical     ${fmtPrice(lastReal.close)}  ${pool.token1.symbol} per ${pool.token0.symbol}`,
    );
    console.log(
      `  human (UI)    ${fmtPrice(1 / lastReal.close)}  ${pool.token0.symbol} per ${pool.token1.symbol}`,
    );
    console.log(
      `  o/h/l/c       ${fmtPrice(lastReal.open)} / ${fmtPrice(lastReal.high)} / ${fmtPrice(
        lastReal.low,
      )} / ${fmtPrice(lastReal.close)}`,
    );
    console.log(
      `  volumeUSD     ${lastReal.volumeUSD.toLocaleString("en-US", { maximumFractionDigits: 2 })}`,
    );
    console.log(
      `  tvlUSD        ${lastReal.tvlUSD.toLocaleString("en-US", { maximumFractionDigits: 2 })}`,
    );
    console.log(`  liquidity     ${lastReal.liquidity.toString()} (end-of-hour in-range liquidity)`);

    heading("4. Tick cross-check");
    if (lastReal.tick === null) {
      console.log("  tick          null (fallback source has no tick — cannot cross-check)");
    } else {
      const pTick = priceFromTick(lastReal.tick, pool.token0.decimals, pool.token1.decimals);
      const residual = Math.abs(Math.log(lastReal.close / pTick));
      console.log(`  tick          ${lastReal.tick}`);
      console.log(
        `  P_tick        ${fmtPrice(pTick)}  ${pool.token1.symbol} per ${pool.token0.symbol}`,
      );
      console.log(`  canonical     ${fmtPrice(lastReal.close)}  <- should match P_tick`);
      console.log(`  |ln(ratio)|   ${residual.toExponential(4)}`);
    }
  }

  // 5 — coverage
  heading("5. Coverage");
  const first = candles[0];
  const last = candles[candles.length - 1];
  const spanHours = first !== undefined && last !== undefined ? (last.t + HOUR - first.t) / HOUR : 0;
  console.log(`  first         ${first === undefined ? "n/a" : fmtTime(first.t)}`);
  console.log(`  last          ${last === undefined ? "n/a" : fmtTime(last.t)}`);
  console.log(`  total hours   ${candles.length} (grid span ${spanHours})`);
  console.log(
    `  real          ${meta.realHours} (${((meta.realHours / Math.max(1, candles.length)) * 100).toFixed(1)}%)`,
  );
  console.log(
    `  synthetic     ${meta.syntheticHours} (${((meta.syntheticHours / Math.max(1, candles.length)) * 100).toFixed(1)}%)`,
  );
  console.log(
    `  longest run   ${meta.longestSyntheticRun} consecutive synthetic hour(s) (${(
      meta.longestSyntheticRun / 24
    ).toFixed(1)} days) — stage 2 must gate on THIS, not just the percentage`,
  );
  console.log(
    `  failedWindows ${meta.failedWindows.length === 0 ? "none" : meta.failedWindows.map((w) => `[${w.start}..${w.end}) ${w.code}`).join(" ")}`,
  );
  console.log(
    `  subgraph lag  ${meta.subgraphLagHours < 0 ? "not measured (fallback path)" : `${meta.subgraphLagHours} h behind wall-clock`}`,
  );

  // 6 — assertions
  heading("6. Assertions");
  assert("series is non-empty", candles.length > 0, `${candles.length} candles`);
  checkCandleInvariants(candles);
  // GRID CONVENTION (types.ts): half-open [first.t, last.t + 3600).
  assert(
    "candle count obeys the half-open grid convention [first, last+1h)",
    first !== undefined && last !== undefined && candles.length === (last.t + HOUR - first.t) / HOUR,
    first === undefined || last === undefined
      ? "no candles"
      : `${candles.length} === (${last.t} + 3600 - ${first.t}) / 3600 = ${(last.t + HOUR - first.t) / HOUR}`,
  );
  assert(
    "no missing or duplicate hours on the grid",
    candles.length === spanHours,
    `${candles.length} candles vs ${spanHours} grid slots`,
  );
  assert(
    "a served series never carries a known hole (failedWindows is empty)",
    meta.failedWindows.length === 0 || meta.source === "fallback",
    `${meta.failedWindows.length} failed window(s), source=${meta.source}`,
  );
  assert(
    "realHours + syntheticHours == candle count",
    meta.realHours + meta.syntheticHours === candles.length,
    `${meta.realHours} + ${meta.syntheticHours} = ${meta.realHours + meta.syntheticHours}`,
  );
  assert(
    "series starts at the first REAL candle (no back-filled prehistory)",
    first === undefined ? false : !first.synthetic,
  );
  assert(
    "orientation residual < 0.01",
    meta.orientation.residual < 0.01,
    meta.orientation.residual.toExponential(4),
  );
  assert("orientation is confident", meta.orientation.confident);
  assert(
    "subgraph is fresh (lag <= 24h)",
    meta.subgraphLagHours >= 0 && meta.subgraphLagHours <= 24,
    `${meta.subgraphLagHours}h`,
  );
  assert(
    "orientation method is one of correlation|residual",
    meta.orientation.method === "correlation" || meta.orientation.method === "residual",
    meta.orientation.method,
  );

  if (target.expectMethod !== undefined) {
    assert(
      `orientation resolved via "${target.expectMethod}"`,
      meta.orientation.method === target.expectMethod,
      `got "${meta.orientation.method}"${
        meta.orientation.correlation === null
          ? ""
          : `, rho=${meta.orientation.correlation.toFixed(6)}`
      }`,
    );
  }

  if (target.canonicalBand !== undefined && lastReal !== undefined) {
    const [lo, hi] = target.canonicalBand;
    assert(
      `pegged pool canonical price within ${lo}–${hi}`,
      lastReal.close >= lo && lastReal.close <= hi,
      `${fmtPrice(lastReal.close)} ${pool.token1.symbol} per ${pool.token0.symbol}`,
    );
  }

  if (target.expectEthBand === true) checkHumanPriceBand(series);
}

// --------------------------------------------------------------------------
// Main
// --------------------------------------------------------------------------

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  console.log("Uniswap v3 data layer — sanity check");
  console.log(
    `days=${args.days} allowFallback=${args.allowFallback} refresh=${args.refresh} pools=${args.pools.length}`,
  );

  for (const target of args.pools) {
    banner(`${target.label}\n${target.address}`);
    try {
      const { series, diagnostics } = await loadPoolSeries(target.address, {
        days: args.days,
        refresh: args.refresh,
        allowFallback: args.allowFallback,
      });
      report(target, series, diagnostics);
    } catch (err) {
      failures++;
      console.log("\n  [FAIL] pool could not be loaded at all");
      if (err instanceof DataLayerError) {
        console.log(`         code: ${err.code}`);
        console.log(`         ${err.message}`);
      } else {
        console.log(`         ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  heading("Result");
  if (failures === 0) {
    console.log("  ALL ASSERTIONS PASSED");
  } else {
    console.log(`  ${failures} ASSERTION(S) FAILED`);
    process.exitCode = 1;
  }
}

main().catch((err: unknown) => {
  console.error("\nSANITY CHECK FAILED");
  if (err instanceof DataLayerError) {
    console.error(`  code: ${err.code}`);
    console.error(`  ${err.message}`);
  } else {
    console.error(err instanceof Error ? err.stack : String(err));
  }
  process.exit(1);
});
