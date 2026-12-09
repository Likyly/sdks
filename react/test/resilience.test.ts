/**
 * LIKYLY's resilience contract (docs/RESILIENCE.md) as seen from React, with the real SDK and a
 * fake network. The time limit, the breaker and the last good answer live in @likyly/sdk; these
 * tests check the hook's controller passes them through and never breaks the page.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Likyly, PausedError } from "@likyly/sdk";
import { RecommendationsController } from "../src/controller.js";

const ANSWER = { recommendation_id: "rec_1", placement: "pdp-related", strategy_used: "content", items: [{ item_id: "SKU-2" }] };
const CONTEXT = { itemId: "SKU-1", sessionId: "s1" };

/** A real client on a fake network answering the given statuses in order (the last one repeats). */
function client(statuses: number[]) {
  const sent: string[] = [];
  const clock = { now: Date.now() };
  let i = 0;
  const fetch = (async (url: string | URL | Request) => {
    const path = new URL(String(url)).pathname;
    sent.push(path);
    const status = statuses[Math.min(i++, statuses.length - 1)]!;
    const body = status !== 200 ? { detail: "down" } : path.startsWith("/events") ? { message: "ok" } : ANSWER;
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as typeof globalThis.fetch;
  const likyly = new Likyly({
    apiKey: "pk_test",
    baseUrl: "https://api.example.test",
    fetch,
    cache: { storage: "memory" },
    _internal: { now: () => clock.now },
  });
  return { likyly, sent, clock };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

describe("resilience", () => {
  it("C12 an event while the breaker is open: no request, no unhandled rejection, the page is not delayed", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => void unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const { likyly, sent } = client([200, 503]);
      const controller = new RecommendationsController(likyly);
      await controller.run({ placement: "pdp-related", context: CONTEXT });
      controller.trackImpression("SKU-2"); // 503: the breaker opens
      await tick();
      controller.trackClick("SKU-2"); // skipped at once with PausedError, swallowed
      await tick();
      assert.equal(sent.length, 2, "the click was never sent");
      assert.deepEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("C13 LIKYLY fails after a good answer younger than 24 h: the block keeps showing that answer", async () => {
    const { likyly, clock } = client([200, 503]);
    const controller = new RecommendationsController(likyly);
    await controller.run({ placement: "pdp-related", context: CONTEXT });
    clock.now += 2 * 3600 * 1000; // past the normal cache (1 h)
    await controller.run({ placement: "pdp-related", context: CONTEXT });
    const state = controller.getState();
    assert.equal(state.error, undefined);
    assert.deepEqual(state.items.map((item) => item.itemId), ["SKU-2"]);
  });

  it("C14 no last good answer and the breaker open: state.error (PausedError), the block renders its fallback", async () => {
    const { likyly, sent } = client([503]);
    const controller = new RecommendationsController(likyly);
    await controller.run({ placement: "pdp-related", context: CONTEXT });
    await controller.run({ placement: "pdp-related", context: { itemId: "SKU-9", sessionId: "s1" } });
    const state = controller.getState();
    assert.ok(state.error instanceof PausedError);
    assert.deepEqual(state.items, []);
    assert.equal(state.isLoading, false);
    assert.equal(sent.length, 1, "the second block sent nothing");
  });
});
