import { test } from "node:test";
import assert from "node:assert/strict";
import { PausedError } from "../src/index.js";
import { RecommendCache } from "../src/recommend-cache.js";
import { makeClient } from "./helpers.js";

const ANSWER = { recommendation_id: "rec_1", placement: "pdp", strategy_used: "content", items: [{ item_id: "B", score: 0.9 }] };

test("a placement answer is reused for the same product, whoever the anonymous visitor is", async () => {
  const { client, calls } = makeClient([{ body: ANSWER }]);
  const first = await client.recommend({ placement: "pdp", context: { itemId: "A", sessionId: "s1" }, limit: 4 });
  const again = await client.recommend({ placement: "pdp", context: { itemId: "A", sessionId: "s2" }, limit: 4 });
  assert.equal(calls.length, 1, "the second page view did not call LIKYLY");
  assert.deepEqual(again, first);
  assert.equal(again.recommendationId, "rec_1", "impressions and clicks stay attributed");

  await client.recommend({ placement: "pdp", context: { itemId: "C" }, limit: 4 });
  await client.recommend({ placement: "pdp", context: { itemId: "A", userId: "u1" }, limit: 4 });
  assert.equal(calls.length, 3, "another product, or a signed-in visitor, is its own answer");

  client.clearRecommendationCache();
  await client.recommend({ placement: "pdp", context: { itemId: "A" }, limit: 4 });
  assert.equal(calls.length, 4);
});

test("cache: false calls LIKYLY every time", async () => {
  const { client, calls } = makeClient([{ body: ANSWER }], { cache: false });
  await client.recommend({ placement: "pdp", context: { itemId: "A" } });
  await client.recommend({ placement: "pdp", context: { itemId: "A" } });
  assert.equal(calls.length, 2);
});

test("after an outage, calls pause instead of waiting on LIKYLY, then resume", async () => {
  const { client, calls } = makeClient([{ status: 500, body: { detail: "boom" } }, { body: ANSWER }], { maxRetries: 0 });
  await assert.rejects(() => client.recommend({ placement: "pdp", context: { itemId: "A" } }));
  await assert.rejects(() => client.recommend({ placement: "pdp", context: { itemId: "B" } }), PausedError);
  assert.equal(calls.length, 1, "the paused call never reached the network");
});

test("a 4xx is a mistake in the call, not an outage: no pause", async () => {
  const { client, calls } = makeClient([{ status: 404, body: { detail: "No placement" } }, { body: ANSWER }], { maxRetries: 0 });
  await assert.rejects(() => client.recommend({ placement: "nope", context: {} }));
  await client.recommend({ placement: "pdp", context: { itemId: "A" } });
  assert.equal(calls.length, 2);
});

test("entries expire, and stay a fallback until staleSeconds", () => {
  let now = 0;
  const cache = new RecommendCache({ ttlSeconds: 10, staleSeconds: 60, storage: "memory" }, () => now);
  const value = { recommendationId: "r", placement: "p", strategyUsed: "content", items: [] } as never;
  cache.set("k", value);
  now = 9_000;
  assert.equal(cache.get("k"), value);
  now = 10_001;
  assert.equal(cache.get("k"), null);
  assert.equal(cache.getStale("k"), value, "expired but still a fallback");
  now = 60_001;
  assert.equal(cache.getStale("k"), null);
});

test("a block with no current product follows the visit: after a view, the home page asks again", async () => {
  const { client, calls } = makeClient([{ body: ANSWER }]);
  const asked = () => calls.filter((c) => c.url.pathname.includes("/placements/")).length;
  const home = () => client.recommend({ placement: "home", context: { sessionId: "s1" }, limit: 4 });
  const product = () => client.recommend({ placement: "pdp", context: { itemId: "A", sessionId: "s1" }, limit: 4 });
  await home();
  await home();
  assert.equal(asked(), 1, "nothing new: the home page is served from the cache");
  await product();
  await client.events.view({ itemId: "A", sessionId: "s1" });
  await home();
  assert.equal(asked(), 3, "after a view, the home block asks LIKYLY again");
  await home();
  assert.equal(asked(), 3, "and is cached again until the next signal");
  await product();
  assert.equal(asked(), 3, "a product page keeps its answer: it depends on the product");
  await client.events.impression({ itemId: "B", sessionId: "s1", recommendationId: "rec_1" });
  await home();
  assert.equal(asked(), 3, "an impression is not something the visitor did: no new step");
  await client.events.identify({ userId: "u1", sessionId: "s1" });
  await home();
  assert.equal(asked(), 4, "signing in is a new step");
});

test("a signed-in visitor's product page follows the visit too: after a purchase, it asks again", async () => {
  const { client, calls } = makeClient([{ body: ANSWER }]);
  const asked = () => calls.filter((c) => c.url.pathname.includes("/placements/")).length;
  const product = () => client.recommend({ placement: "pdp", context: { itemId: "A", userId: "u1", sessionId: "s1" }, limit: 4 });
  await product();
  await product();
  assert.equal(asked(), 1, "nothing new: served from the cache");
  await client.events.purchase({ itemId: "B", userId: "u1", sessionId: "s1" });
  await product();
  assert.equal(asked(), 2, "LIKYLY answers from the user's history: a purchase is a new answer");
  await product();
  assert.equal(asked(), 2, "and is cached again until the next signal");
});
