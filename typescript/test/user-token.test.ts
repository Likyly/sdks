import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { describe, it } from "node:test";
import { signUserId } from "../src/index.js";
import { makeClient } from "./helpers.js";

/** A user id named with the public key is signed by the site's server (LIKYLY's user_tokens.py). */
describe("signed user ids", () => {
  it("signUserId is HMAC-SHA256 of the user id, keyed with the SHA-256 hex of the secret key", async () => {
    const key = createHash("sha256").update("sk_live_x").digest("hex");
    assert.equal(await signUserId("sk_live_x", "42"), createHmac("sha256", key).update("42").digest("hex"));
  });

  it("refuses a public or developer key: only the secret key signs", async () => {
    await assert.rejects(signUserId("pk_abc", "42"), TypeError);
    await assert.rejects(signUserId("lk_abc", "42"), TypeError);
  });

  it("sends userToken as user_token wherever a userId goes", async () => {
    const { client, calls } = makeClient([{ body: { recommendation_id: "r", strategy: "popular", items: [], linked_interactions: 0, event_id: null, duplicate: false, message: "ok", placement: "p", strategy_used: "popular" } }]);
    await client.recommendations.get({ userId: "42", userToken: "t1" });
    await client.events.track("view", { itemId: "a", userId: "42", userToken: "t2" });
    await client.events.identify({ userId: "42", sessionId: "s", userToken: "t3" });
    await client.placements.recommend({ placement: "p", context: { userId: "42", userToken: "t4" } });
    await client.recommendations.session({ userId: "42", userToken: "t5" });
    const body = (n: number) => calls[n]!.body as Record<string, unknown>;
    assert.equal(body(0).user_token, "t1");
    assert.equal(body(1).user_token, "t2");
    assert.equal(body(2).user_token, "t3");
    assert.equal((body(3).context as Record<string, unknown>).user_token, "t4");
    assert.equal(calls[4]!.url.searchParams.get("user_token"), "t5");
  });
});
