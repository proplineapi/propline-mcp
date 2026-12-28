// End to end against the built hosted server and a stand-in API.
//   npm run build && npm test
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { after, before, test } from "node:test";

const PORT = 18080, API = 18081, LIMIT = 5;
let child, api, apiCalls = 0;
const url = (path) => `http://127.0.0.1:${PORT}${path}`;

async function start(limit) {
  child = spawn("node", ["dist/http.js"], {
    env: { ...process.env, PORT, PROPLINE_BASE_URL: `http://127.0.0.1:${API}/v1`, MCP_VISITOR_LIMIT: limit },
    stdio: ["ignore", "ignore", "pipe"],
  });
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(url("/health"))).ok) return; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("server did not start");
}
const stop = () => new Promise((r) => { child.once("exit", r); child.kill(); });

async function call({ ip = "203.0.113.9", headers = {}, tool = "propline_list_sports", args = {}, meta, path = "/mcp" } = {}) {
  const r = await fetch(url(path), {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "fly-client-ip": ip, ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args, _meta: meta } }),
  });
  const body = await r.text();
  const msg = JSON.parse(/^data: (.*)$/m.exec(body)?.[1] ?? body);
  return { limited: msg.result.isError === true && msg.result.content[0].text.startsWith("Daily limit reached"), ...msg.result };
}
const times = async (n, opts) => { const out = []; for (let i = 0; i < n; i++) out.push((await call(opts)).limited); return out; };
const stats = async (headers = {}) => { const r = await fetch(url("/stats"), { headers }); return r.ok ? r.json() : r.status; };

before(async () => {
  api = createServer((req, res) => { apiCalls++; res.setHeader("content-type", "application/json"); res.end("[]"); }).listen(API);
  await start(String(LIMIT));
});
after(async () => { await stop(); api.close(); });

test("a visitor without a key stops at the limit, others do not", async () => {
  const before = apiCalls;
  assert.deepEqual(await times(LIMIT + 2), [false, false, false, false, false, true, true]);
  assert.equal(apiCalls - before, LIMIT, "a refused call must not reach the API");
  assert.equal((await call({ ip: "203.0.113.10" })).limited, false);
});

test("the message says how to get a free key, and creating one still works", async () => {
  const r = await call();
  assert.equal(r.limited, true);
  assert.match(r.content[0].text, /prop-line\.com\/\?ref=mcp-hosted/);
  assert.match(r.content[0].text, /propline_create_free_api_key/);
  assert.equal((await call({ tool: "propline_create_free_api_key", args: { email: "a@example.com" } })).limited, false);
});

test("callers with their own key are never limited, whichever way they send it", async () => {
  const ip = "203.0.113.9"; // already over the limit without a key
  for (const o of [{ headers: { authorization: "Bearer own" } }, { headers: { "x-api-key": "own" } }, { path: "/mcp?apiKey=own" }]) {
    assert.ok((await times(LIMIT * 3, { ip, ...o })).every((x) => !x));
  }
});

test("sending the demo key as your own does not get around it", async () => {
  const { DEMO_KEY } = await import("node:fs").then((fs) => ({ DEMO_KEY: /DEMO_KEY = "([0-9a-f]{32})"/.exec(fs.readFileSync("src/server.ts", "utf8"))[1] }));
  assert.equal((await times(LIMIT + 1, { ip: "203.0.113.20", headers: { "x-api-key": DEMO_KEY } })).at(-1), true);
});

test("one IPv6 network is one visitor", async () => {
  for (let i = 1; i <= LIMIT; i++) await call({ ip: `2001:db8:1:2::${i}` });
  assert.equal((await call({ ip: "2001:db8:1:2:ffff::9" })).limited, true);
  assert.equal((await call({ ip: "2001:db8:1:3::1" })).limited, false);
});

test("Claude users share servers and are not limited; ChatGPT users are told apart", async () => {
  assert.ok((await times(LIMIT * 3, { ip: "160.79.106.7", headers: { "user-agent": "Claude-User" } })).every((x) => !x));
  const gpt = { ip: "104.210.139.200", headers: { "user-agent": "openai-mcp/1.0.0" } };
  assert.equal((await times(LIMIT + 1, { ...gpt, meta: { "openai/subject": "u1" } })).at(-1), true);
  assert.equal((await call({ ...gpt, meta: { "openai/subject": "u2" } })).limited, false);
  assert.ok((await times(LIMIT * 3, gpt)).every((x) => !x));
});

test("listing tools does not count, and stats stay on the machine", async () => {
  const s0 = await stats();
  const r = await fetch(url("/mcp"), { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "fly-client-ip": "203.0.113.99" }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' });
  assert.ok(r.ok); await r.text();
  const s1 = await stats();
  assert.equal(s1.today.visitors, s0.today.visitors);
  assert.ok(s1.today.refused > 0 && s1.today.visitors_refused > 0 && s1.limit === LIMIT);
  assert.ok(!JSON.stringify(s1).includes("203.0.113"), "no addresses in the stats");
  assert.equal(await stats({ "fly-client-ip": "203.0.113.9" }), 404);
});

for (const off of ["off", ""]) {
  test(`limit ${off || "unset"}: counts, limits nobody, says who a limit would stop, logs on shutdown`, async () => {
    await stop(); await start(off);
    assert.ok((await times(103)).every((x) => !x));
    await call({ ip: "203.0.113.77", meta: { "openai/subject": "u9" } });
    const s = await stats();
    assert.equal(s.limit, 0); assert.equal(s.today.refused, 0); assert.equal(s.today.calls, 104);
    assert.deepEqual(s.today.over_100, { visitors: 1, calls_past_100: 3 });
    assert.deepEqual(s.today.kinds, { address: { visitors: 1, calls: 103 }, chatgpt_user: { visitors: 1, calls: 1 } });
    let log = ""; child.stderr.on("data", (d) => (log += d));
    await stop();
    assert.equal(JSON.parse(/^\[visitors\] (.*)$/m.exec(log)[1]).calls, 104);
    await start(off);
  });
}
