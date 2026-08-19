#!/usr/bin/env tsx
/**
 * Offline checks against a stubbed subgraph: window fetching, cache behaviour,
 * the route's wire format, and the pipeline end to end.
 *
 *   npm run offline
 *
 * No network and no API key: `globalThis.fetch` is replaced for the duration.
 * Complements scripts/fixtures.ts, which covers the pure orientation and
 * assembly logic.
 */

process.env.THEGRAPH_API_KEY = "offline-test-key";
process.env.UNISWAP_V3_SUBGRAPH_ID = "offline-test-subgraph";

import {
  fetchPoolHourData,
  getSubgraphEndpoint,
  MAX_SUBGRAPH_WINDOW_CONCURRENCY,
  planWindows,
  scrubSecrets,
  type RawHourData,
} from "../lib/subgraph";
import { LruTtlCache, orientationCache, poolMetaCache, seriesCache, seriesKey } from "../lib/cache";
import { loadPoolSeries } from "../lib/pipeline";
import { DataLayerError } from "../lib/subgraph";
import { priceFromTick, tickFromPrice, type Candle, type PoolSeries } from "../lib/types";
import { GET } from "../app/api/pool/[address]/route";
import { GET as GET_ADVICE } from "../app/api/advice/[address]/route";

let failures = 0;
function check(label: string, ok: boolean, detail = ""): void {
  if (!ok) failures++;
  console.log(`  [${ok ? "PASS" : "FAIL"}] ${label}${detail === "" ? "" : ` — ${detail}`}`);
}
function heading(text: string): void {
  console.log(`\n${text}\n${"-".repeat(text.length)}`);
}

const HOUR = 3600;
const POOL = "0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640";
const NOW = Math.floor(Date.now() / 1000);
const END = Math.floor(NOW / HOUR) * HOUR;
const realFetch = globalThis.fetch;

interface WindowCall {
  wStart?: number;
  wEnd?: number;
  cursor?: number;
  end?: number;
  first: number;
}
let calls: WindowCall[] = [];

const POOL_META_PAYLOAD = {
  data: {
    pool: {
      id: POOL,
      feeTier: "500",
      tick: "200770",
      createdAtTimestamp: "1620250931",
      token0: { id: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", symbol: "USDC", decimals: "6" },
      token1: { id: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2", symbol: "WETH", decimals: "18" },
    },
  },
};

/** Hourly rows in CANONICAL orientation for [from, to]. */
function rowsBetween(from: number, to: number): RawHourData[] {
  const rows: RawHourData[] = [];
  for (let t = from, i = 0; t <= to; t += HOUR, i++) {
    const usdPerEth = 1900 + 60 * Math.sin(i / 40);
    const tick = Math.round(tickFromPrice(1 / usdPerEth, 6, 18));
    const close = priceFromTick(tick, 6, 18);
    rows.push({
      periodStartUnix: t,
      open: String(close * 0.999),
      high: String(close * 1.002),
      low: String(close * 0.998),
      close: String(close),
      tick: String(tick),
      volumeUSD: "15000000",
      tvlUSD: "180000000",
      liquidity: "22773065490833950336",
    });
  }
  return rows;
}

type Responder = (
  body: { query: string; variables: WindowCall },
  callIndex?: number,
  init?: RequestInit,
) => Response | Promise<Response>;

function stub(responder: Responder): void {
  calls = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (!String(url).includes("gateway.thegraph.com")) return realFetch(url, init);
    const body = JSON.parse(String(init?.body)) as { query: string; variables: WindowCall };
    calls.push(body.variables);
    return await responder(body, calls.length, init);
  }) as typeof fetch;
}

/** Serve rows from a fixed set, honouring whichever filter shape was asked for. */
function serveFrom(all: RawHourData[]): Responder {
  return (body, _callIndex, _init) => {
    if (!body.query.includes("poolHourDatas")) {
      return new Response(JSON.stringify(POOL_META_PAYLOAD), { status: 200 });
    }
    // Freshness preflight: newest row, descending.
    if (body.query.includes("NewestPoolHour")) {
      const newest = all[all.length - 1];
      return new Response(
        JSON.stringify({ data: { poolHourDatas: newest === undefined ? [] : [newest] } }),
        { status: 200 },
      );
    }
    const v = body.variables;
    const rows =
      v.wStart !== undefined
        ? all.filter(
            (r) => r.periodStartUnix >= (v.wStart as number) && r.periodStartUnix < (v.wEnd as number),
          )
        : all.filter(
            (r) => r.periodStartUnix > (v.cursor as number) && r.periodStartUnix < (v.end as number),
          );
    return new Response(JSON.stringify({ data: { poolHourDatas: rows.slice(0, v.first) } }), {
      status: 200,
    });
  };
}

console.log("Data layer offline checks — windowing, cache, route, pipeline");

// --------------------------------------------------------------------------
heading("W1. Time windows are planned and fetched with bounded concurrency");
{
  const gridEnd = END + HOUR; // exclusive: the end of the current hour
  const start = gridEnd - 365 * 24 * HOUR;
  const windows = planWindows(start, gridEnd);
  check("365 days splits into 13 windows of <= 30 days", windows.length === 13, `${windows.length} windows`);
  check("windows are contiguous and half-open", windows.every((w, i) => i === 0 || w.start === (windows[i - 1] as { end: number }).end));
  check("the windows tile the range exactly, with no +1 fudge",
    (windows[0] as { start: number }).start === start &&
      (windows[windows.length - 1] as { end: number }).end === gridEnd);
  check("total hours covered is exactly days*24, not days*24+1",
    windows.reduce((sum, w) => sum + (w.end - w.start) / HOUR, 0) === 365 * 24);
  check("no window can exceed the 1000-row cap (720 hours each)",
    windows.every((w) => (w.end - w.start) / HOUR <= 24 * 30));

  const all = rowsBetween(start, gridEnd - HOUR);
  let activeWindowRequests = 0;
  let maxActiveWindowRequests = 0;
  stub(async (body) => {
    if (!body.query.includes("poolHourDatas") || body.variables.wStart === undefined) {
      return serveFrom(all)(body, 0);
    }
    activeWindowRequests++;
    maxActiveWindowRequests = Math.max(maxActiveWindowRequests, activeWindowRequests);
    try {
      // Keep requests overlapping long enough to observe the worker limit.
      await new Promise((resolve) => setTimeout(resolve, 10));
      return serveFrom(all)(body, 0);
    } finally {
      activeWindowRequests--;
    }
  });
  const result = await fetchPoolHourData(POOL, start, gridEnd);
  check("one request per window — no cursor chaining", result.requests === 13 && result.windows === 13,
    `${result.requests} requests for ${result.windows} windows`);
  check("every request used the window filter, not a cursor",
    calls.every((c) => c.wStart !== undefined && c.cursor === undefined));
  check("exactly 8760 hours returned, merged and deduped", result.rows.length === 8760, `${result.rows.length} rows`);
  check("rows are sorted ascending with no duplicates",
    result.rows.every((r, i) => i === 0 || r.periodStartUnix > (result.rows[i - 1] as RawHourData).periodStartUnix));
  check("no overflow re-fetches were needed", result.overflowWindows === 0);
  check("no failed windows", result.failedWindows.length === 0);
  check("observed simultaneous window requests do not exceed the exported limit",
    maxActiveWindowRequests <= MAX_SUBGRAPH_WINDOW_CONCURRENCY,
    `${maxActiveWindowRequests} <= ${MAX_SUBGRAPH_WINDOW_CONCURRENCY}`);
  check("the worker pool retains useful parallelism rather than becoming serial",
    maxActiveWindowRequests > 1, `${maxActiveWindowRequests} concurrent requests observed`);
}

// --------------------------------------------------------------------------
heading("W1b. A transient timeout retries its own window and completes");
{
  const start = END + HOUR - 30 * 24 * HOUR;
  const all = rowsBetween(start, END);
  let attempts = 0;
  stub((body, _callIndex, init) => {
    if (!body.query.includes("poolHourDatas")) {
      return new Response(JSON.stringify(POOL_META_PAYLOAD), { status: 200 });
    }
    attempts++;
    if (attempts === 1) {
      // Behave like a hung upstream connection. gqlOnce must abort it at the
      // per-attempt timeout, then gql's retry may issue the same window again.
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        const onAbort = (): void => {
          const err = new Error("The operation was aborted");
          err.name = "AbortError";
          reject(err);
        };
        if (signal?.aborted === true) onAbort();
        else signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
    return serveFrom(all)(body, 0);
  });

  const result = await fetchPoolHourData(POOL, start, END + HOUR, { timeoutMs: 25 });
  check("a timed-out window was retried exactly once", attempts === 2, `${attempts} attempts`);
  check("the retry produced a complete window", result.rows.length === all.length,
    `${result.rows.length} vs ${all.length}`);
  check("a recovered transient timeout is not recorded as a failed window", result.failedWindows.length === 0);
}

// --------------------------------------------------------------------------
heading("W2. A window that comes back full is re-fetched by cursor");
{
  const start = END + HOUR - 60 * 24 * HOUR;
  const all = rowsBetween(start, END);
  // Force the first window to look truncated by answering it with 1000 rows.
  let firstWindowServed = false;
  stub((body) => {
    if (!body.query.includes("poolHourDatas")) {
      return new Response(JSON.stringify(POOL_META_PAYLOAD), { status: 200 });
    }
    const v = body.variables;
    if (v.wStart !== undefined && !firstWindowServed) {
      firstWindowServed = true;
      return new Response(JSON.stringify({ data: { poolHourDatas: all.slice(0, 1000) } }), { status: 200 });
    }
    return serveFrom(all)(body, 0);
  });

  const result = await fetchPoolHourData(POOL, start, END + HOUR);
  check("the full window triggered a cursor re-fetch", result.overflowWindows === 1, `${result.overflowWindows}`);
  check("cursor queries were issued for that window only",
    calls.some((c) => c.cursor !== undefined) && calls.filter((c) => c.cursor !== undefined).length <= 3,
    `${calls.filter((c) => c.cursor !== undefined).length} cursor requests`);
  check("result is still complete and deduped", result.rows.length === all.length, `${result.rows.length} vs ${all.length}`);
}

// --------------------------------------------------------------------------
heading("W3. A window that fails the window query is rescued by the cursor path");
{
  const gridEnd = END + HOUR;
  const start = gridEnd - 90 * 24 * HOUR;
  const all = rowsBetween(start, END);
  const brokenWindowStart = start + 30 * 24 * HOUR;

  // This window ALWAYS rejects the window-shaped query but answers cursor
  // queries normally — the exact scenario where escalating to a different
  // query shape saves the series (e.g. a filter argument name that the
  // deployed subgraph version does not accept).
  stub((body) => {
    if (!body.query.includes("poolHourDatas")) {
      return new Response(JSON.stringify(POOL_META_PAYLOAD), { status: 200 });
    }
    if (body.variables.wStart === brokenWindowStart) {
      return new Response(JSON.stringify({ errors: [{ message: "Unknown argument periodStartUnix_gte" }] }), { status: 200 });
    }
    return serveFrom(all)(body, 0);
  });

  const result = await fetchPoolHourData(POOL, start, gridEnd);
  check("the cursor path rescued the failing window", result.cursorRescues === 1, `${result.cursorRescues} rescues`);
  check("no window is left failed", result.failedWindows.length === 0);
  check("the series is complete — every hour present", result.rows.length === all.length,
    `${result.rows.length} vs ${all.length}`);
  check("the rescued hours are actually there",
    result.rows.some((r) => r.periodStartUnix >= brokenWindowStart && r.periodStartUnix < brokenWindowStart + 30 * 24 * HOUR));
}

heading("W4. Cursor truncation throws — it never returns a short window");
{
  const start = END + HOUR - 30 * 24 * HOUR;
  // Every window comes back full (forcing the cursor path) and every cursor
  // query returns the same page, so the cursor can never advance.
  const page = rowsBetween(start, start + 999 * HOUR);
  stub((body) => {
    if (!body.query.includes("poolHourDatas")) {
      return new Response(JSON.stringify(POOL_META_PAYLOAD), { status: 200 });
    }
    return new Response(JSON.stringify({ data: { poolHourDatas: page.slice(0, 1000) } }), { status: 200 });
  });

  const result = await fetchPoolHourData(POOL, start, END + HOUR);
  check("a non-advancing cursor aborts instead of looping forever", result.requests < 40,
    `${result.requests} requests`);
  check("the truncated window is REPORTED as failed, not returned short",
    result.failedWindows.length > 0, `${result.failedWindows.length} failed`);
  check("the failure carries a machine-readable code",
    result.failedWindows.every((f) => f.code === "INCOMPLETE_SERIES"),
    result.failedWindows[0]?.code ?? "none");
  check("the message names the filter the subgraph is ignoring",
    String(result.failedWindows[0]?.error).includes("periodStartUnix_gt"),
    String(result.failedWindows[0]?.error).slice(0, 100));
}

heading("W5. Windows that fail everything => INCOMPLETE_SERIES, never a holed series");
{
  const gridEnd = END + HOUR;
  const start = gridEnd - 365 * 24 * HOUR;
  const all = rowsBetween(start, END);
  // Three interior windows reject BOTH query shapes, permanently.
  const deadStarts = [
    start + 3 * 30 * 24 * HOUR,
    start + 4 * 30 * 24 * HOUR,
    start + 7 * 30 * 24 * HOUR,
  ];
  const isDead = (from: number | undefined): boolean =>
    from !== undefined && deadStarts.some((d) => from >= d && from < d + 30 * 24 * HOUR);

  stub((body) => {
    if (!body.query.includes("poolHourDatas")) {
      return new Response(JSON.stringify(POOL_META_PAYLOAD), { status: 200 });
    }
    const v = body.variables;
    if (isDead(v.wStart) || isDead(v.cursor === undefined ? undefined : v.cursor + 1)) {
      return new Response("window permanently unavailable", { status: 503 });
    }
    return serveFrom(all)(body, 0);
  });

  const raw = await fetchPoolHourData(POOL, start, gridEnd);
  check("all three windows are reported as failed", raw.failedWindows.length === 3,
    `${raw.failedWindows.length} failed`);
  check("the cursor escalation was attempted before giving up", raw.requests > raw.windows,
    `${raw.requests} requests for ${raw.windows} windows`);

  seriesCache.clear();
  let code = "";
  let message = "";
  try {
    await loadPoolSeries(POOL, { days: 365, refresh: true, allowFallback: false });
  } catch (err) {
    const e = err as DataLayerError;
    code = e.code;
    message = e.message;
  }
  check("the pipeline throws INCOMPLETE_SERIES rather than emitting a holed series",
    code === "INCOMPLETE_SERIES", code);
  check("the error names every missing range",
    deadStarts.every((d) => message.includes(String(d))), `${deadStarts.length} ranges expected`);
  check("the error states how much is missing and that the hole is interior",
    message.includes("2160 hour(s)") && message.includes("INTERIOR"),
    message.split("\n")[0]?.slice(0, 110));
  console.log(`   ${message.split("\n").slice(0, 2).join(" ").slice(0, 200)}`);
}

// --------------------------------------------------------------------------
heading("W6. With the fallback enabled, a hole still never reaches the caller");
{
  const gridEnd = END + HOUR;
  const start = gridEnd - 365 * 24 * HOUR;
  const all = rowsBetween(start, END);
  const deadStart = start + 5 * 30 * 24 * HOUR;
  const isDead = (from: number | undefined): boolean =>
    from !== undefined && from >= deadStart && from < deadStart + 30 * 24 * HOUR;

  /** Subgraph with one permanently dead window; GeckoTerminal answers or not. */
  const stubWithGecko = (geckoOk: boolean): void => {
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("geckoterminal")) {
        if (!geckoOk) return new Response("gecko down", { status: 503 });
        // Must clear the same coverage bar the subgraph path faces — see W7,
        // which covers the case where it does not.
        const list: number[][] = [];
        for (let t = END; t > END - 360 * 24 * HOUR; t -= HOUR) list.push([t, 5.2e-4, 5.3e-4, 5.1e-4, 5.23e-4, 1000]);
        return new Response(
          JSON.stringify({ data: { attributes: { ohlcv_list: list } }, meta: { base: { address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" } } }),
          { status: 200 },
        );
      }
      const body = JSON.parse(String(init?.body)) as { query: string; variables: WindowCall };
      if (!body.query.includes("poolHourDatas")) {
        return new Response(JSON.stringify(POOL_META_PAYLOAD), { status: 200 });
      }
      const v = body.variables;
      if (isDead(v.wStart) || isDead(v.cursor === undefined ? undefined : v.cursor + 1)) {
        return new Response("window permanently unavailable", { status: 503 });
      }
      return serveFrom(all)(body, 0);
    }) as typeof fetch;
  };

  // (a) fallback available => a COMPLETE series from the other source.
  stubWithGecko(true);
  seriesCache.clear();
  const served = await loadPoolSeries(POOL, { days: 365, refresh: true });
  const c0 = served.series.candles[0] as Candle;
  const cN = served.series.candles[served.series.candles.length - 1] as Candle;
  check("a hole hands over to the fallback rather than serving the gap",
    served.series.meta.source === "fallback", served.series.meta.source);
  check("the served series is complete under the grid convention",
    served.series.candles.length === (cN.t + HOUR - c0.t) / HOUR);
  check("the subgraph windows that failed stay inspectable in meta",
    served.series.meta.failedWindows.length === 1 &&
      served.series.meta.failedWindows[0]?.start === deadStart);
  check("the reason names the hole", String(served.diagnostics.fallbackReason).includes("missing from the interior"),
    String(served.diagnostics.fallbackReason).slice(0, 90));

  // (b) fallback unavailable => refuse outright.
  stubWithGecko(false);
  seriesCache.clear();
  let code = "";
  let message = "";
  try {
    await loadPoolSeries(POOL, { days: 365, refresh: true });
  } catch (err) {
    code = (err as DataLayerError).code;
    message = (err as DataLayerError).message;
  }
  check("with no complete source anywhere, the layer refuses", code === "INCOMPLETE_SERIES", code);
  check("the refusal names the missing range and the fallback cause",
    message.includes(String(deadStart)) && message.includes("GeckoTerminal fallback also failed"));
}

// --------------------------------------------------------------------------
heading("P1. Pipeline: a pool that starts mid-window is not back-filled");
{
  // 365 days requested, but the pool only has rows for the most recent 100.
  const dataStart = END + HOUR - 100 * 24 * HOUR; // exactly 2400 hours
  stub(serveFrom(rowsBetween(dataStart, END)));

  const { series } = await loadPoolSeries(POOL, { days: 365, refresh: true, allowFallback: false });
  const first = series.candles[0] as Candle;
  const last = series.candles[series.candles.length - 1] as Candle;
  const requestedStart = END + HOUR - 365 * 24 * HOUR;

  console.log(`   requested window began ${requestedStart}, first data at ${dataStart}, series begins ${first.t}`);
  check("series begins at the first REAL hour, not the requested start", first.t === dataStart,
    `${first.t} vs requested ${requestedStart}`);
  check("first candle is real, not synthetic", first.synthetic === false);
  check("no candle predates the first real hour", series.candles.every((c) => c.t >= dataStart));
  check("length obeys the half-open grid convention [first, last+1h)",
    series.candles.length === (last.t + HOUR - first.t) / HOUR,
    `${series.candles.length} === (${last.t} + 3600 - ${first.t}) / 3600`);
  check("length equals the covered span, NOT the full 8760 window",
    series.candles.length === 2400 && series.candles.length < 365 * 24,
    `${series.candles.length} candles (a back-filled series would be 8760)`);
  check("no synthetic hours were invented for a fully-covered range", series.meta.syntheticHours === 0,
    `${series.meta.realHours} real / ${series.meta.syntheticHours} synthetic`);
}

// --------------------------------------------------------------------------
heading("P2. Pipeline: orientation, caching and refresh");
{
  const start = END - 120 * 24 * HOUR;
  stub(serveFrom(rowsBetween(start, END)));

  const a = await loadPoolSeries(POOL, { days: 120, refresh: true, allowFallback: false });
  check("canonical source data is NOT flipped", a.series.meta.orientation.inverted === false);
  check("resolved by co-movement", a.series.meta.orientation.method === "correlation",
    `rho=${a.series.meta.orientation.correlation?.toFixed(6)}`);
  const last = a.series.candles[a.series.candles.length - 1] as Candle;
  check("price is recognisably ETH-priced", 1 / last.close > 100 && 1 / last.close < 100000,
    `${(1 / last.close).toFixed(2)} USD per ETH`);

  const cached = await loadPoolSeries(POOL, { days: 120 });
  check("second call is served from the in-memory cache", cached.diagnostics.cacheHit === true);
  const forced = await loadPoolSeries(POOL, { days: 120, refresh: true, allowFallback: false });
  check("refresh bypasses the cache", forced.diagnostics.cacheHit === false);
}

// --------------------------------------------------------------------------
heading("R1. Route: wire format, headers, errors");
{
  const call = (url: string, address: string): Promise<Response> =>
    GET(new Request(url), { params: Promise.resolve({ address }) });

  const r1 = await call("http://x/api/pool/nope", "not-an-address");
  const b1 = (await r1.json()) as { error: string; code: string };
  check("invalid address -> 400 BAD_REQUEST", r1.status === 400 && b1.code === "BAD_REQUEST");
  check("error body is {error, code} with no stack trace",
    "error" in b1 && "code" in b1 && !JSON.stringify(b1).includes("    at "));
  check("errors are never CDN-cached", r1.headers.get("cache-control") === "no-store, max-age=0");

  const r2 = await call("http://x/api/pool/x?days=abc", POOL);
  check("non-integer days -> 400", r2.status === 400);

  const fake: PoolSeries = {
    pool: {
      address: POOL,
      token0: { address: "0xa0b8", symbol: "USDC", decimals: 6 },
      token1: { address: "0xc02a", symbol: "WETH", decimals: 18 },
      feeTier: 500,
      tickSpacing: 10,
      createdAtTimestamp: 1620250931,
    },
    candles: [
      {
        t: END,
        open: 5.2e-4,
        high: 5.3e-4,
        low: 5.1e-4,
        close: 5.23e-4,
        tick: 200770,
        volumeUSD: 1e6,
        tvlUSD: 5e7,
        liquidity: 22773065490833950336n,
        synthetic: false,
      },
    ],
    meta: {
      source: "subgraph",
      orientation: {
        inverted: true,
        residual: 1e-5,
        correlation: -0.9999,
        movementSamples: 5000,
        samples: 500,
        confident: true,
        method: "correlation",
      },
      requestedDays: 365,
      realHours: 1,
      syntheticHours: 0,
      longestSyntheticRun: 0,
      failedWindows: [],
      repairedRows: 0,
      droppedRows: 0,
      subgraphLagHours: 0,
      fetchedAt: Date.now(),
    },
  };
  seriesCache.set(seriesKey(POOL, 365), fake);

  const r3 = await call("http://x/api/pool/x?days=365", POOL);
  const b3 = (await r3.json()) as { candles: Array<{ liquidity: unknown }>; meta: { orientation: { correlation: number; method: string } } };
  check("200 on cache hit", r3.status === 200);
  check("CDN cache header exactly as specified",
    r3.headers.get("cache-control") === "public, s-maxage=3600, stale-while-revalidate=86400",
    String(r3.headers.get("cache-control")));
  check("bigint liquidity serialised as a decimal string",
    typeof b3.candles[0]?.liquidity === "string" && b3.candles[0]?.liquidity === "22773065490833950336");
  check("bigint round-trips without precision loss",
    BigInt(b3.candles[0]?.liquidity as string) === 22773065490833950336n);
  check("new orientation fields reach the wire",
    b3.meta.orientation.correlation === -0.9999 && b3.meta.orientation.method === "correlation");
}

// --------------------------------------------------------------------------
heading("R2. Advice route: strict demo inputs and structured errors");
{
  const callAdvice = (url: string, address: string): Promise<Response> =>
    GET_ADVICE(new Request(url), { params: Promise.resolve({ address }) });
  const invalidDays = await callAdvice("http://x/api/advice/x?days=89", POOL);
  const invalidDaysBody = (await invalidDays.json()) as { error: string; code: string };
  check("advice route rejects days below the 90-day demo minimum",
    invalidDays.status === 400 && invalidDaysBody.code === "BAD_REQUEST");
  check("advice route errors keep the {error, code} body without a stack",
    "error" in invalidDaysBody &&
      "code" in invalidDaysBody &&
      !JSON.stringify(invalidDaysBody).includes("    at ") &&
      invalidDays.headers.get("cache-control") === "no-store, max-age=0");

  const nonIntegerDays = await callAdvice("http://x/api/advice/x?days=90.5", POOL);
  check("advice route rejects non-integer days", nonIntegerDays.status === 400);
}

// --------------------------------------------------------------------------
heading("S1. The Bearer credential cannot reach an error, a log line or a response");
{
  const key = "super-secret-key-abc123";
  process.env.THEGRAPH_API_KEY = key;

  // Capture everything the layer logs, so "no key in logs" is measured rather
  // than assumed. The retry, overflow, cursor-escalation and failed-window
  // paths all log, and all of them run below.
  const logged: string[] = [];
  const realWarn = console.warn;
  const realError = console.error;
  console.warn = (...args: unknown[]): void => { logged.push(args.map(String).join(" ")); };
  console.error = (...args: unknown[]): void => { logged.push(args.map(String).join(" ")); };

  // The credential now travels in a header, so that is what must not leak.
  const sentHeaders: string[] = [];

  const gridEnd = END + HOUR;
  const start = gridEnd - 60 * 24 * HOUR;
  calls = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (!String(url).includes("gateway.thegraph.com")) return realFetch(url, init);
    const headers = new Headers(init?.headers);
    sentHeaders.push(String(headers.get("authorization")));
    const body = JSON.parse(String(init?.body)) as { query: string; variables: WindowCall };
    calls.push(body.variables);
    if (!body.query.includes("poolHourDatas")) {
      return new Response(JSON.stringify(POOL_META_PAYLOAD), { status: 200 });
    }
    // Upstream echoes the credential back inside its own message — the branch
    // of scrubSecrets that is now doing the real work — and does so on a
    // retryable status, so the retry and escalation paths log as well.
    return new Response(
      `upstream rejected request Authorization: Bearer ${key} for ${String(url)}`,
      { status: 503 },
    );
  }) as typeof fetch;

  const result = await fetchPoolHourData(POOL, start, gridEnd, { deadlineAt: Date.now() + 4000 })
    .catch(() => null);
  const failureText = JSON.stringify(result?.failedWindows ?? []);

  // A THROWN error that embeds upstream text: INCOMPLETE_SERIES quotes each
  // failed window's message, and here every one of those echoed the key back.
  seriesCache.clear();
  let thrown = "";
  try {
    await loadPoolSeries(POOL, { days: 60, refresh: true, allowFallback: false });
  } catch (err) {
    thrown = err instanceof Error ? err.message : String(err);
  }

  console.warn = realWarn;
  console.error = realError;

  check("the credential travels in the Authorization header, not the URL",
    sentHeaders.every((h) => h === `Bearer ${key}`) &&
      calls.length > 0 &&
      !JSON.stringify(calls).includes(key),
    `${sentHeaders.length} requests, header = "Bearer ***"`);
  check("the endpoint URL contains no credential at all",
    !getSubgraphEndpoint().includes(key) &&
      getSubgraphEndpoint() === "https://gateway.thegraph.com/api/subgraphs/id/offline-test-subgraph",
    getSubgraphEndpoint());
  check("an error whose upstream body echoes the key back is scrubbed",
    thrown !== "" && !thrown.includes(key), thrown.slice(0, 110));
  check("the scrubbed error still shows *** where the key was",
    thrown.includes("***"), thrown.slice(0, 110));
  check("failedWindows entries carry no credential",
    !failureText.includes(key), `${(result?.failedWindows ?? []).length} entries checked`);
  check("no console.warn / console.error from the retry, escalation or failure paths leaked it",
    logged.length > 0 && logged.every((line) => !line.includes(key)),
    `${logged.length} log lines checked`);

  // REGRESSION GUARD: if the legacy key-in-URL construction is ever
  // reintroduced, scrubSecrets must still neutralise it.
  const legacy = `https://gateway.thegraph.com/api/${key}/subgraphs/id/abc`;
  check("regression guard: a legacy key-in-URL form is still redacted",
    scrubSecrets(legacy) === "https://gateway.thegraph.com/api/***/subgraphs/id/abc",
    scrubSecrets(legacy));
  check("scrubSecrets removes the key by value anywhere it appears",
    !scrubSecrets(`boom ${key} boom`).includes(key), scrubSecrets(`boom ${key} boom`));

  // Credential rejection must still be CONFIG_ERROR, not a maskable failure.
  seriesCache.clear();
  poolMetaCache.clear();
  orientationCache.clear();
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (!String(url).includes("gateway.thegraph.com")) return realFetch(url, init);
    void init;
    return new Response(
      JSON.stringify({ errors: [{ message: `auth error: bad bearer token ${key}` }] }),
      { status: 200 },
    );
  }) as typeof fetch;

  const res = await GET(new Request("http://x/api/pool/x?refresh=1&days=30"), {
    params: Promise.resolve({ address: POOL }),
  });
  const raw = await res.text();
  check("a rejected credential is still CONFIG_ERROR, not degraded data",
    (JSON.parse(raw) as { code: string }).code === "CONFIG_ERROR");
  check("the serialised route response carries no credential",
    !raw.includes(key), raw.slice(0, 110));

  process.env.THEGRAPH_API_KEY = "offline-test-key";
}

// --------------------------------------------------------------------------
heading("W7. A shorter fallback must not replace a longer partial subgraph result");
{
  const gridEnd = END + HOUR;
  const start = gridEnd - 365 * 24 * HOUR;
  const all = rowsBetween(start, END);
  const deadStart = start + 5 * 30 * 24 * HOUR; // one interior window dies

  /** Subgraph missing one window (335 days) vs a GeckoTerminal of `geckoHours`. */
  const stubWith = (geckoHours: number): void => {
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("geckoterminal")) {
        const list: number[][] = [];
        for (let t = END; t > END - geckoHours * HOUR; t -= HOUR) {
          list.push([t, 5.2e-4, 5.3e-4, 5.1e-4, 5.23e-4, 1000]);
        }
        return new Response(
          JSON.stringify({ data: { attributes: { ohlcv_list: list } }, meta: { base: { address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" } } }),
          { status: 200 },
        );
      }
      const body = JSON.parse(String(init?.body)) as { query: string; variables: WindowCall };
      if (!body.query.includes("poolHourDatas")) {
        return new Response(JSON.stringify(POOL_META_PAYLOAD), { status: 200 });
      }
      const v = body.variables;
      const from = v.wStart ?? (v.cursor === undefined ? undefined : v.cursor + 1);
      if (from !== undefined && from >= deadStart && from < deadStart + 30 * 24 * HOUR) {
        return new Response("window permanently unavailable", { status: 503 });
      }
      return serveFrom(all)(body, 0);
    }) as typeof fetch;
  };

  // 90 days of fallback vs ~335 days of partial subgraph => refuse.
  stubWith(90 * 24);
  seriesCache.clear();
  orientationCache.clear();
  let code = "";
  let message = "";
  try {
    await loadPoolSeries(POOL, { days: 365, refresh: true });
  } catch (err) {
    code = (err as DataLayerError).code;
    message = (err as DataLayerError).message;
  }
  check("a fallback shorter than the partial subgraph result is refused, not served",
    code === "INCOMPLETE_SERIES", code);
  check("the refusal explains it would be a strictly larger loss",
    message.includes("strictly larger shortfall") && message.includes("real hours"),
    message.split("\n").pop()?.slice(0, 150) ?? "");

  // A fallback that clears the bar is still allowed through.
  stubWith(360 * 24);
  seriesCache.clear();
  const ok = await loadPoolSeries(POOL, { days: 365, refresh: true });
  check("a fallback that covers at least as much is served normally",
    ok.series.meta.source === "fallback", ok.series.meta.source);
  check("orientation came from the LIVE partial rows, not the cache",
    ok.series.meta.orientation.samples > 0 && ok.series.meta.orientation.movementSamples > 0,
    `samples=${ok.series.meta.orientation.samples} method=${ok.series.meta.orientation.method} rho=${String(ok.series.meta.orientation.correlation)}`);
  check("that orientation is tick-calibrated and confident",
    ok.series.meta.orientation.confident === true && ok.series.meta.orientation.method === "correlation");
}

// --------------------------------------------------------------------------
heading("W8. A credential failure aborts the batch — it never becomes a failed window");
{
  const gridEnd = END + HOUR;
  const start = gridEnd - 365 * 24 * HOUR;
  const all = rowsBetween(start, END);
  const deadStart = start + 6 * 30 * 24 * HOUR;

  // One window answers with the gateway's quota/auth error — the realistic
  // shape, since quota can run out on the 13th hourly request rather than on the
  // single pool-metadata lookup that precedes it.
  stub((body) => {
    if (!body.query.includes("poolHourDatas")) {
      return new Response(JSON.stringify(POOL_META_PAYLOAD), { status: 200 });
    }
    const v = body.variables;
    const from = v.wStart ?? (v.cursor === undefined ? undefined : v.cursor + 1);
    if (from !== undefined && from >= deadStart && from < deadStart + 30 * 24 * HOUR) {
      return new Response(
        JSON.stringify({ errors: [{ message: "payment required: free quota exhausted" }] }),
        { status: 200 },
      );
    }
    return serveFrom(all)(body, 0);
  });

  let code = "";
  let message = "";
  try {
    await fetchPoolHourData(POOL, start, gridEnd);
    check("a credential failure propagates out of the batch", false, "did not throw");
  } catch (err) {
    code = (err as DataLayerError).code;
    message = (err as DataLayerError).message;
  }
  check("a credential failure propagates as CONFIG_ERROR", code === "CONFIG_ERROR", code);
  check("it is not laundered into a window failure", message.includes("rejected the API key"),
    message.slice(0, 90));
  check("no amplification: deterministic config failure stops the bounded queue before rescue",
    calls.length <= 6 + MAX_SUBGRAPH_WINDOW_CONCURRENCY,
    `${calls.length} requests issued (limit ${MAX_SUBGRAPH_WINDOW_CONCURRENCY})`);

  // And end to end: the route must show a dead key, not degraded data.
  seriesCache.clear();
  poolMetaCache.clear();
  orientationCache.clear();
  let pipelineCode = "";
  try {
    await loadPoolSeries(POOL, { days: 365, refresh: true });
  } catch (err) {
    pipelineCode = (err as DataLayerError).code;
  }
  check("the pipeline surfaces CONFIG_ERROR rather than falling back to GeckoTerminal",
    pipelineCode === "CONFIG_ERROR", pipelineCode);
}

// --------------------------------------------------------------------------
heading("W9. A slow subgraph still reaches the cursor escalation inside the budget");
{
  const start = END + HOUR - 30 * 24 * HOUR;
  const all = rowsBetween(start, END);

  // The window query hangs forever; the cursor query answers instantly. With a
  // fixed per-attempt timeout the two window attempts alone would outlive the
  // whole budget and the escalation would be unreachable — the point of
  // dividing the remaining budget across the chain.
  calls = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (!String(url).includes("gateway.thegraph.com")) return realFetch(url, init);
    const body = JSON.parse(String(init?.body)) as { query: string; variables: WindowCall };
    calls.push(body.variables);
    if (!body.query.includes("poolHourDatas")) {
      return new Response(JSON.stringify(POOL_META_PAYLOAD), { status: 200 });
    }
    if (body.variables.wStart !== undefined) {
      // A request that never answers, cancellable only by its abort signal —
      // which is what a per-attempt timeout actually does to a slow subgraph.
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        const onAbort = (): void => {
          const err = new Error("The operation was aborted");
          err.name = "AbortError";
          reject(err);
        };
        if (signal?.aborted === true) onAbort();
        else signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
    return serveFrom(all)(body, 0);
  }) as typeof fetch;

  const budgetMs = 6_000;
  const began = Date.now();
  const result = await fetchPoolHourData(POOL, start, END + HOUR, {
    deadlineAt: began + budgetMs,
  });
  const elapsed = Date.now() - began;

  console.log(`   budget ${budgetMs}ms, elapsed ${elapsed}ms, ${result.requests} attempts`);
  check("the cursor escalation is actually reached, not starved by the first link",
    result.cursorRescues === 1, `${result.cursorRescues} rescues`);
  check("the window is rescued rather than failed", result.failedWindows.length === 0);
  check("the series is complete despite the hanging window query",
    result.rows.length === all.length, `${result.rows.length} vs ${all.length}`);
  check("the chain finished near the budget, not at 2x the per-request timeout",
    elapsed < 2 * budgetMs, `${elapsed}ms with a ${budgetMs}ms budget`);
}

// --------------------------------------------------------------------------
heading("F1. A stale subgraph throws STALE_SUBGRAPH and is NOT rescued by the fallback");
{
  const gridEnd = END + HOUR;
  const start = gridEnd - 365 * 24 * HOUR;
  // Newest indexed hour is 90 days old; everything else is healthy and complete.
  const staleEnd = END - 90 * 24 * HOUR;
  const all = rowsBetween(start, staleEnd);

  let geckoCalls = 0;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    if (u.includes("geckoterminal")) {
      // A perfectly healthy, current fallback — which must NOT be used.
      geckoCalls++;
      const list: number[][] = [];
      for (let t = END; t > END - 360 * 24 * HOUR; t -= HOUR) list.push([t, 5.2e-4, 5.3e-4, 5.1e-4, 5.23e-4, 1000]);
      return new Response(
        JSON.stringify({ data: { attributes: { ohlcv_list: list } }, meta: { base: { address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" } } }),
        { status: 200 },
      );
    }
    if (!u.includes("gateway.thegraph.com")) return realFetch(url, init);
    const body = JSON.parse(String(init?.body)) as { query: string; variables: WindowCall };
    return serveFrom(all)(body, 0);
  }) as typeof fetch;

  seriesCache.clear();
  poolMetaCache.clear();
  orientationCache.clear();
  let code = "";
  let message = "";
  try {
    await loadPoolSeries(POOL, { days: 365, refresh: true }); // fallback ENABLED
  } catch (err) {
    code = (err as DataLayerError).code;
    message = (err as DataLayerError).message;
  }

  check("a 90-day-stale subgraph throws STALE_SUBGRAPH", code === "STALE_SUBGRAPH", code);
  check("the error names the lag in hours and in days",
    /\b2\d{3}(\.\d)? hours behind/.test(message) && message.includes("days)"),
    message.slice(0, 100));
  check("the error names the newest indexed timestamp",
    message.includes(String(staleEnd)), `expected ${staleEnd}`);
  check("the fallback is NOT consulted, even though it is healthy and current",
    geckoCalls === 0, `${geckoCalls} GeckoTerminal calls`);
  check("it explains why staleness cannot be served",
    message.includes("nothing downstream would throw"));
}

// --------------------------------------------------------------------------
heading("F2. A fresh subgraph passes the preflight and reports its lag");
{
  const gridEnd = END + HOUR;
  const start = gridEnd - 60 * 24 * HOUR;
  const all = rowsBetween(start, END); // newest row is the current hour
  stub(serveFrom(all));
  seriesCache.clear();
  const { series } = await loadPoolSeries(POOL, { days: 60, refresh: true, allowFallback: false });
  check("a current subgraph passes the preflight", series.meta.source === "subgraph");
  check("the measured lag is small and surfaced in meta",
    series.meta.subgraphLagHours >= 0 && series.meta.subgraphLagHours <= 1,
    `${series.meta.subgraphLagHours}h`);
}

// --------------------------------------------------------------------------
heading("F3. A pool with no hourly data skips the 13-window fetch entirely");
{
  const gridEnd = END + HOUR;
  const start = gridEnd - 365 * 24 * HOUR;
  stub(serveFrom([])); // preflight returns nothing
  seriesCache.clear();
  let code = "";
  try {
    await loadPoolSeries(POOL, { days: 365, refresh: true, allowFallback: false });
  } catch (err) {
    code = (err as DataLayerError).code;
  }
  const hourQueries = calls.filter((c) => c.wStart !== undefined).length;
  check("no window queries are issued when the preflight proves there is no data",
    hourQueries === 0, `${hourQueries} window queries`);
  check("it reports INSUFFICIENT_DATA rather than pretending", code === "INSUFFICIENT_DATA", code);
  void start;
}

// --------------------------------------------------------------------------
heading("C1. LRU + TTL cache");
{
  const lru = new LruTtlCache<string>(3, 50);
  lru.set("a", "1");
  lru.set("b", "2");
  lru.set("c", "3");
  lru.get("a");
  lru.set("d", "4");
  check("evicts the least recently used entry", lru.get("b") === undefined && lru.get("a") === "1");
  check("cap enforced", lru.stats().size === 3 && lru.stats().evictions === 1);
  await new Promise((r) => setTimeout(r, 60));
  check("entries expire after the TTL", lru.get("a") === undefined);
  check("getStale still returns the value after expiry AND after an expired get()",
    lru.getStale("a") === "1", "load-bearing: the fallback's only orientation signal");
}

globalThis.fetch = realFetch;

heading("Result");
if (failures === 0) {
  console.log("  ALL OFFLINE CHECKS PASSED");
} else {
  console.log(`  ${failures} OFFLINE CHECK(S) FAILED`);
  process.exitCode = 1;
}
