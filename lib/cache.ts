/**
 * In-memory caching for the data layer.
 *
 * This is layer 2 of a two-layer strategy. Layer 1 is the Vercel CDN response
 * cache (see the route handler's Cache-Control header), which does the heavy
 * lifting: it is shared across all lambdas and survives cold starts. This
 * module only serves repeat hits inside a single *warm* lambda, which is why a
 * plain module-level Map is sufficient and a distributed cache is not.
 *
 * Note: we deliberately do NOT lean on the Next.js Data Cache. Next does not
 * cache `POST` fetches, and every subgraph call is a `POST`, so there is
 * nothing to cache there. The CDN response cache is the real durable layer.
 *
 * Entries are capped and evicted LRU-first so a long-lived lambda serving many
 * pools cannot grow its heap without bound (a 365-day series is ~8760 candles,
 * roughly 1 MB of JS objects, so 50 entries is a sane ceiling).
 */

import type { Orientation, PoolMeta, PoolSeries } from "./types";

export interface CacheStats {
  size: number;
  maxEntries: number;
  ttlMs: number;
  hits: number;
  misses: number;
  evictions: number;
}

interface Entry<V> {
  value: V;
  expiresAt: number;
}

export class LruTtlCache<V> {
  private readonly store = new Map<string, Entry<V>>();
  private hits = 0;
  private misses = 0;
  private evictions = 0;

  constructor(
    private readonly maxEntries: number,
    private readonly ttlMs: number,
  ) {}

  get(key: string): V | undefined {
    const entry = this.store.get(key);
    if (entry === undefined) {
      this.misses++;
      return undefined;
    }
    if (Date.now() > entry.expiresAt) {
      // Report the miss but KEEP the entry: `getStale` depends on it, and the
      // fallback path's whole value is being able to reuse a last-known-good
      // orientation after its TTL has passed. Recency is deliberately not
      // refreshed, so an expired entry stays first in line for eviction.
      this.misses++;
      return undefined;
    }
    // Refresh recency: Map iterates in insertion order, so delete+set moves
    // this key to the "most recently used" end for eviction purposes.
    this.store.delete(key);
    this.store.set(key, entry);
    this.hits++;
    return entry.value;
  }

  /**
   * Read an entry ignoring its TTL. Used by the fallback path, where a stale
   * value (e.g. a previously detected orientation) is far better than none.
   * Survives a prior expired `get()` — see the note there.
   */
  getStale(key: string): V | undefined {
    return this.store.get(key)?.value;
  }

  set(key: string, value: V): void {
    if (this.store.has(key)) this.store.delete(key);
    this.store.set(key, { value, expiresAt: Date.now() + this.ttlMs });
    while (this.store.size > this.maxEntries) {
      const oldest = this.store.keys().next();
      if (oldest.done === true) break;
      this.store.delete(oldest.value);
      this.evictions++;
    }
  }

  delete(key: string): boolean {
    return this.store.delete(key);
  }

  clear(): void {
    this.store.clear();
  }

  stats(): CacheStats {
    return {
      size: this.store.size,
      maxEntries: this.maxEntries,
      ttlMs: this.ttlMs,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
    };
  }
}

export const HOUR_MS = 60 * 60 * 1000;

/** Fully assembled series, keyed by `${address}:${days}`. 1-hour TTL. */
export const seriesCache = new LruTtlCache<PoolSeries>(50, HOUR_MS);

/**
 * Last known *good* orientation per pool address, plus the canonical price at
 * the time it was established. Long TTL (7 days) and read stale on purpose:
 * the fallback source has no tick to calibrate against, so a previously
 * tick-verified orientation is the only trustworthy direction signal it has.
 */
export interface OrientationMemo {
  orientation: Orientation;
  /** Canonical (token1-per-token0) price at the time of detection. */
  referencePrice: number;
  at: number;
}
export const orientationCache = new LruTtlCache<OrientationMemo>(200, 7 * 24 * HOUR_MS);

/**
 * Pool metadata cache. Also read stale: if the subgraph is completely down we
 * still need token decimals and symbols to build a fallback series at all.
 */
export const poolMetaCache = new LruTtlCache<PoolMeta>(200, 7 * 24 * HOUR_MS);

export function seriesKey(address: string, days: number): string {
  return `${address}:${days}`;
}
