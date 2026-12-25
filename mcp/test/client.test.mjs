// The API client behind the gateway's burst limit: a fake gateway answers 429 with an HTML page
// (what APISIX sends), as it did for 26 calls on 2026-12-14. Run: npm test.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { LikylyClient } from "../dist/client.js";

const HTML = "<html>\r\n<head><title>429 Too Many Requests</title></head>\r\n</html>";
const servers = [];

async function clientFor(handler) {
  const server = createServer(handler);
  servers.push(server);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return new LikylyClient({ baseUrl: `http://127.0.0.1:${server.address().port}`, apiKey: "k" });
}
const html = (res, status) => { res.writeHead(status, { "Content-Type": "text/html" }); res.end(HTML); };
const json = (res, status, body) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };

after(() => servers.forEach((s) => s.close()));

test("a month asked day by day at once goes through the gateway's limit", async () => {
  // The gateway's bucket: 20 requests a second, 10 more in a burst.
  let level = 0, last = Date.now(), rejected = 0;
  const client = await clientFor((req, res) => {
    const now = Date.now();
    level = Math.max(0, level - ((now - last) / 1000) * 20);
    last = now;
    if (level >= 10) { rejected++; return html(res, 429); }
    level++;
    json(res, 200, { ok: true });
  });
  const answers = await Promise.all(Array.from({ length: 62 }, () => client.analytics("summary")));
  assert.ok(rejected > 0, "the limit was hit");
  assert.ok(answers.every((a) => a.ok));
});

test("a plan limit (JSON 429) is not retried and keeps its message", async () => {
  let calls = 0;
  const client = await clientFor((req, res) => { calls++; json(res, 429, { detail: "plan limit reached" }); });
  await assert.rejects(client.syncDataSource(1), /429\): plan limit reached/);
  assert.equal(calls, 1);
});

test("an HTML error page gives a readable error, not a JSON parsing one", async () => {
  let calls = 0;
  const client = await clientFor((req, res) => { calls++; html(res, 502); });
  await assert.rejects(client.listPlacements(), /LIKYLY API error \(502\): the API is temporarily unavailable/);
  assert.equal(calls, 1);
});
