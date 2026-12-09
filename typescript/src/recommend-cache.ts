/**
 * Client-side cache for `placements.recommend`, so a page does not call LIKYLY on every view and
 * still has something to show when LIKYLY is down:
 *
 * - a cache: an answer is reused for `ttlSeconds` (default one hour) for the same placement,
 *   item and visitor. In a browser it lives in `sessionStorage` (one visitor's tab session:
 *   back/forward and revisits cost nothing); elsewhere (SSR, Node) in memory. A reused answer
 *   keeps its `recommendationId`, so impressions and clicks stay attributed.
 * - the visit: a block with no current product (home, listing, cart), and any block shown to a
 *   signed-in visitor, depends on what the visitor did, so its answers are kept per step of the
 *   visit. Every view, click, add to cart, purchase
 *   or identify sent by this SDK starts a new step (sessionStorage `likyly:visit`, shared by the
 *   tab's pages): back on the home page after a product, the block asks LIKYLY again.
 * - the last good answer: kept `staleSeconds` (default 24 hours) per block and context, whatever
 *   the step of the visit, and served when LIKYLY fails or the circuit breaker is open
 *   (see circuit.ts), before the caller's own fallback.
 */
import type { PlacementRecommendResponse } from "./types.js";

export interface RecommendCacheOptions {
  /** How long an answer is reused, in seconds. Default 3600. */
  ttlSeconds?: number;
  /**
   * How long the last good answer is kept as a fallback for when LIKYLY fails or is paused, in
   * seconds. Default 86400 (24 hours). Set 0 to never serve an expired answer.
   */
  staleSeconds?: number;
  /**
   * After LIKYLY fails, how long to skip calls, in seconds. Default 30. Set 0 to always call.
   * @deprecated Use the client's `circuit: { pauseSeconds }`; still honoured when `circuit` does not set it.
   */
  pauseSeconds?: number;
  /** Where answers are kept. Default: "session" in a browser (sessionStorage), "memory" elsewhere. */
  storage?: "session" | "memory";
}

const PREFIX = "likyly:rec:";
const LAST = "last:";
const VISIT_KEY = "likyly:visit";
const MAX_MEMORY_ENTRIES = 500;

interface Entry {
  /** End of the normal cache life (epoch ms). */
  expires: number;
  /** When LIKYLY gave this answer (epoch ms): it is a fallback until `stored + staleSeconds`. */
  stored?: number;
  value: PlacementRecommendResponse;
}

function browserStorage(): Storage | null {
  try {
    const storage = (globalThis as { sessionStorage?: Storage }).sessionStorage;
    if (!storage) return null;
    storage.getItem(PREFIX); // throws where storage is blocked (privacy settings, sandboxed frames)
    return storage;
  } catch {
    return null;
  }
}

export class RecommendCache {
  private readonly ttlMs: number;
  private readonly staleMs: number;
  private readonly storage: Storage | null;
  private readonly memory = new Map<string, Entry>();
  private visit = 0;

  constructor(options: RecommendCacheOptions = {}, private readonly now: () => number = Date.now) {
    this.ttlMs = Math.max(0, options.ttlSeconds ?? 3600) * 1000;
    this.staleMs = Math.max(0, options.staleSeconds ?? 86_400) * 1000;
    this.storage = options.storage === "memory" ? null : browserStorage();
  }

  /** A fresh answer (younger than `ttlSeconds`), or null. */
  get(key: string): PlacementRecommendResponse | null {
    if (this.ttlMs === 0) return null;
    const entry = this.read(key);
    if (!entry) return null;
    if (entry.expires <= this.now()) {
      if (this.lifeEnd(entry) <= this.now()) this.remove(key);
      return null;
    }
    return entry.value;
  }

  /**
   * The last good answer for this block and context, younger than `staleSeconds`: the entry of
   * this step of the visit first, else the last one of any step (`lastKey`).
   */
  getStale(key: string, lastKey: string = key): PlacementRecommendResponse | null {
    if (this.staleMs === 0) return null;
    for (const k of key === lastKey ? [key] : [key, LAST + lastKey]) {
      const entry = this.read(k);
      if (entry?.stored !== undefined && this.now() - entry.stored < this.staleMs) return entry.value;
    }
    return null;
  }

  /** `lastKey`: the same block and context whatever the step of the visit (the fallback's key). */
  set(key: string, value: PlacementRecommendResponse, lastKey: string = key): void {
    if (this.ttlMs === 0 && this.staleMs === 0) return;
    const now = this.now();
    const entry: Entry = { expires: now + this.ttlMs, stored: now, value };
    this.write(key, entry);
    if (lastKey !== key && this.staleMs > 0) this.write(LAST + lastKey, { expires: now, stored: now, value });
  }

  /** Drop every cached answer of this client (e.g. after a purge in the LIKYLY console). */
  clear(): void {
    this.memory.clear();
    if (!this.storage) return;
    try {
      for (let i = this.storage.length - 1; i >= 0; i--) {
        const k = this.storage.key(i);
        if (k?.startsWith(PREFIX)) this.storage.removeItem(k);
      }
    } catch {
      // Blocked storage: nothing was written there either.
    }
  }

  /** The step of the visit: changes with every signal the visitor sends (see noteActivity). */
  visitStamp(): number {
    if (this.storage) {
      try {
        return Number(this.storage.getItem(VISIT_KEY) || 0);
      } catch {
        // Blocked storage: the counter of this page.
      }
    }
    return this.visit;
  }

  /** The visitor did something (view, click, add to cart, purchase, identify): a new step. */
  noteActivity(): void {
    const next = this.visitStamp() + 1;
    this.visit = next;
    try {
      this.storage?.setItem(VISIT_KEY, String(next));
    } catch {
      // ignore: the in-page counter moved
    }
  }

  private lifeEnd(entry: Entry): number {
    return Math.max(entry.expires, (entry.stored ?? 0) + this.staleMs);
  }

  private write(key: string, entry: Entry): void {
    if (this.storage) {
      try {
        this.storage.setItem(PREFIX + key, JSON.stringify(entry));
        return;
      } catch {
        // Storage full or blocked: fall back to memory for this one.
      }
    }
    this.memory.delete(key); // re-inserted last: the oldest entry is the one dropped below
    this.memory.set(key, entry);
    if (this.memory.size > MAX_MEMORY_ENTRIES) this.memory.delete(this.memory.keys().next().value as string);
  }

  private read(key: string): Entry | null {
    if (this.storage) {
      try {
        const raw = this.storage.getItem(PREFIX + key);
        if (raw) return JSON.parse(raw) as Entry;
      } catch {
        // Unreadable entry or storage: treat as a miss.
      }
    }
    return this.memory.get(key) ?? null;
  }

  private remove(key: string): void {
    this.memory.delete(key);
    try {
      this.storage?.removeItem(PREFIX + key);
    } catch {
      // ignore
    }
  }
}
