// HTTP client for the LIKYLY API surface this MCP server exposes as tools. Two tiers, both
// just forwarding whatever key the process was started with - this client never decides what
// it's allowed to do, the API does:
//  - Recommendations/events (getRecommendations..trackEvent below) - safe with the
//    restricted public key (see the recsys API's get_current_client_id_public_ok scope).
//  - Data sources (listSourceTypes..getCatalogStats below) - needs the secret key or a
//    developer key with the right scope (see /clients/me/developer-keys); a public-key
//    caller gets a clear 401/403 from the API itself.
// Deliberately standalone rather than depending on ../typescript (not published to npm yet) - same
// request shape as typescript/src/client.ts, trimmed to just this tool surface.

// Sent to the LIKYLY API with every call, so the team can see which workspaces use the MCP server.
const USER_AGENT = "likyly-mcp/0.15.0"; // x-release-please-version

export interface LikylyClientOptions {
  baseUrl: string;
  apiKey: string;
}

type Query = Record<string, string | number | boolean | undefined | null>;

/** An answer of the LIKYLY API that is not a success. */
export class LikylyApiError extends Error {
  readonly status: number;

  constructor(status: number, detail: string) {
    super(`LIKYLY API error (${status}): ${detail}`);
    this.name = "LikylyApiError";
    this.status = status;
  }
}

// The API gateway limits bursts (20 requests a second per account): an assistant that asks for a
// month day by day, all at once, goes over it. The gateway then answers 429 with an HTML page and
// the API never saw the request, so sending it again is safe, writes included. A 429 from the API
// itself (a plan limit) is JSON and is never retried. Waits are spread at random, about 10 s in all
// at most.
const BURST_RETRIES = 4;
const BURST_BASE_DELAY_MS = 600;

export class LikylyClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;

  constructor(options: LikylyClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.apiKey = options.apiKey;
  }

  /** The recommendation call: LIKYLY picks the strategy. */
  async getRecommendations(
    productType: string,
    request: {
      user_id?: string;
      session_id?: string;
      item_id?: string;
      viewed_item_ids?: string[];
      placement?: string;
      count?: number;
    },
  ) {
    return this.request("POST", "/getRec", { query: { data_product_type: productType }, body: request });
  }

  async getColdStartRecs(productType: string, itemId: string, count = 4) {
    return this.request("GET", `/getRec/content/${encodeURIComponent(itemId)}/${count}`, {
      query: { data_product_type: productType, response_format: "object" },
    });
  }

  async getPopularRecs(productType: string, count = 4) {
    return this.request("GET", `/getRec/popular/${count}`, {
      query: { data_product_type: productType, response_format: "object" },
    });
  }

  async getUserRecs(productType: string, userId: string, count = 3) {
    return this.request("GET", `/getRec/collaborative/${encodeURIComponent(userId)}/${count}`, {
      query: { data_product_type: productType, response_format: "object" },
    });
  }

  async getHybridRecs(productType: string, userId: string, itemId: string, count = 3, alpha = 0.5) {
    return this.request("GET", `/getRec/hybrid/${encodeURIComponent(userId)}/${encodeURIComponent(itemId)}/${count}`, {
      query: { data_product_type: productType, alpha, response_format: "object" },
    });
  }

  async getSessionRecs(productType: string, viewedItemIds: string[], count = 3) {
    return this.request("GET", "/getRec/session", {
      query: { data_product_type: productType, viewed_item_ids: viewedItemIds.join(","), count, response_format: "object" },
    });
  }

  async getUserSessionRecs(productType: string, userId: string, count = 3) {
    return this.request("GET", `/getRec/sessionForUser/${encodeURIComponent(userId)}/${count}`, {
      query: { data_product_type: productType, response_format: "object" },
    });
  }

  // ---------------------------------------------------------------------------------------
  // Data sources - admin surface, only usable with the secret key or a developer key
  // carrying the right scope (see /clients/me/developer-keys). Every call below just
  // forwards to the recsys API's /data-sources* routes; the API is the source of truth for
  // what's allowed - a public-key caller gets a clear 401/403 from it, same as any other
  // tool here would.
  // ---------------------------------------------------------------------------------------

  async listSourceTypes() {
    return this.request("GET", "/data-sources/types");
  }

  async createDataSource(input: {
    name: string;
    type: string;
    product_type: string;
    config?: Record<string, unknown>;
    credentials?: Record<string, unknown>;
    field_mapping?: Record<string, unknown>;
    sync_mode?: string;
  }) {
    return this.request("POST", "/data-sources", { body: input });
  }

  async listDataSources() {
    return this.request("GET", "/data-sources");
  }

  async getDataSource(dataSourceId: number) {
    return this.request("GET", `/data-sources/${dataSourceId}`);
  }

  async updateDataSource(dataSourceId: number, input: Record<string, unknown>) {
    return this.request("PATCH", `/data-sources/${dataSourceId}`, { body: input });
  }

  async deleteDataSource(dataSourceId: number) {
    return this.request("DELETE", `/data-sources/${dataSourceId}`);
  }

  /** Push-mode sources (webhook, woocommerce, prestashop): authenticated by the source's push secret. */
  async pushItems(dataSourceId: number, pushSecret: string, items: Record<string, unknown>[], deletedIds: string[] = []) {
    return this.request("POST", `/data-sources/${dataSourceId}/push`, {
      body: { items, deleted_ids: deletedIds },
      headers: { "X-Push-Secret": pushSecret },
    });
  }

  async rotatePushSecret(dataSourceId: number) {
    return this.request("POST", `/data-sources/${dataSourceId}/push-secret/rotate`);
  }

  async testDataSource(dataSourceId: number) {
    return this.request("POST", `/data-sources/${dataSourceId}/test`);
  }

  async previewDataSource(dataSourceId: number, limit?: number) {
    return this.request("POST", `/data-sources/${dataSourceId}/preview`, { query: { limit } });
  }

  async dryRunFieldMapping(dataSourceId: number, mapping: Record<string, unknown>, limit?: number) {
    return this.request("POST", `/data-sources/${dataSourceId}/field-mapping/dry-run`, {
      query: { limit }, body: { mapping },
    });
  }

  async saveFieldMapping(dataSourceId: number, mapping: Record<string, unknown>) {
    return this.request("PUT", `/data-sources/${dataSourceId}/field-mapping`, { body: { mapping } });
  }

  async syncDataSource(dataSourceId: number, mode?: string) {
    return this.request("POST", `/data-sources/${dataSourceId}/sync`, { body: { mode: mode ?? "incremental" } });
  }

  async listSyncs(dataSourceId: number, limit?: number) {
    return this.request("GET", `/data-sources/${dataSourceId}/syncs`, { query: { limit } });
  }

  async getCatalogStats(dataSourceId: number) {
    return this.request("GET", `/data-sources/${dataSourceId}/stats`);
  }

  /** Recommendation analytics (GET /analytics/{summary|placements|detail|items|plan}). */
  async analytics(part: "summary" | "placements" | "detail" | "items" | "plan", query: Query = {}) {
    return this.request("GET", `/analytics/${part}`, { query });
  }

  /** The performance report, per catalog, with its signed PDF link (GET /analytics/report). */
  async report(query: Query = {}) {
    return this.request("GET", "/analytics/report", { query });
  }

  /** Items of a catalog whose title or description contains `search` (GET /items). */
  async searchCatalogItems(productType: string, search: string | undefined, limit: number) {
    return this.request("GET", "/items", { query: { data_product_type: productType, search, limit } });
  }

  // ---------------------------------------------------------------------------------------
  // Placements - the recommended orchestration abstraction over the strategies above. Admin
  // calls (all but recommend) need the secret key or a developer key with placements:read/
  // placements:write; the actual PlacementRecommendResponse/Request shapes are documented in
  // docs/placements.md, not repeated here.
  // ---------------------------------------------------------------------------------------

  async listPlacements() {
    return this.request("GET", "/placements");
  }

  async createPlacement(input: Record<string, unknown>) {
    return this.request("POST", "/placements", { body: input });
  }

  async getPlacement(slug: string) {
    return this.request("GET", `/placements/${encodeURIComponent(slug)}`);
  }

  async updatePlacement(slug: string, input: Record<string, unknown>) {
    return this.request("PATCH", `/placements/${encodeURIComponent(slug)}`, { body: input });
  }

  async deactivatePlacement(slug: string) {
    return this.request("POST", `/placements/${encodeURIComponent(slug)}/deactivate`);
  }

  async deletePlacement(slug: string) {
    return this.request("DELETE", `/placements/${encodeURIComponent(slug)}`);
  }

  async purgeRecommendationCache(slug?: string) {
    return this.request("POST", slug ? `/placements/${encodeURIComponent(slug)}/cache/purge` : "/placements/cache/purge");
  }

  async getPlacementRequirements(slug: string) {
    return this.request("GET", `/placements/${encodeURIComponent(slug)}/requirements`);
  }

  async previewPlacement(slug: string, context: Record<string, unknown>, limit?: number) {
    return this.request("POST", `/placements/${encodeURIComponent(slug)}/preview`, { body: { context, limit } });
  }

  async getTrackingRequirements(slug: string) {
    return this.request("GET", `/placements/${encodeURIComponent(slug)}/tracking-requirements`);
  }

  async getPlacementHealth(slug: string, windowHours?: number) {
    return this.request("GET", `/placements/${encodeURIComponent(slug)}/health`, { query: { window_hours: windowHours } });
  }

  /** Read-only model report for one catalog: trained versions (which is live) and production performance per engine. */
  async getModelOverview(productType: string, days?: number) {
    return this.request("GET", "/models/overview", { query: { data_product_type: productType, days } });
  }

  async getRecentIntegrationEvents(slug: string, windowHours?: number, limit?: number) {
    return this.request("GET", `/placements/${encodeURIComponent(slug)}/recent-events`, { query: { window_hours: windowHours, limit } });
  }

  /** impression, view, click, add_to_cart, remove_from_cart, purchase - or any type of your own. */
  async trackEvent(
    productType: string,
    eventType: string,
    event: {
      item_id: string;
      user_id?: string;
      session_id?: string;
      recommendation_id?: string;
      placement?: string;
      quantity?: number;
      properties?: Record<string, unknown>;
      event_id?: string;
    },
  ) {
    return this.request("POST", `/events/${encodeURIComponent(eventType)}`, {
      query: { data_product_type: productType },
      body: event,
    });
  }

  private async request(method: string, path: string, opts: { query?: Query; body?: unknown; headers?: Record<string, string> } = {}) {
    const url = new URL(this.baseUrl + path);
    if (opts.query) {
      for (const [key, value] of Object.entries(opts.query)) {
        if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
      }
    }

    const headers: Record<string, string> = { "X-API-Key": this.apiKey, "User-Agent": USER_AGENT, ...opts.headers };
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";

    const init = { method, headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined };

    for (let attempt = 0; ; attempt++) {
      const response = await fetch(url.toString(), init);
      const text = await response.text();
      let data: unknown = null;
      let isJson = true;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        isJson = false; // the gateway's own HTML page, not the API's answer
      }

      if (!isJson && response.status === 429 && attempt < BURST_RETRIES) {
        await new Promise((resolve) => setTimeout(resolve, BURST_BASE_DELAY_MS * 2 ** attempt * (0.5 + Math.random() / 2)));
        continue;
      }
      if (!isJson) {
        throw new LikylyApiError(
          response.status,
          response.status === 429
            ? "too many requests at the same time. This is not a plan limit: wait a few seconds, then make fewer calls at once."
            : response.ok
              ? "the answer is not valid JSON."
              : "the API is temporarily unavailable. Try again in a minute.",
        );
      }
      if (!response.ok) {
        const detail =
          data && typeof data === "object" && "detail" in data
            ? String((data as Record<string, unknown>).detail)
            : response.statusText;
        throw new LikylyApiError(response.status, detail);
      }
      return data;
    }
  }
}
