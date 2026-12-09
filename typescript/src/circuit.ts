/**
 * The circuit breaker of LIKYLY's resilience contract (docs/RESILIENCE.md in the SDK repository):
 * one per LIKYLY API address, shared by recommendations and storefront events.
 *
 * - It opens on the first failure that means LIKYLY is down or overloaded: no answer within the
 *   time limit, a network error, a 5xx or a 429. A 4xx (a setup problem) never opens it, and any
 *   2xx (including `X-Likyly-Cache: DEGRADED`) closes it.
 * - The pause is `pauseSeconds` (30 by default), or the `Retry-After` of a 429 or 503 when it has
 *   one, kept between 1 and 300 seconds.
 * - While it is open no request is sent: recommendations go to their fallback, events are skipped.
 *   After the pause, the next call is sent; a success closes it, a failure opens it again.
 *
 * In a browser its state lives in `localStorage` (`likyly:circuit`, `{"until": <epoch ms>}`), so
 * every tab of the site, and every LIKYLY integration of the page, sees it. Elsewhere (Node, SSR,
 * edge) it lives in memory, per client.
 */
import { LikylyError, NetworkError, TimeoutError } from "./errors.js";

export interface CircuitOptions {
  /** How long calls are skipped after LIKYLY fails, in seconds. Default 30. Set 0 to never pause. */
  pauseSeconds?: number;
  /** Where the state is kept. Default: "local" in a browser (localStorage, every tab), "memory" elsewhere. */
  storage?: "local" | "memory";
}

/** The localStorage key every LIKYLY integration of a site reads (the default API address). */
export const CIRCUIT_KEY = "likyly:circuit";
const MIN_PAUSE_MS = 1_000;
const MAX_PAUSE_MS = 300_000;

/** A page's localStorage. Not Node's own (Node 25+ has one, per process, not per site): memory there. */
function browserLocalStorage(): Storage | null {
  const g = globalThis as { window?: unknown; document?: unknown; localStorage?: Storage };
  if (g.window === undefined || g.document === undefined) return null;
  try {
    const storage = g.localStorage;
    if (!storage) return null;
    storage.getItem(CIRCUIT_KEY); // throws where storage is blocked (privacy settings, sandboxed frames)
    return storage;
  } catch {
    return null;
  }
}

/** LIKYLY down or overloaded (opens the breaker), as opposed to a mistake in the call (a 4xx). */
export function isOutage(error: unknown): boolean {
  if (error instanceof NetworkError || error instanceof TimeoutError) return true;
  if (!(error instanceof LikylyError) || error.statusCode === undefined) return false;
  return error.statusCode === 429 || error.statusCode >= 500;
}

export class CircuitBreaker {
  private readonly pauseMs: number;
  private readonly storage: Storage | null;
  private until = 0;

  constructor(
    options: CircuitOptions = {},
    /** "likyly:circuit" for the default API address, "likyly:circuit:<address>" for another one. */
    private readonly key: string = CIRCUIT_KEY,
    private readonly now: () => number = Date.now,
  ) {
    this.pauseMs = Math.max(0, options.pauseSeconds ?? 30) * 1000;
    this.storage = options.storage === "memory" ? null : browserLocalStorage();
  }

  /** True while calls are skipped. */
  isOpen(): boolean {
    return this.now() < this.openUntil();
  }

  /** Seconds left in the pause (0 when closed). */
  remaining(): number {
    return Math.max(0, Math.ceil((this.openUntil() - this.now()) / 1000));
  }

  /** LIKYLY answered (any 2xx): the breaker closes, for every tab sharing it. */
  recordSuccess(): void {
    if (this.until === 0 && !this.stored()) return;
    this.until = 0;
    try {
      this.storage?.removeItem(this.key);
    } catch {
      // Blocked storage: the in-memory state is closed.
    }
  }

  /** A call failed: when the failure is an outage, the breaker opens. Returns true when it did. */
  recordFailure(error: unknown): boolean {
    if (!isOutage(error) || this.pauseMs === 0) return false;
    const retryAfter = error instanceof LikylyError && (error.statusCode === 429 || error.statusCode === 503) ? error.retryAfter : undefined;
    const pause = retryAfter !== undefined ? Math.min(MAX_PAUSE_MS, Math.max(MIN_PAUSE_MS, retryAfter * 1000)) : this.pauseMs;
    this.until = this.now() + pause;
    try {
      this.storage?.setItem(this.key, JSON.stringify({ until: this.until }));
    } catch {
      // Storage full or blocked: this tab still pauses.
    }
    return true;
  }

  private openUntil(): number {
    return Math.max(this.until, this.stored());
  }

  private stored(): number {
    if (!this.storage) return 0;
    try {
      const raw = this.storage.getItem(this.key);
      if (!raw) return 0;
      const until = Number((JSON.parse(raw) as { until?: unknown }).until);
      return Number.isFinite(until) ? until : 0;
    } catch {
      return 0; // unreadable value or blocked storage
    }
  }
}
