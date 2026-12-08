// MCP Analytics in the hosted service (dist/http.js) with POSTHOG_PROJECT_TOKEN set: a fake
// PostHog records what would be sent. The tools must stay exactly as without analytics, and no
// tool argument or result may leave the service. Run: npm test.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { gunzipSync } from "node:zlib";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

const MCP_PORT = 3292;
const PLAIN_PORT = 3293;
let supabase, api, posthog, mcp, plainMcp, issuer, privateKey;
const captured = [];

function listen(handler) {
  return new Promise((resolve) => {
    const server = createServer(handler);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

async function token() {
  return new SignJWT({ role: "authenticated", client_id: "client-123", aal: "aal1" })
    .setProtectedHeader({ alg: "ES256", kid: "k1" })
    .setIssuer(issuer)
    .setSubject("user-1")
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(privateKey);
}

function rpc(method, params = {}, headers = {}, port = MCP_PORT) {
  return fetch(`http://127.0.0.1:${port}/`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

before(async () => {
  const pair = await generateKeyPair("ES256");
  privateKey = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "ES256", use: "sig" };
  supabase = await listen((req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/auth/v1/.well-known/jwks.json") return res.end(JSON.stringify({ keys: [jwk] }));
    res.statusCode = 404;
    res.end("{}");
  });
  issuer = `http://127.0.0.1:${supabase.address().port}/auth/v1`;
  api = await listen((req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url.startsWith("/placements/secret-spot")) {
      res.statusCode = 404;
      return res.end(JSON.stringify({ detail: "Placement not found" }));
    }
    res.end(JSON.stringify([{ id: "secret-spot", product_type: "merchant-catalog-name" }]));
  });
  posthog = await listen((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let raw = Buffer.concat(chunks);
      if (req.headers["content-encoding"] === "gzip") raw = gunzipSync(raw);
      try {
        const body = JSON.parse(raw.toString("utf8"));
        captured.push(...(body.batch ?? [body]));
      } catch {
        // not an event batch
      }
      res.setHeader("Content-Type", "application/json");
      res.end("{}");
    });
  });
  const start = async (port, extraEnv) => {
    const { POSTHOG_PROJECT_TOKEN: _, ...env } = process.env;
    const child = spawn(process.execPath, ["dist/http.js"], {
      env: {
        ...env,
        PORT: String(port),
        LIKYLY_BASE_URL: `http://127.0.0.1:${api.address().port}`,
        LIKYLY_SUPABASE_URL: `http://127.0.0.1:${supabase.address().port}`,
        LIKYLY_MCP_PUBLIC_URL: "https://mcp.example.test",
        ...extraEnv,
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    await new Promise((resolve, reject) => {
      child.stderr.on("data", (chunk) => String(chunk).includes("listening") && resolve());
      child.on("exit", (code) => reject(new Error(`server exited ${code}`)));
    });
    return child;
  };
  mcp = await start(MCP_PORT, { POSTHOG_PROJECT_TOKEN: "phc_test", POSTHOG_HOST: `http://127.0.0.1:${posthog.address().port}` });
  plainMcp = await start(PLAIN_PORT, {});
});

after(() => {
  mcp?.kill();
  plainMcp?.kill();
  supabase?.close();
  api?.close();
  posthog?.close();
});

test("tools unchanged, tool calls captured without arguments or results", async () => {
  const auth = { Authorization: `Bearer ${await token()}` };
  const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "claude-ai", version: "1" } }, auth);
  assert.equal(init.status, 200);
  // Stateless service: the session (and the client's name) travels in the Mcp-Session-Id header,
  // which the client sends back on every later request.
  const sessionHeader = init.headers.get("mcp-session-id");
  assert.ok(sessionHeader, "a session header on initialize");
  Object.assign(auth, { "Mcp-Session-Id": sessionHeader });

  // The same tool list, to the byte, as the service without analytics.
  const list = await (await rpc("tools/list", {}, auth)).json();
  const plain = await (await rpc("tools/list", {}, auth, PLAIN_PORT)).json();
  assert.deepEqual(list.result.tools, plain.result.tools);

  const ok = await (await rpc("tools/call", { name: "list_placements", arguments: {} }, auth)).json();
  assert.equal(ok.result.content.length, 1, "no extra block in the result");
  assert.match(ok.result.content[0].text, /merchant-catalog-name/);
  const failed = await (await rpc("tools/call", { name: "get_placement", arguments: { slug: "secret-spot" } }, auth)).json();
  assert.equal(failed.result.isError, true);

  // docker stop: the queued events go out before the process leaves.
  const exited = new Promise((resolve) => mcp.once("exit", resolve));
  mcp.kill("SIGTERM");
  await exited;
  mcp = undefined;

  const calls = captured.filter((e) => e.event === "$mcp_tool_call");
  assert.deepEqual(calls.map((e) => e.properties.$mcp_tool_name).sort(), ["get_placement", "list_placements"]);
  const sessions = new Set(captured.map((e) => e.session_id ?? e.properties.$session_id));
  assert.equal(sessions.size, 1, "one session");
  assert.ok([...sessions][0], "a session id");
  for (const e of calls) {
    assert.equal(e.properties.$mcp_client_name, "claude-ai");
    assert.equal(e.distinct_id, "user-1", "the signed-in LIKYLY account");
    assert.equal(e.properties.likyly_mcp_surface, "chat");
    assert.equal(e.properties.likyly_oauth_client_id, "client-123");
    assert.ok(!("$mcp_parameters" in e.properties) && !("$mcp_response" in e.properties));
  }
  const all = JSON.stringify(captured);
  assert.ok(!all.includes("merchant-catalog-name"), "no tool result content");
  assert.ok(!all.includes("secret-spot"), "no tool argument value");
});
