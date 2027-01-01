// A fake Auth and Reedapt for the online connector's tests.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, beforeEach } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { makeHandler } from "../dist/hosted.js";

export const key = (letter) => "rk_live_" + letter.repeat(32);
// What Auth says each connection may do. undefined is an Auth that doesn't say.
export const GRANTS = {
  [key("a")]: ["dubbing", "live"],
  [key("d")]: ["dubbing"],
  [key("l")]: ["live"],
  [key("n")]: ["dubbing", "live", "something_new"],
  [key("o")]: undefined,
};
export const ALL = key("a");

// What the fake saw, and how it is told to answer: "METHOD /path" to [status, body], or "hang".
export const seen = { calls: [], checks: 0, answers: {}, data: {} };
export let base;
let server;

/** Starts the fake for one test file; `defaults` makes the data each test begins with. */
export function fake(defaults) {
  before(async () => {
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const answer = (status, value) => {
          res.statusCode = status;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(value));
        };
        const token = req.headers.authorization?.slice(7);
        if (req.url === "/connection") {
          seen.checks++;
          if (!(token in GRANTS)) return answer(401, {});
          return answer(200, { scope: "x", user_id: "1", scopes: GRANTS[token] });
        }
        const url = new URL(req.url, base);
        const path = url.pathname.replace(/^\/(live|v1)/, "");
        if (path === "/me/releases") seen.releases = (seen.releases ?? 0) + 1;
        else seen.calls.push({ method: req.method, path, query: url.search, headers: req.headers, body: body && req.headers["content-type"]?.startsWith("application/json") ? JSON.parse(body) : body || undefined });
        const route = `${req.method} ${path}`;
        const set = seen.answers[route];
        if (set === "hang") return;
        if (set) return answer(...set);
        if (route in seen.data) return answer(200, seen.data[route]);
        if (req.method !== "GET") return answer(200, {});
        answer(404, { detail: "Not found" });
      });
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => {
    server.closeAllConnections();
    server.close();
  });
  beforeEach(() => {
    seen.calls = [];
    seen.checks = 0;
    seen.answers = {};
    seen.data = { "GET /me/releases": { releases: ["connector-live", "connector-go-live", "connector-more", "community-posts"] }, ...defaults() };
  });
}

export const make = (extra) =>
  makeHandler({
    resource: "https://mcp.example.com/mcp",
    issuer: "https://auth.example.com",
    connectionUrl: `${base}/connection`,
    apiUrl: `${base}/v1`,
    liveUrl: `${base}/live/`,
    ...extra,
  });

export async function connect(token = ALL, handle = make()) {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("https://mcp.example.com/mcp"), {
      fetch: (url, init) => handle(new Request(url, init)),
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  return client;
}
export const rpc = (handle, token, method, params) =>
  handle(
    new Request("https://mcp.example.com/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
  );
export const names = async (token, handle) => (await (await connect(token, handle)).listTools()).tools.map((t) => t.name);
export async function use(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  const text = result.content[0].text;
  return { error: result.isError === true, text, value: result.isError ? undefined : JSON.parse(text) };
}
export const writes = () => seen.calls.filter((c) => c.method !== "GET");

/** Previews, checks that nothing was written, then confirms. */
export async function twoSteps(client, tool, args) {
  const first = await use(client, tool, args);
  assert.ok(!first.error, first.text);
  assert.equal(first.value.needs_confirmation, true, first.text);
  assert.deepEqual(writes(), [], `${tool} wrote before being confirmed`);
  const wrong = await use(client, tool, { ...args, confirm: "yes" });
  assert.equal(wrong.value.needs_confirmation, true);
  assert.deepEqual(writes(), [], `${tool} took a made-up confirmation`);
  const second = await use(client, tool, { ...args, confirm: first.value.confirm });
  assert.ok(!second.error, second.text);
  assert.equal(second.value.needs_confirmation, undefined, second.text);
  return { would: first.value.would, result: second.value, sent: writes() };
}

