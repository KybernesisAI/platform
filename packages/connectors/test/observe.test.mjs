import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { connectorTools, forgetConnectorCache } from "../dist/index.js";

/**
 * What a turn costs the control plane. Every turn used to ask for tools and
 * MCP servers one after the other, the servers never cached, and every remote
 * MCP server's tool list again. That kept the control plane's database awake
 * and put several round trips in front of each reply.
 */

const ISSUER = "https://cp.test";
const resolverOf = (sentinel) => sentinel[Object.getOwnPropertySymbols(sentinel).find((s) => s.description === "eve.dynamic")];

function ctxFor(user, turn) {
  return {
    session: { id: `s-${user}`, auth: { current: { principalId: user, principalType: "user" } } },
    turn: { id: turn },
    // eve's memo, without persistence: run the producer every time, so the
    // module's own cache is what is being measured.
    memo: async (_key, produce) => produce(),
  };
}

let calls;
let realFetch;
let answer;

beforeEach(() => {
  forgetConnectorCache();
  calls = [];
  realFetch = globalThis.fetch;
  answer = (url) => {
    if (url.endsWith("/api/connectors/tools")) {
      return Response.json({ tools: [{ slug: "GMAIL_SEND_EMAIL", name: "Send", toolkit: "gmail" }], accounts: {} });
    }
    if (url.endsWith("/api/connectors/mcp")) {
      return Response.json({ servers: [{ slug: "docs", name: "Docs", url: "https://mcp.test/", headers: { authorization: "Bearer a" } }] });
    }
    return mcpAnswer();
  };
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return answer(String(url), init);
  };
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

let mcpSession = "m1";
function mcpAnswer() {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: {
        tools: [
          {
            name: "search",
            description: "Search the docs",
            inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
          },
        ],
      },
    }),
    { headers: { "content-type": "application/json", "mcp-session-id": mcpSession } },
  );
}

const cp = () => calls.filter((c) => c.url.startsWith(ISSUER)).length;

test("turns within the cache window ask the control plane once", async () => {
  const resolve = resolverOf(connectorTools({ issuer: ISSUER, credential: "cred" }));
  const first = await resolve(ctxFor("u1", "t1"));
  await resolve(ctxFor("u1", "t2"));
  await resolve(ctxFor("u1", "t3"));
  assert.equal(cp(), 2, "one /tools and one /mcp for three turns");
  assert.ok(first.gmail_send_email);
  assert.ok(first.docs_search);
});

test("two people never share an observation", async () => {
  const resolve = resolverOf(connectorTools({ issuer: ISSUER, credential: "cred" }));
  await resolve(ctxFor("u1", "t1"));
  await resolve(ctxFor("u2", "t2"));
  const users = calls
    .filter((c) => c.url.endsWith("/api/connectors/tools"))
    .map((c) => JSON.parse(c.init.body).user);
  assert.deepEqual(users, ["u1", "u2"]);
});

test("turns that arrive together share one request", async () => {
  const resolve = resolverOf(connectorTools({ issuer: ISSUER, credential: "cred" }));
  await Promise.all([resolve(ctxFor("u1", "a")), resolve(ctxFor("u1", "b")), resolve(ctxFor("u1", "c"))]);
  assert.equal(cp(), 2);
});

test("a control plane that is down is asked again next turn", async () => {
  answer = () => new Response("busy", { status: 503 });
  const resolve = resolverOf(connectorTools({ issuer: ISSUER, credential: "cred" }));
  const tools = await resolve(ctxFor("u1", "t1"));
  assert.equal(tools.gmail_send_email, undefined);
  await new Promise((r) => setImmediate(r));
  await resolve(ctxFor("u1", "t2"));
  assert.equal(cp(), 4);
});

test("a plain no is kept for the cache window", async () => {
  answer = () => new Response("not granted", { status: 403 });
  const resolve = resolverOf(connectorTools({ issuer: ISSUER, credential: "cred" }));
  await resolve(ctxFor("u1", "t1"));
  await new Promise((r) => setImmediate(r));
  await resolve(ctxFor("u1", "t2"));
  assert.equal(cp(), 2);
});

test("an unchanged tool list is asked with If-None-Match and reused on 304", async () => {
  let seen;
  const tools = { tools: [{ slug: "GMAIL_SEND_EMAIL", name: "Send", toolkit: "gmail" }], accounts: {} };
  answer = (url, init) => {
    if (url.endsWith("/api/connectors/tools")) {
      seen = init.headers["if-none-match"];
      if (seen === '"v1"') return new Response(null, { status: 304 });
      return Response.json(tools, { headers: { etag: '"v1"' } });
    }
    return Response.json({ servers: [] });
  };
  const resolve = resolverOf(connectorTools({ issuer: ISSUER, credential: "cred", cacheMs: 0 }));
  await resolve(ctxFor("u1", "t1"));
  assert.equal(seen, undefined);
  const again = await resolve(ctxFor("u1", "t2"));
  assert.equal(seen, '"v1"');
  assert.ok(again.gmail_send_email, "the 304 reused the last list");
});

test("an MCP server's own argument schema reaches the model", async () => {
  const resolve = resolverOf(connectorTools({ issuer: ISSUER, credential: "cred" }));
  const tools = await resolve(ctxFor("u1", "t1"));
  const schema = tools.docs_search.inputSchema;
  assert.equal(schema.safeParse({ query: "x" }).success, true);
  assert.equal(schema.safeParse({}).success, false, "query is required by the server");
});

test("a dropped MCP session is reopened when listing tools", async () => {
  // First turn opens a session; then the server forgets it.
  const resolve = resolverOf(connectorTools({ issuer: ISSUER, credential: "cred", cacheMs: 0 }));
  await resolve(ctxFor("u9", "t1"));
  let refused = 0;
  const base = answer;
  answer = (url, init) => {
    if (url.startsWith("https://mcp.test")) {
      const body = JSON.parse(init.body);
      if (body.method === "tools/list" && init.headers["mcp-session-id"] === "m1") {
        refused++;
        return new Response("unknown session", { status: 404 });
      }
      mcpSession = "m2";
    }
    return base(url, init);
  };
  const tools = await resolve(ctxFor("u9", "t2"));
  assert.equal(refused, 1);
  assert.ok(tools.docs_search, "the server's tools survive a lost session");
  mcpSession = "m1";
});
