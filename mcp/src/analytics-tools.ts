import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { LikylyApiError, type LikylyClient } from "./client.js";

// What the recommendations actually did on the merchant's site: blocks served, products seen and
// clicked, purchases and revenue attributed to them - overall, per placement, per product - and
// the plan with its usage, and the whole as a report with a PDF link. The same figures as the
// LIKYLY console's Performance page and the /likyly-impact command. Read-only.
export function createLikylyAnalyticsTools(server: McpServer, client: LikylyClient): void {
  function jsonResult(data: unknown) {
    return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
  }

  const window = {
    start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("First day (YYYY-MM-DD). Default: 30 days ago, clamped to the plan (Basic: 30 days, Pro: 90, Pro Max: 365)."),
    end: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Last day (YYYY-MM-DD). Default: today."),
  };

  server.tool(
    "get_recommendation_performance",
    "How the account's recommendations performed over a window: blocks served, products seen (impressions), products clicked, CTR, and per placement the same figures with the purchases and revenue attributed to it (a purchase counts when it carries the recommendation_id it came from). Also the day-by-day trend and the attributed revenue when the account's plan includes them; otherwise that part is reported as not included. Revenue is the sum of price x quantity of those purchases, in `currency`: the one the site's purchase events send, or null when they send none or several (LIKYLY converts nothing). The answer says which window and plan were actually used. Read-only.",
    window,
    async ({ start, end }) => {
      const query = { start, end };
      const [summary, placements] = await Promise.all([client.analytics("summary", query), client.analytics("placements", query)]);
      let detail: unknown;
      try {
        detail = await client.analytics("detail", query);
      } catch (error) {
        // Only a 403 means the plan leaves it out; anything else is a real failure, not a plan limit.
        if (!(error instanceof LikylyApiError) || error.status !== 403) throw error;
        detail = { not_included: error.message };
      }
      return jsonResult({ summary, by_placement: placements, detail });
    },
  );

  server.tool(
    "get_top_recommended_items",
    "The products recommendations worked best on over a window: for each one, how many recommendation responses included it, then its impressions, clicks, CTR, purchases and revenue from those recommendations, ordered by clicks then purchases, with its title from the catalog. Revenue is in `currency`: the one the site's purchase events send, or null when they send none or several (LIKYLY converts nothing). What the account's plan doesn't include is reported as such. Read-only.",
    { ...window, limit: z.number().int().min(1).max(50).default(10) },
    async ({ start, end, limit }) => jsonResult(await client.analytics("items", { start, end, limit })),
  );

  server.tool(
    "get_performance_report",
    "A performance report on the account's recommendations over a window, for every catalog (one section each: a shop, a streaming site, a magazine...) or for one catalog: products seen, clicks and click-through rate per catalog, per block (placement) and for each catalog's five most clicked items, then the purchases and revenue attributed to recommendations where there are some. Also `pdf_url`: the same report as an A4 PDF, in French or English, that opens without signing in until `pdf_expires_at` (7 days) - a link to open, download or paste into an email (LIKYLY sends no email itself). Anyone holding the link can read the report. Read-only.",
    {
      ...window,
      catalog: z.string().max(120).optional().describe("One catalog's name (a placement's product_type). Omit for every catalog of the account."),
      language: z.enum(["fr", "en"]).default("en").describe("Language of the PDF: the user's (fr or en)."),
    },
    async ({ start, end, catalog, language }) => jsonResult(await client.report({ start, end, catalog, lang: language })),
  );

  server.tool(
    "get_plan_and_usage",
    "The account's plan, what it allows (products - what sets Basic, Pro and Pro Max apart -, catalogs, data sources, syncs and trainings per day, orders per month, analytics window) and the current usage next to each limit, orders this month included, with the three plans side by side. Read-only.",
    {},
    async () => jsonResult(await client.analytics("plan")),
  );
}
