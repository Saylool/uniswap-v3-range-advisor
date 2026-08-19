/**
 * Uniswap v3 subgraph client (The Graph decentralised network).
 *
 * Plain `fetch` with a typed wrapper — a GraphQL client library would buy us
 * nothing here and adds bundle weight to a serverless route.
 *
 * SECURITY: the API key is sent as an `Authorization: Bearer` header, never in
 * the URL. A secret in a URL sits in the most leak-prone place available — it
 * lands in access logs, error strings, and anything that echoes a request URL —
 * whereas a header has to be deliberately serialised to escape. It must still
 * never appear in a response body, a thrown error message, or a log line, which
 * is what `scrubSecrets()` (applied in the DataLayerError constructor) enforces.
 */

import { TICK_SPACING, type PoolMeta } from "./types";

export type DataErrorCode =
  | "BAD_REQUEST"
  | "CONFIG_ERROR"
  | "POOL_NOT_FOUND"
  | "SUBGRAPH_ERROR"
  | "SCHEMA_MISMATCH"
  | "STALE_SUBGRAPH"
  | "SUBGRAPH_TIMEOUT"
  | "ORIENTATION_UNCERTAIN"
  | "PRICE_LEVEL_MISMATCH"
  | "INSUFFICIENT_DATA"
  | "INCOMPLETE_SERIES"
  | "FALLBACK_ERROR"
  | "INTERNAL";

/**
 * Remove anything secret from a string bound for a response body or a log.
 *
 * The API key currently lives only in a Bearer header. It can still reach a
 * message if an upstream service echoes that header or request dump back at
 * us. The legacy URL-path pattern remains as defence in depth in case that
 * construction is ever reintroduced. This runs inside the DataLayerError
 * constructor, so no error in this layer can carry the key regardless of who
 * built its message.
 */
export function scrubSecrets(text: string): string {
  // DEFENCE IN DEPTH — DO NOT DELETE AS DEAD CODE. Under the current gateway
  // format the key is a Bearer header and never appears in the URL, so this
  // branch matches nothing today. It stays as a regression guard in case the
  // path-based form is ever reintroduced, and because an upstream error can
  // echo a URL we did not construct.
  let out = text.replace(/\/api\/[^/\s]+\/subgraphs/g, "/api/***/subgraphs");

  // This branch does the real work now: an upstream error, a proxy, or a
  // logged request dump can still echo the credential back inside a message.
  const key = (process.env.THEGRAPH_API_KEY ?? "").trim();
  // The length guard stops an empty or trivially short value from turning the
  // whole message into asterisks.
  if (key.length >= 8) out = out.split(key).join("***");
  return out;
}

/** Base error for the whole data layer. Carries a stable machine-readable code. */
export class DataLayerError extends Error {
  readonly code: DataErrorCode;
  readonly status: number;
  /** Whether re-issuing the identical request could plausibly succeed. */
  readonly retryable: boolean;

  constructor(code: DataErrorCode, message: string, status = 502, retryable = false) {
    super(scrubSecrets(message));
    this.name = "DataLayerError";
    this.code = code;
    this.status = status;
    this.retryable = retryable;
  }
}

export const SUBGRAPH_TIMEOUT_MS = 10_000;
/**
 * Wall-clock ceiling for the whole subgraph phase.
 *
 * Hour data is fetched as bounded-concurrent time windows (see
 * fetchPoolHourData), avoiding both a long cursor chain and an unbounded
 * gateway burst. A longer ceiling would therefore only delay the handover to
 * the fallback without ever rescuing a slow subgraph, which on a short
 * serverless budget is the worst trade: it burns the budget and still shows
 * nothing.
 *
 * SIZED FROM MEASUREMENT, not from a guess. Against the live gateway a single
 * 30-day window takes ~1.6-2.1s. The previous all-at-once 13-window burst
 * was faster when healthy but caused upstream timeouts for active ETH/USDC.
 * A 25s budget gives the bounded worker queue time to clear healthy windows
 * while still reserving room for cursor escalation and staying under a
 * configured serverless maxDuration.
 */
export const SUBGRAPH_PHASE_BUDGET_MS = 25_000;

/**
 * Window size for the bounded-parallel fetch. 30 days = 720 hourly rows,
 * comfortably under the 1000-row response cap with room for duplicate/odd rows.
 */
export const WINDOW_DAYS = 30;
/**
 * Maximum simultaneous hourly-window GraphQL requests for one pool load.
 *
 * A 365-day request has 13 independent windows. Sending all 13 at once caused
 * live gateway queueing/timeouts for active ETH/USDC even though the same
 * query shape succeeds for quieter pools. Three keeps a small amount of
 * parallelism while avoiding that self-inflicted burst; at observed ~2s
 * window latency it still fits comfortably inside SUBGRAPH_PHASE_BUDGET_MS.
 * This cap also applies to retry and cursor-rescue work, so a failure cannot
 * turn into a second unbounded request burst.
 */
export const MAX_SUBGRAPH_WINDOW_CONCURRENCY = 3;
const MAX_PAGES = 20;
const PAGE_SIZE = 1000;
const HOUR = 3600;

// --------------------------------------------------------------------------
// Configuration
// --------------------------------------------------------------------------

/**
 * Fail loudly when configuration is missing.
 *
 * We log at module load (so a misconfigured deployment screams in the very
 * first cold-start log line) but only *throw* at request time. Throwing at
 * import time would take down `next build` on machines where the env is
 * injected at runtime only, which trades a loud failure for a confusing one.
 */
const MISSING_ENV_AT_LOAD: string[] = ["THEGRAPH_API_KEY", "UNISWAP_V3_SUBGRAPH_ID"].filter(
  (name) => (process.env[name] ?? "").trim() === "",
);
if (MISSING_ENV_AT_LOAD.length > 0) {
  console.error(
    `[datalayer] FATAL CONFIG: missing required environment variable(s): ${MISSING_ENV_AT_LOAD.join(
      ", ",
    )}. Copy .env.example to .env.local and fill them in. Every /api/pool request will fail until this is fixed.`,
  );
}

/**
 * Gateway query URL. Contains NO credential.
 *
 * The Graph Explorer now issues URLs of the form
 * `https://gateway.thegraph.com/api/subgraphs/id/{ID}` with authentication via
 * an Authorization header. The older `/api/{KEY}/subgraphs/id/{ID}` form may
 * still work for backward compatibility, but it is not what the gateway
 * advertises and it puts the key somewhere it can leak by accident.
 *
 * Both env vars remain required: the ID for the URL, the key for the header.
 */
export function getSubgraphEndpoint(): string {
  const id = (process.env.UNISWAP_V3_SUBGRAPH_ID ?? "").trim();
  requireApiKey(); // both are needed for a request to succeed; fail on either
  if (id === "") {
    throw new DataLayerError(
      "CONFIG_ERROR",
      "UNISWAP_V3_SUBGRAPH_ID is not set. Copy the trailing segment of the query URL shown in The Graph Explorer into .env.local. See .env.example.",
      500,
    );
  }
  return `https://gateway.thegraph.com/api/subgraphs/id/${id}`;
}

function requireApiKey(): string {
  const key = (process.env.THEGRAPH_API_KEY ?? "").trim();
  if (key === "") {
    throw new DataLayerError(
      "CONFIG_ERROR",
      "THEGRAPH_API_KEY is not set. See .env.example.",
      500,
    );
  }
  return key;
}

/**
 * Bearer credential for the gateway.
 *
 * Kept in a header rather than the URL so it never reaches an access log, a
 * referrer, or an error string built from a request URL.
 */
export function getAuthHeaders(): Record<string, string> {
  return { authorization: `Bearer ${requireApiKey()}` };
}

/**
 * Strip a key out of an endpoint string before it can be logged.
 *
 * Under the current gateway format the URL carries no credential, so this is a
 * no-op — retained deliberately (not dead code) as a regression guard against
 * the path-based form being reintroduced. `scrubSecrets` is the real defence.
 */
export function redactEndpoint(endpoint: string): string {
  return endpoint.replace(/\/api\/[^/]+\/subgraphs/, "/api/***/subgraphs");
}

// --------------------------------------------------------------------------
// Typed GraphQL transport
// --------------------------------------------------------------------------

interface GraphQLResponse<T> {
  data?: T;
  errors?: Array<{ message: string }>;
}

interface GqlOptions {
  timeoutMs?: number;
  attempts?: number;
  signal?: AbortSignal;
  /**
   * Absolute deadline (epoch ms) for the whole subgraph phase.
   *
   * Without it, a slow-but-alive subgraph spends the entire phase budget on
   * the FIRST link of the chain: two 10s attempts overrun a 15s budget before
   * the rescue pass or the cursor escalation is ever reached, making that
   * escalation unreachable exactly when it might help. Each attempt therefore
   * takes at most half of what remains, so the budget divides across the chain
   * instead of being consumed by its first link.
   */
  deadlineAt?: number;
}

/** Floor for a single attempt; below this a request cannot realistically succeed. */
const MIN_ATTEMPT_TIMEOUT_MS = 1_500;
/** Share of the phase budget held back so the cursor escalation can still run. */
const ESCALATION_RESERVE_FRACTION = 0.4;
const ESCALATION_RESERVE_MAX_MS = 5_000;

/** How long this attempt may take, given the phase deadline. */
function attemptTimeout(timeoutMs: number, deadlineAt: number | undefined): number {
  if (deadlineAt === undefined) return timeoutMs;
  const remaining = deadlineAt - Date.now();
  return Math.max(MIN_ATTEMPT_TIMEOUT_MS, Math.min(timeoutMs, remaining / 2));
}

/**
 * POST a GraphQL document and return `data`, typed by the caller.
 *
 * Retries only transient conditions (network error, 429, 5xx). A GraphQL-level
 * error is deterministic — retrying it just burns the request budget.
 */
export async function gql<T>(
  query: string,
  variables: Record<string, unknown>,
  options: GqlOptions = {},
): Promise<T> {
  const endpoint = getSubgraphEndpoint();
  const timeoutMs = options.timeoutMs ?? SUBGRAPH_TIMEOUT_MS;
  const attempts = options.attempts ?? 2;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    // Never START an attempt that cannot fit. Without this the MIN floor below
    // overshoots the deadline, and the overshoot is taken out of whatever step
    // comes next in the escalation chain.
    if (
      options.deadlineAt !== undefined &&
      options.deadlineAt - Date.now() < MIN_ATTEMPT_TIMEOUT_MS
    ) {
      throw new DataLayerError(
        "SUBGRAPH_TIMEOUT",
        `Subgraph budget exhausted before attempt ${attempt} (less than ${MIN_ATTEMPT_TIMEOUT_MS}ms left).`,
        504,
      );
    }
    try {
      return await gqlOnce<T>(
        endpoint,
        query,
        variables,
        attemptTimeout(timeoutMs, options.deadlineAt),
        options.signal,
      );
    } catch (err) {
      const error =
        err instanceof DataLayerError
          ? err
          : new DataLayerError(
              "SUBGRAPH_ERROR",
              `Subgraph request failed: ${err instanceof Error ? err.message : String(err)}`,
              502,
              true, // an unclassified transport failure is worth one more try
            );
      if (!error.retryable || attempt === attempts) throw error;
      // Linear backoff, so the total stays predictable inside a route budget.
      await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
    }
  }

  // Unreachable: the final attempt either returns or throws.
  throw new DataLayerError("SUBGRAPH_ERROR", "Subgraph request failed.");
}

async function gqlOnce<T>(
  endpoint: string,
  query: string,
  variables: Record<string, unknown>,
  timeoutMs: number,
  outerSignal: AbortSignal | undefined,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onOuterAbort = (): void => controller.abort();
  outerSignal?.addEventListener("abort", onOuterAbort);

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        ...getAuthHeaders(),
      },
      body: JSON.stringify({ query, variables }),
      signal: controller.signal,
      // The CDN response cache is our caching layer; Next would not cache a
      // POST in its Data Cache anyway.
      cache: "no-store",
    });

    if (!res.ok) {
      const body = (await res.text().catch(() => "")).slice(0, 300);
      // 401/403 is a credential problem, not a transient upstream one. Report
      // it as CONFIG_ERROR so it fails loudly instead of being quietly masked
      // by the fallback — a revoked key must not look like a healthy app
      // serving degraded data.
      if (res.status === 401 || res.status === 403) {
        throw new DataLayerError(
          "CONFIG_ERROR",
          `Subgraph rejected the API key (HTTP ${res.status}). Check THEGRAPH_API_KEY.${body ? ` Upstream said: ${body}` : ""}`,
          500,
        );
      }
      throw new DataLayerError(
        "SUBGRAPH_ERROR",
        `Subgraph HTTP ${res.status} from ${redactEndpoint(endpoint)}${body ? `: ${body}` : ""}`,
        502,
        res.status === 429 || res.status >= 500,
      );
    }

    const json = (await res.json()) as GraphQLResponse<T>;
    // A GraphQL-level error is deterministic — retrying it only burns budget.
    if (json.errors && json.errors.length > 0) {
      const combined = json.errors.map((e) => e.message).join("; ");
      // The gateway reports a bad/expired key as a GraphQL error with HTTP 200,
      // so the credential case has to be recognised here too, for the same
      // reason as the 401/403 branch above.
      /*
       * A missing FIELD is fatal for the whole batch, and distinct from a
       * missing ARGUMENT.
       *
       * The cursor escalation exists because the two query shapes differ in
       * their FILTER ARGUMENTS (`_gte/_lt` vs `_gt/_lt`), so an unknown
       * argument really can be rescued by retrying the other shape. Both
       * queries select the SAME FIELDS, so an unknown field cannot be — and
       * the error is deterministic and identical for every window. Escalating
       * it would fire two more requests per window for a guaranteed failure.
       */
      if (/has no field|Unknown field|Cannot query field/i.test(combined)) {
        throw new DataLayerError(
          "SCHEMA_MISMATCH",
          `Subgraph schema does not match this client: ${combined}. ` +
            `The configured subgraph indexes different entities than this layer requires — check UNISWAP_V3_SUBGRAPH_ID points at the full Uniswap v3 subgraph.`,
          502,
        );
      }
      if (/auth error|api key|unauthorized|not authori[sz]ed|payment required/i.test(combined)) {
        throw new DataLayerError(
          "CONFIG_ERROR",
          `Subgraph rejected the API key: ${combined}. Check THEGRAPH_API_KEY and that the key has the Uniswap v3 subgraph enabled.`,
          500,
        );
      }
      throw new DataLayerError("SUBGRAPH_ERROR", `Subgraph returned errors: ${combined}`);
    }
    if (json.data === undefined) {
      throw new DataLayerError("SUBGRAPH_ERROR", "Subgraph response contained no data field.");
    }
    return json.data;
  } catch (err) {
    if (err instanceof DataLayerError) throw err;
    if (err instanceof Error && err.name === "AbortError") {
      // An abort from the caller is not a per-request timeout. Distinguish the
      // overall-budget timeout (fall back) from the client hanging up (give up).
      if (outerSignal?.aborted === true) {
        const reason: unknown = outerSignal.reason;
        const budgetExceeded = reason instanceof Error && reason.name === "TimeoutError";
        throw new DataLayerError(
          budgetExceeded ? "SUBGRAPH_TIMEOUT" : "SUBGRAPH_ERROR",
          budgetExceeded
            ? `Subgraph phase exceeded its overall ${SUBGRAPH_PHASE_BUDGET_MS}ms budget.`
            : "Request aborted by the client.",
          budgetExceeded ? 504 : 499,
        );
      }
      throw new DataLayerError(
        "SUBGRAPH_TIMEOUT",
        `Subgraph request timed out after ${timeoutMs}ms.`,
        504,
        true,
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
    outerSignal?.removeEventListener("abort", onOuterAbort);
  }
}

// --------------------------------------------------------------------------
// Queries
// --------------------------------------------------------------------------

// NOTE: `feesUSD` is deliberately absent from every selection set in this file.
// It is computed inconsistently across subgraph versions and must not be
// trusted. Fees are derived downstream as volumeUSD * (feeTier / 1e6).

const POOL_QUERY = `
  query Pool($id: ID!) {
    pool(id: $id) {
      id
      feeTier
      tick
      createdAtTimestamp
      token0 { id symbol decimals }
      token1 { id symbol decimals }
    }
  }
`;

/**
 * Primary fetch shape: one bounded time window, half-open [wStart, wEnd).
 *
 * The requested range is known up front, so the windows are independent. A
 * small worker pool safely keeps several in flight without the latency and
 * request-burst risks of either a fully chained cursor fetch or 13 uncontrolled
 * simultaneous queries.
 */
const HOUR_DATA_WINDOW_QUERY = `
  query PoolHoursWindow($pool: String!, $wStart: Int!, $wEnd: Int!, $first: Int!) {
    poolHourDatas(
      first: $first
      orderBy: periodStartUnix
      orderDirection: asc
      where: { pool: $pool, periodStartUnix_gte: $wStart, periodStartUnix_lt: $wEnd }
    ) {
      periodStartUnix
      open
      high
      low
      close
      tick
      volumeUSD
      tvlUSD
      liquidity
    }
  }
`;

/**
 * Intra-window overflow path: cursor pagination on periodStartUnix.
 *
 * A 30-day window holds 720 hourly rows, so it should never reach the 1000-row
 * cap — but "should never" is not "cannot", and a window that comes back
 * exactly full may have been truncated. Only then do we re-fetch that one
 * window by cursor.
 *
 * `skip` is capped and degrades badly on this subgraph once the offset grows,
 * so paging uses a strictly increasing cursor instead. `periodStartUnix` is
 * unique per (pool, hour), which makes it a safe cursor: no ties to break.
 */
const HOUR_DATA_CURSOR_QUERY = `
  query PoolHoursCursor($pool: String!, $cursor: Int!, $end: Int!, $first: Int!) {
    poolHourDatas(
      first: $first
      orderBy: periodStartUnix
      orderDirection: asc
      where: { pool: $pool, periodStartUnix_gt: $cursor, periodStartUnix_lt: $end }
    ) {
      periodStartUnix
      open
      high
      low
      close
      tick
      volumeUSD
      tvlUSD
      liquidity
    }
  }
`;

/**
 * Freshness preflight: the single most recent indexed hour for a pool.
 *
 * A subgraph can exist, expose every field, resolve our pools — and be months
 * behind. Nothing would throw: we would compute volatility from stale data and
 * hand out confident advice about a market that has since moved. This is the
 * cheapest possible check for that, and it doubles as "does this pool have any
 * hourly data at all", which saves a 13-window fetch when the answer is no.
 */
const NEWEST_HOUR_QUERY = `
  query NewestPoolHour($pool: String!) {
    poolHourDatas(
      first: 1
      orderBy: periodStartUnix
      orderDirection: desc
      where: { pool: $pool }
    ) {
      periodStartUnix
      open
      high
      low
      close
      tick
      volumeUSD
      tvlUSD
      liquidity
    }
  }
`;

interface RawToken {
  id: string;
  symbol: string;
  decimals: string;
}

interface RawPool {
  id: string;
  feeTier: string;
  tick: string | null;
  createdAtTimestamp: string;
  token0: RawToken;
  token1: RawToken;
}

/** A `PoolHourData` row exactly as the subgraph returns it — untrusted orientation. */
export interface RawHourData {
  periodStartUnix: number;
  open: string;
  high: string;
  low: string;
  close: string;
  tick: string | null;
  volumeUSD: string;
  tvlUSD: string;
  /**
   * Active in-range liquidity at the *end* of the hour — a point sample, not
   * an hourly average. Later stages must document this as a methodology
   * caveat when using it to size fee share. TODO(step-2): weight accordingly.
   */
  liquidity: string;
}

export interface PoolMetaResult {
  meta: PoolMeta;
  /** Current pool tick, when the subgraph reports one. Useful as a price reference. */
  currentTick: number | null;
}

export async function fetchPoolMeta(
  address: string,
  options: GqlOptions = {},
): Promise<PoolMetaResult | null> {
  const data = await gql<{ pool: RawPool | null }>(POOL_QUERY, { id: address }, options);
  if (data.pool === null) return null;

  const p = data.pool;
  const feeTier = Number(p.feeTier);
  const tickSpacing = TICK_SPACING[feeTier];
  if (tickSpacing === undefined) {
    throw new DataLayerError(
      "SUBGRAPH_ERROR",
      `Pool ${address} reports an unknown fee tier (${p.feeTier}). Expected one of ${Object.keys(
        TICK_SPACING,
      ).join(", ")}.`,
    );
  }

  const meta: PoolMeta = {
    address: p.id.toLowerCase(),
    token0: {
      address: p.token0.id.toLowerCase(),
      symbol: p.token0.symbol,
      decimals: Number(p.token0.decimals),
    },
    token1: {
      address: p.token1.id.toLowerCase(),
      symbol: p.token1.symbol,
      decimals: Number(p.token1.decimals),
    },
    feeTier,
    tickSpacing,
    createdAtTimestamp: Number(p.createdAtTimestamp),
  };

  if (!Number.isFinite(meta.token0.decimals) || !Number.isFinite(meta.token1.decimals)) {
    throw new DataLayerError("SUBGRAPH_ERROR", `Pool ${address} returned non-numeric decimals.`);
  }

  return { meta, currentTick: p.tick === null ? null : Number(p.tick) };
}

/** Newest indexed hour, or null when the pool has no hourly data at all. */
export async function fetchNewestHour(
  address: string,
  options: GqlOptions = {},
): Promise<RawHourData | null> {
  const data = await gql<{ poolHourDatas: RawHourData[] }>(
    NEWEST_HOUR_QUERY,
    { pool: address },
    options,
  );
  return data.poolHourDatas[0] ?? null;
}

export interface HourDataWindowFailure {
  start: number;
  end: number;
  /** Machine-readable cause, so callers never have to parse prose. */
  code: DataErrorCode;
  error: string;
}

export interface HourDataPage {
  rows: RawHourData[];
  /** GraphQL requests ATTEMPTED, including retries, overflow and rescue paths. */
  requests: number;
  /** Number of time windows the range was split into. */
  windows: number;
  /** Windows that came back full and were re-fetched by cursor. */
  overflowWindows: number;
  /** Windows that failed the window query and were rescued by the cursor path. */
  cursorRescues: number;
  /** Windows that failed even after their own retries. Their hours are missing. */
  failedWindows: HourDataWindowFailure[];
}

/**
 * Split the half-open range [startTs, endExclusive) into windows of at most
 * WINDOW_DAYS, each itself half-open. See the GRID CONVENTION note in types.ts:
 * no endpoint-inclusion term appears anywhere, so hour counts never drift by
 * one between two ranges that each look right in isolation.
 */
export function planWindows(
  startTs: number,
  endExclusive: number,
): Array<{ start: number; end: number }> {
  const size = WINDOW_DAYS * 24 * HOUR;
  const windows: Array<{ start: number; end: number }> = [];
  for (let start = startTs; start < endExclusive; start += size) {
    windows.push({ start, end: Math.min(start + size, endExclusive) });
  }
  return windows;
}

/**
 * Run independent window operations with a small, fixed worker pool.
 *
 * We deliberately collect rejections rather than letting one transient window
 * reject the whole batch: that window still gets its own retry and cursor
 * escalation below. `shouldStop` is for the opposite case — a deterministic
 * batch-fatal error or expired phase budget — where starting another request
 * would only amplify a known failure.
 */
async function runWindowQueue<T>(
  items: ReadonlyArray<{ start: number; end: number }>,
  work: (item: { start: number; end: number }) => Promise<T>,
  shouldStop: () => boolean,
): Promise<Array<PromiseSettledResult<T> | undefined>> {
  const results: Array<PromiseSettledResult<T> | undefined> = Array.from(
    { length: items.length },
    () => undefined,
  );
  let nextIndex = 0;

  const worker = async (): Promise<void> => {
    while (!shouldStop()) {
      const index = nextIndex++;
      const item = items[index];
      if (item === undefined) return;

      try {
        results[index] = { status: "fulfilled", value: await work(item) };
      } catch (reason) {
        results[index] = { status: "rejected", reason };
      }
    }
  };

  await Promise.all(
    Array.from(
      { length: Math.min(MAX_SUBGRAPH_WINDOW_CONCURRENCY, items.length) },
      () => worker(),
    ),
  );
  return results;
}

/** Explain a window the queue correctly declined to start after its phase ended. */
function queueStoppedResult<T>(w: { start: number; end: number }): PromiseSettledResult<T> {
  return {
    status: "rejected",
    reason: new DataLayerError(
      "SUBGRAPH_TIMEOUT",
      `Subgraph phase ended before window [${w.start}..${w.end}) could start.`,
      504,
      true,
    ),
  };
}

/** One window, fetched by cursor. Used when a window may have been truncated. */
async function fetchWindowByCursor(
  address: string,
  wStart: number,
  wEnd: number,
  options: GqlOptions,
  meter: { requests: number },
): Promise<{ rows: RawHourData[] }> {
  const rows: RawHourData[] = [];
  // `_gt` is exclusive, so seed one second below the first hour we want.
  let cursor = wStart - 1;
  let requests = 0;

  while (requests < MAX_PAGES) {
    requests++;
    meter.requests++; // count the ATTEMPT, so a throw below is still recorded
    const data = await gql<{ poolHourDatas: RawHourData[] }>(
      HOUR_DATA_CURSOR_QUERY,
      { pool: address, cursor, end: wEnd, first: PAGE_SIZE },
      options,
    );

    const page = data.poolHourDatas;
    if (page.length === 0) break;

    const lastRow = page[page.length - 1];
    if (lastRow === undefined) break;
    const nextCursor = Number(lastRow.periodStartUnix);
    if (!Number.isFinite(nextCursor) || nextCursor <= cursor) {
      // Returning what we have would mark this window fulfilled while silently
      // dropping the rest of its hours — a hole that never reaches
      // failedWindows. This file's whole thesis is that holes are loud.
      throw new DataLayerError(
        "INCOMPLETE_SERIES",
        `Cursor failed to advance for pool ${address} in window [${wStart}..${wEnd}) (cursor=${cursor}, next=${nextCursor}). ` +
          `The subgraph is ignoring the periodStartUnix_gt filter, so this window cannot be drained without looping forever.`,
        502,
      );
    }

    rows.push(...page);
    cursor = nextCursor;

    // A short page means we have drained the window.
    if (page.length < PAGE_SIZE) break;
  }

  if (requests >= MAX_PAGES) {
    // Unreachable in practice — 20 pages x 1000 rows against a 720-hour window
    // — but reaching it means the window was truncated, and a truncated window
    // returned as a success is exactly the silent hole this layer refuses.
    throw new DataLayerError(
      "INCOMPLETE_SERIES",
      `Hit the ${MAX_PAGES}-page cap for pool ${address} in window [${wStart}..${wEnd}) after collecting ${rows.length} rows; ` +
        `the window is truncated and would leave a hole if returned.`,
      502,
    );
  }

  return { rows };
}

/**
 * Fetch every hourly row in the half-open range [startTs, endExclusive) as
 * bounded-concurrent time windows.
 *
 * A window that fails is escalated, not written off:
 *   1. the window query, retried by `gql` itself
 *   2. the window query again, independently of the rest of the batch
 *   3. the CURSOR path for that window alone
 *
 * Step 3 matters because it is a different code path against a different query
 * shape — `periodStartUnix_gt/_lt` rather than `_gte/_lt` — so it can succeed
 * where the window filter failed, including the case where a filter argument
 * name turns out to be wrong for the deployed subgraph version.
 *
 * Anything still missing after that is reported in `failedWindows`. Callers
 * must NOT emit a series built on such a result: a hole in the interior is
 * invisible to a span-based coverage check, and downstream volatility maths
 * would run straight across it without anything throwing.
 */
export async function fetchPoolHourData(
  address: string,
  startTs: number,
  endExclusive: number,
  options: GqlOptions = {},
): Promise<HourDataPage> {
  const windows = planWindows(startTs, endExclusive);

  /*
   * One mutable counter object for every tally.
   *
   * These are incremented from inside concurrent callbacks. That is safe
   * because JS runs them on a single thread with no await between read and
   * write — but only while that stays true. Keeping all three in one object
   * (rather than one object and two bare closure variables) removes the
   * asymmetry that would otherwise invite the next person to add a fourth in
   * whichever style they happened to look at first.
   */
  const meter = { requests: 0, overflowWindows: 0, cursorRescues: 0 };
  const failedWindows: HourDataWindowFailure[] = [];

  /*
   * Reserve part of the budget for the escalation.
   *
   * Dividing each attempt's timeout is not enough on its own: two window
   * attempts plus a rescue attempt will still spend the whole budget on the
   * same failing query, and the cursor path — the step most likely to actually
   * succeed, since it uses a different query shape — would then be reached
   * with nothing left. So the window attempts run against an earlier deadline
   * and the escalation keeps the remainder.
   */
  const escalationReserveMs =
    options.deadlineAt === undefined
      ? 0
      : Math.min(ESCALATION_RESERVE_MAX_MS, (options.deadlineAt - Date.now()) * ESCALATION_RESERVE_FRACTION);
  const windowDeadlineAt =
    options.deadlineAt === undefined ? undefined : options.deadlineAt - escalationReserveMs;

  /*
   * FINDING 1: a credential failure must not be laundered into a window failure.
   *
   * A generic bounded queue still collects rejections so transient windows can
   * be rescued. Without this explicit classification, a CONFIG_ERROR (revoked
   * key, exhausted quota) would be retried, escalated to the cursor path, and
   * finally recorded as just another failed window — leaving the caller to
   * hand over to the fallback or report an incomplete series, which is
   * precisely the masking a dead key must never get. It also stops
   * amplification: answering "out of quota" by starting more window work.
   */
  const batchAbort = new AbortController();
  const phaseSignal =
    options.signal === undefined
      ? batchAbort.signal
      : AbortSignal.any([options.signal, batchAbort.signal]);
  // Window attempts stop early; the cursor escalation gets the full deadline.
  const windowOptions: GqlOptions = {
    ...options,
    signal: phaseSignal,
    ...(windowDeadlineAt === undefined ? {} : { deadlineAt: windowDeadlineAt }),
  };
  const escalationOptions: GqlOptions = { ...options, signal: phaseSignal };
  let fatal: DataLayerError | null = null;

  /** Errors that are global and deterministic: escalating them is pure waste. */
  const isBatchFatal = (err: unknown): err is DataLayerError =>
    err instanceof DataLayerError &&
    (err.code === "CONFIG_ERROR" || err.code === "SCHEMA_MISMATCH" || err.code === "POOL_NOT_FOUND");

  const noteFatal = (err: unknown): void => {
    if (isBatchFatal(err) && fatal === null) {
      fatal = err;
      batchAbort.abort(err); // cancel the siblings still in flight
    }
  };

  const fetchWindow = async (w: { start: number; end: number }): Promise<RawHourData[]> => {
    try {
      meter.requests++; // count the attempt, not just the success
      const data = await gql<{ poolHourDatas: RawHourData[] }>(
        HOUR_DATA_WINDOW_QUERY,
        { pool: address, wStart: w.start, wEnd: w.end, first: PAGE_SIZE },
        windowOptions,
      );
      const page = data.poolHourDatas;

      // Exactly full => possibly truncated. Re-fetch this window only, by cursor.
      if (page.length >= PAGE_SIZE) {
        meter.overflowWindows++;
        console.warn(
          `[datalayer] window ${w.start}..${w.end} for pool ${address} returned ${page.length} rows (cap ${PAGE_SIZE}); re-fetching it by cursor.`,
        );
        const drained = await fetchWindowByCursor(address, w.start, w.end, windowOptions, meter);
        return drained.rows;
      }
      return page;
    } catch (err) {
      noteFatal(err);
      throw err;
    }
  };

  const shouldStopQueue = (): boolean => fatal !== null || phaseSignal.aborted;
  const settled = await runWindowQueue(windows, fetchWindow, shouldStopQueue);
  if (fatal !== null) throw fatal;

  const rows: RawHourData[] = [];
  const needRescue: number[] = [];
  settled.forEach((result, i) => {
    if (result?.status === "fulfilled") rows.push(...result.value);
    else needRescue.push(i);
  });

  if (needRescue.length > 0) {
    const rescueWindows = needRescue.map((i) => windows[i] as { start: number; end: number });
    const rescued = await runWindowQueue(
      rescueWindows,
      async (w) => {
        try {
          return await fetchWindow(w);
        } catch (windowErr) {
          noteFatal(windowErr);
          if (isBatchFatal(windowErr)) throw windowErr;
          console.warn(
            `[datalayer] window ${w.start}..${w.end} for pool ${address} failed the window query twice; escalating to the cursor path. Cause: ${
              windowErr instanceof Error ? windowErr.message : String(windowErr)
            }`,
          );
          const drained = await fetchWindowByCursor(address, w.start, w.end, escalationOptions, meter);
          meter.cursorRescues++;
          return drained.rows;
        }
      },
      shouldStopQueue,
    );
    if (fatal !== null) throw fatal;

    rescued.forEach((result, j) => {
      const w = windows[needRescue[j] as number] as { start: number; end: number };
      const resolved = result ?? queueStoppedResult<RawHourData[]>(w);
      if (resolved.status === "fulfilled") {
        rows.push(...resolved.value);
      } else {
        const reason: unknown = resolved.reason;
        failedWindows.push({
          start: w.start,
          end: w.end,
          code: reason instanceof DataLayerError ? reason.code : "SUBGRAPH_ERROR",
          error: reason instanceof Error ? reason.message : String(reason),
        });
      }
    });
  }

  if (failedWindows.length > 0) {
    console.error(
      `[datalayer] ${failedWindows.length}/${windows.length} window(s) for pool ${address} failed the window query, its retry AND the cursor fallback. ` +
        failedWindows.map((f) => `[${f.start}..${f.end}) ${f.code}: ${f.error}`).join(" | "),
    );
  }

  // Merge: sort ascending and drop duplicate hours (windows are half-open, so
  // duplicates should not occur — this is belt and braces).
  const byHour = new Map<number, RawHourData>();
  for (const row of rows) byHour.set(Number(row.periodStartUnix), row);
  const merged = [...byHour.values()].sort(
    (a, b) => Number(a.periodStartUnix) - Number(b.periodStartUnix),
  );

  return {
    rows: merged,
    requests: meter.requests,
    windows: windows.length,
    overflowWindows: meter.overflowWindows,
    cursorRescues: meter.cursorRescues,
    failedWindows,
  };
}

export { HOUR, MAX_PAGES, PAGE_SIZE };
