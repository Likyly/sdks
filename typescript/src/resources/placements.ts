import { compact, encodeSegment, requireId } from "../encoding.js";
import type { HttpClient } from "../http.js";
import type { PlacementContext, PlacementRecommendOptions, PlacementRecommendResponse, RequestOptions } from "../types.js";
import { toRecommendedItem, type WireRecommendedItem } from "./recommendations.js";
import { PausedError } from "../errors.js";
import { isOutage } from "../circuit.js";
import type { RecommendCache } from "../recommend-cache.js";

/**
 * `likyly.placements` - the recommended way to ask for recommendations. A Placement ("what to
 * recommend, where, with what fallback and filters") is configured once - via the LIKYLY MCP
 * admin tools or dashboard, never from this runtime SDK - and called by `slug` from here on.
 * `likyly.recommendations` (the strategy-specific / signal-based API) remains available for
 * advanced, per-call use with no persistent configuration.
 */
export class PlacementsResource {
  constructor(
    private readonly http: HttpClient,
    /** null when the client was built with `cache: false`. */
    readonly cache: RecommendCache | null = null,
  ) {}

  /**
   * Recommendations for one placement: send whatever context you have (`itemId`, `userId`,
   * `sessionId`, ...) - the placement's own configuration decides the strategy, fallback and
   * filters, not you. Send `recommendationId` back on the events that follow to attribute them.
   */
  async recommend(opts: PlacementRecommendOptions, options?: RequestOptions): Promise<PlacementRecommendResponse> {
    const placement = requireId(opts.placement, "placement");
    const body = compact({ context: contextBody(opts.context), limit: opts.limit });
    const key = this.cache ? cacheKey(placement, body, this.cache.visitStamp()) : "";
    const lastKey = this.cache ? cacheKey(placement, body, null) : "";
    const cached = this.cache?.get(key);
    if (cached) return cached;
    try {
      // Guarded (docs/RESILIENCE.md): 2.5 s by default, no retry, and a PausedError at once,
      // without a request, while the circuit breaker is open.
      const res = await this.http.request<WirePlacementRecommendation>({
        method: "POST",
        path: `/placements/${encodeSegment(placement)}/recommend`,
        body,
        // A read in effect, but each call mints a fresh recommendationId server-side - repeating
        // it on retry is exactly what you'd want for a dropped connection, not a duplicate write.
        idempotent: true,
        guard: "recommend",
        options,
      });
      const result = toPlacementRecommendation(res.data);
      this.cache?.set(key, result, lastKey);
      return result;
    } catch (error) {
      // LIKYLY down, overloaded or paused: the last good answer (up to 24 h old) before the
      // caller's own fallback. A 4xx is a mistake in the call: it is thrown as it is.
      if (error instanceof PausedError || isOutage(error)) {
        const stale = this.cache?.getStale(key, lastKey);
        if (stale) return { ...stale, stale: true };
      }
      throw error;
    }
  }
}

function contextBody(context: PlacementContext | undefined): Record<string, unknown> | undefined {
  if (!context) return undefined;
  return compact({
    current_item_id: context.itemId,
    category_id: context.categoryId,
    collection_id: context.collectionId,
    user_id: context.userId,
    user_token: context.userToken,
    anonymous_id: context.anonymousId,
    session_id: context.sessionId,
    cart_item_ids: context.cartItemIds,
    exclude_item_ids: context.excludeItemIds,
    locale: context.locale,
    custom_context: context.customContext,
  });
}

// ---- wire format -----------------------------------------------------------------------------

interface WirePlacementRecommendation {
  recommendation_id: string;
  placement: string;
  strategy_used: string;
  items: WireRecommendedItem[];
}

function toPlacementRecommendation(w: WirePlacementRecommendation): PlacementRecommendResponse {
  return {
    recommendationId: w.recommendation_id,
    placement: w.placement,
    strategyUsed: w.strategy_used,
    items: w.items.map(toRecommendedItem),
  };
}

/**
 * Same placement, limit and context = same answer; who the anonymous visitor is does not count.
 * Without a current product (home, listing, cart), or for a signed-in visitor (LIKYLY answers
 * from their history, a purchase included, at once), the answer follows what the visitor did:
 * the step of the visit is part of the key. `visit` null: the key of the block whatever the step
 * (the last good answer, served as a fallback).
 */
function cacheKey(placement: string, body: Record<string, unknown>, visit: number | null): string {
  const context = { ...((body.context as Record<string, unknown> | undefined) ?? {}) };
  delete context.session_id;
  delete context.anonymous_id;
  const followsVisit = visit !== null && (context.current_item_id === undefined || context.user_id !== undefined);
  const step = followsVisit ? `|visit=${visit}` : "";
  const sorted = Object.fromEntries(Object.entries(context).sort(([a], [b]) => a.localeCompare(b)));
  return `${placement}|${body.limit ?? ""}|${JSON.stringify(sorted)}${step}`;
}
