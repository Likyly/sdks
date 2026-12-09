/**
 * LIKYLY's resilience contract (docs/RESILIENCE.md): time limit, circuit breaker and fallback.
 * One test per shared case, named with its id.
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Likyly, NetworkError, PausedError, TimeoutError, type LikylyOptions } from "../src/index.js";
import { makeClient, type Scripted } from "./helpers.js";

const ANSWER = { recommendation_id: "rec_1", placement: "pdp", strategy_used: "content", items: [{ item_id: "B", score: 0.9 }] };
const EVT = { message: "Event recorded" };
const PDP = { placement: "pdp", context: { itemId: "A", sessionId: "s1" }, limit: 4 };

/** A client with a clock the test moves; the cache is off unless a test needs the fallback. */
function setup(script: Scripted[], options: Partial<LikylyOptions> = {}) {
  const clock = { now: Date.now() };
  const made = makeClient(script, { cache: false, recommendTimeout: 30, eventTimeout: 30, ...options, _internal: { now: () => clock.now } });
  const sent = () => made.calls.length;
  return { ...made, clock, sent };
}

const SECOND = 1000;

describe("resilience: time limit", () => {
  it("defaults: recommendations 2.5 s, events 2 s, other calls 10 s; a client timeout applies to all", () => {
    const config = (client: Likyly) => (client.items as unknown as { http: { config: Record<string, number> } }).http.config;
    const plain = config(new Likyly({ apiKey: "k", fetch: globalThis.fetch }));
    assert.deepEqual([plain.recommendTimeout, plain.eventTimeout, plain.timeout], [2500, 2000, 10000]);
    const set = config(new Likyly({ apiKey: "k", fetch: globalThis.fetch, timeout: 4000 }));
    assert.deepEqual([set.recommendTimeout, set.eventTimeout, set.timeout], [4000, 4000, 4000]);
    const own = config(new Likyly({ apiKey: "k", fetch: globalThis.fetch, timeout: 4000, recommendTimeout: 1500, eventTimeout: 800 }));
    assert.deepEqual([own.recommendTimeout, own.eventTimeout, own.timeout], [1500, 800, 4000]);
  });

  it("recommendations and events are sent once: a page never waits on a retry", async () => {
    const { client, sent } = setup([{ status: 503, body: { detail: "down" } }], { circuit: false });
    await assert.rejects(() => client.recommend(PDP));
    await assert.rejects(() => client.events.view({ itemId: "A", sessionId: "s1", eventId: "e1" }));
    assert.equal(sent(), 2);
  });

  it("C11 a block that waits for another block: its time limit starts when its own call is sent", async () => {
    const { client } = setup([{ delayMs: 40, body: ANSWER }], { recommendTimeout: 60 });
    await new Promise((resolve) => setTimeout(resolve, 100)); // the other block of the page
    const result = await client.recommend(PDP); // 140 ms after the page started, 40 ms after it was sent
    assert.equal(result.recommendationId, "rec_1");
  });
});

describe("resilience: what trips the breaker", () => {
  it("C1 no answer within the time limit: fallback, breaker open, a second call within 30 s sends no request", async () => {
    const { client, clock, sent } = setup([{ hang: true }]);
    await assert.rejects(() => client.recommend(PDP), TimeoutError);
    clock.now += 29 * SECOND;
    await assert.rejects(() => client.recommend(PDP), PausedError);
    assert.equal(sent(), 1);
  });

  it("C2 network error: same as C1", async () => {
    const { client, clock, sent } = setup([{ fail: new TypeError("connection refused") }]);
    await assert.rejects(() => client.recommend(PDP), NetworkError);
    clock.now += 29 * SECOND;
    await assert.rejects(() => client.recommend(PDP), PausedError);
    assert.equal(sent(), 1);
  });

  it("C3 500, 502 or 503: same as C1", async () => {
    for (const status of [500, 502, 503]) {
      const { client, clock, sent } = setup([{ status, body: { detail: "down" } }]);
      await assert.rejects(() => client.recommend(PDP), (e: unknown) => !(e instanceof PausedError));
      clock.now += 29 * SECOND;
      await assert.rejects(() => client.recommend(PDP), PausedError);
      assert.equal(sent(), 1, `status ${status}`);
    }
  });

  it("C4 429 without Retry-After: breaker open 30 s", async () => {
    const { client, clock, sent } = setup([{ status: 429, body: { detail: "slow down" } }, { body: ANSWER }]);
    await assert.rejects(() => client.recommend(PDP));
    clock.now += 30 * SECOND - 1;
    await assert.rejects(() => client.recommend(PDP), PausedError);
    assert.equal(sent(), 1);
    clock.now += 1;
    await client.recommend(PDP);
    assert.equal(sent(), 2);
  });

  it("C5 429 or 503 with Retry-After: 120 opens it 120 s; Retry-After: 3600 opens it 300 s", async () => {
    for (const status of [429, 503]) {
      const { client, clock, sent } = setup([
        { status, headers: { "retry-after": "120" }, body: { detail: "x" } },
        { status, headers: { "retry-after": "3600" }, body: { detail: "x" } },
        { body: ANSWER },
      ]);
      await assert.rejects(() => client.recommend(PDP));
      clock.now += 120 * SECOND - 1;
      await assert.rejects(() => client.recommend(PDP), PausedError);
      clock.now += 1;
      await assert.rejects(() => client.recommend(PDP), (e: unknown) => !(e instanceof PausedError));
      assert.equal(sent(), 2, `status ${status}`);
      clock.now += 300 * SECOND - 1;
      await assert.rejects(() => client.recommend(PDP), PausedError);
      clock.now += 1;
      await client.recommend(PDP);
      assert.equal(sent(), 3, `status ${status}`);
    }
  });

  it("C5 Retry-After as an HTTP date", async () => {
    const { client, clock, sent } = setup([{ status: 503, headers: { "retry-after": new Date(Date.now() + 120_000).toUTCString() }, body: { detail: "x" } }, { body: ANSWER }]);
    await assert.rejects(() => client.recommend(PDP));
    clock.now += 100 * SECOND;
    await assert.rejects(() => client.recommend(PDP), PausedError);
    clock.now += 21 * SECOND;
    await client.recommend(PDP);
    assert.equal(sent(), 2);
  });

  it("C6 400, 401, 403, 404 or 422: the error, the breaker stays closed, the next call sends a request", async () => {
    for (const status of [400, 401, 403, 404, 422]) {
      const { client, sent } = setup([{ status, body: { detail: "setup problem" } }, { body: ANSWER }]);
      await assert.rejects(() => client.recommend(PDP), (e: unknown) => (e as { statusCode?: number }).statusCode === status);
      const result = await client.recommend(PDP);
      assert.equal(result.recommendationId, "rec_1");
      assert.equal(sent(), 2, `status ${status}`);
    }
  });

  it("C7 200 with X-Likyly-Cache: DEGRADED is LIKYLY's answer, and closes the breaker", async () => {
    const { client, clock, sent } = setup([{ status: 503, body: { detail: "x" } }, { body: ANSWER, headers: { "x-likyly-cache": "DEGRADED" } }]);
    await assert.rejects(() => client.recommend(PDP));
    clock.now += 30 * SECOND;
    const result = await client.recommend(PDP);
    assert.equal(result.recommendationId, "rec_1");
    await client.recommend(PDP);
    assert.equal(sent(), 3, "closed: the next call is sent at once");
  });
});

describe("resilience: after the pause", () => {
  it("C8 the pause is over and LIKYLY answers: one request is sent and the breaker closes", async () => {
    const { client, clock, sent } = setup([{ status: 500, body: { detail: "x" } }, { body: ANSWER }]);
    await assert.rejects(() => client.recommend(PDP));
    clock.now += 30 * SECOND;
    await client.recommend(PDP);
    assert.equal(sent(), 2);
    await client.events.view({ itemId: "A", sessionId: "s1" });
    assert.equal(sent(), 3, "closed for events too");
  });

  it("C9 the pause is over and LIKYLY fails again: the breaker opens for a new pause", async () => {
    const { client, clock, sent } = setup([{ status: 500, body: { detail: "x" } }]);
    await assert.rejects(() => client.recommend(PDP));
    clock.now += 30 * SECOND;
    await assert.rejects(() => client.recommend(PDP), (e: unknown) => !(e instanceof PausedError));
    assert.equal(sent(), 2);
    clock.now += 29 * SECOND;
    await assert.rejects(() => client.recommend(PDP), PausedError);
    assert.equal(sent(), 2);
  });
});

describe("resilience: shared state", () => {
  const g = globalThis as Record<string, unknown>;
  afterEach(() => {
    delete g.window;
    delete g.document;
    delete g.localStorage;
    delete g.sessionStorage;
  });

  function fakeStorage(): Storage {
    const data = new Map<string, string>();
    return {
      get length() {
        return data.size;
      },
      key: (i: number) => [...data.keys()][i] ?? null,
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, String(v)),
      removeItem: (k: string) => void data.delete(k),
      clear: () => data.clear(),
    };
  }

  it("C10 a second tab sharing localStorage sees the open breaker and sends nothing", async () => {
    g.window = {};
    g.document = {};
    g.localStorage = fakeStorage();
    g.sessionStorage = fakeStorage();
    const now = Date.now();
    const tabA = makeClient([{ status: 503, body: { detail: "x" } }], { apiKey: "pk_test", cache: false, _internal: { now: () => now } });
    const tabB = makeClient([{ body: ANSWER }], { apiKey: "pk_test", cache: false, _internal: { now: () => now } });
    const other = makeClient([{ body: ANSWER }], { apiKey: "pk_test", cache: false, baseUrl: "https://eu.example.test", _internal: { now: () => now } });
    await assert.rejects(() => tabA.client.recommend(PDP));
    const stored = (g.localStorage as Storage).getItem("likyly:circuit:https://api.example.test");
    assert.deepEqual(JSON.parse(stored ?? "{}"), { until: now + 30 * SECOND });
    await assert.rejects(() => tabB.client.recommend(PDP), PausedError);
    await assert.rejects(() => tabB.client.events.view({ itemId: "A", sessionId: "s1" }), PausedError);
    assert.equal(tabB.calls.length, 0);
    await other.client.recommend(PDP);
    assert.equal(other.calls.length, 1, "one breaker per API address");
  });

  it("C10 the default API address uses the key every LIKYLY integration reads: likyly:circuit", async () => {
    g.window = {};
    g.document = {};
    g.localStorage = fakeStorage();
    const now = Date.now();
    (g.localStorage as Storage).setItem("likyly:circuit", JSON.stringify({ until: now + 10 * SECOND })); // opened by another integration
    const { client, calls } = makeClient([{ body: ANSWER }], { apiKey: "pk_test", baseUrl: undefined, cache: false, _internal: { now: () => now } });
    await assert.rejects(() => client.recommend(PDP), PausedError);
    assert.equal(calls.length, 0);
  });

  it("C10 elsewhere (Node), the state is in memory per client", async () => {
    const a = setup([{ status: 503, body: { detail: "x" } }]);
    const b = setup([{ body: ANSWER }]);
    await assert.rejects(() => a.client.recommend(PDP));
    await b.client.recommend(PDP);
    assert.equal(b.sent(), 1);
  });
});

describe("resilience: events", () => {
  it("C12 an event while the breaker is open: no request, the page is not delayed", async () => {
    const { client, sent } = setup([{ status: 503, body: { detail: "x" } }, { body: EVT }]);
    await assert.rejects(() => client.events.view({ itemId: "A", sessionId: "s1" }));
    const started = Date.now();
    await assert.rejects(() => client.events.addToCart({ itemId: "A", sessionId: "s1" }), PausedError);
    await assert.rejects(() => client.events.trackMany([{ type: "view", itemId: "A", sessionId: "s1" }]), PausedError);
    await assert.rejects(() => client.events.identify({ userId: "u", sessionId: "s1" }), PausedError);
    assert.ok(Date.now() - started < 50);
    assert.equal(sent(), 1);
  });

  it("events trip the breaker for recommendations too: one breaker per API address", async () => {
    const { client, sent } = setup([{ hang: true }]);
    await assert.rejects(() => client.events.view({ itemId: "A", sessionId: "s1" }), TimeoutError);
    await assert.rejects(() => client.recommend(PDP), PausedError);
    assert.equal(sent(), 1);
  });
});

describe("resilience: fallback", () => {
  it("C13 fallback with a last good answer younger than 24 h: that answer is shown", async () => {
    const { client, clock, sent } = setup([{ body: ANSWER }, { status: 503, body: { detail: "x" } }], { cache: { storage: "memory" } });
    const first = await client.recommend(PDP);
    assert.equal(first.stale, undefined);
    clock.now += 23 * 3600 * SECOND; // the normal cache (1 h) is long over
    const failed = await client.recommend(PDP); // LIKYLY fails: the last good answer
    assert.equal(failed.recommendationId, "rec_1");
    assert.equal(failed.stale, true);
    const paused = await client.recommend(PDP); // the breaker is open: the same, without a request
    assert.equal(paused.stale, true);
    assert.equal(sent(), 2);
  });

  it("C13 a block that follows the visit (home page) falls back to its last answer of any step", async () => {
    const { client, clock } = setup([{ body: ANSWER }, { body: EVT }, { status: 503, body: { detail: "x" } }], { cache: { storage: "memory" } });
    const home = { placement: "home", context: { sessionId: "s1" }, limit: 4 };
    await client.recommend(home);
    await client.events.view({ itemId: "A", sessionId: "s1" }); // a new step of the visit
    clock.now += 60 * SECOND;
    const result = await client.recommend(home);
    assert.equal(result.stale, true);
  });

  it("C13 an answer older than 24 h is not shown; a 4xx is never hidden by the fallback", async () => {
    const old = setup([{ body: ANSWER }, { status: 503, body: { detail: "x" } }], { cache: { storage: "memory" } });
    await old.client.recommend(PDP);
    old.clock.now += 24 * 3600 * SECOND;
    await assert.rejects(() => old.client.recommend(PDP), (e: unknown) => (e as { statusCode?: number }).statusCode === 503);

    const setupError = setup([{ body: ANSWER }, { status: 404, body: { detail: "No placement" } }], { cache: { storage: "memory" } });
    await setupError.client.recommend(PDP);
    setupError.clock.now += 2 * 3600 * SECOND;
    await assert.rejects(() => setupError.client.recommend(PDP), (e: unknown) => (e as { statusCode?: number }).statusCode === 404);
  });

  it("C14 fallback with no last good answer: the error reaches the caller, who shows its own products or nothing", async () => {
    const { client } = setup([{ status: 503, body: { detail: "x" } }], { cache: { storage: "memory" } });
    await assert.rejects(() => client.recommend(PDP), (e: unknown) => (e as { statusCode?: number }).statusCode === 503);
    await assert.rejects(() => client.recommend(PDP), PausedError);
  });

  it("circuit: false sends every call; cache.pauseSeconds still sets the pause", async () => {
    const off = setup([{ status: 503, body: { detail: "x" } }], { circuit: false });
    await assert.rejects(() => off.client.recommend(PDP));
    await assert.rejects(() => off.client.recommend(PDP), (e: unknown) => !(e instanceof PausedError));
    assert.equal(off.sent(), 2);

    const legacy = setup([{ status: 503, body: { detail: "x" } }, { body: ANSWER }], { cache: { pauseSeconds: 5 } });
    await assert.rejects(() => legacy.client.recommend(PDP));
    legacy.clock.now += 5 * SECOND;
    await legacy.client.recommend(PDP);
    assert.equal(legacy.sent(), 2);
  });
});
