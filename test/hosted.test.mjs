// Calls the online connector the way an AI tool does, against a fake Auth and a fake Reedapt API.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, beforeEach, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { makeHandler } from "../dist/hosted.js";

const GOOD = "rk_live_" + "a".repeat(32);
const GONE = "rk_live_" + "b".repeat(32);
let calls = [];
let checks = 0;
let uploadStatus = "uploaded";
let authDown = false;
let api;
let handle;

before(async () => {
  api = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const answer = (status, value) => {
        res.statusCode = status;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(value));
      };
      if (req.url === "/connection") {
        checks++;
        if (authDown) return answer(500, {});
        return req.headers.authorization === `Bearer ${GOOD}` ? answer(200, { scope: "dubbing" }) : answer(401, {});
      }
      calls.push({ method: req.method, path: req.url, headers: req.headers, body: body ? JSON.parse(body) : undefined });
      const upload = { id: "up_1", filename: "a.mp4", size: 1, status: uploadStatus, part_size: 1, part_count: 1 };
      if (req.method === "POST" && req.url === "/v1/uploads") return answer(202, { ...upload, status: "fetching" });
      if (req.url === "/v1/uploads/up_1") return answer(200, { ...upload, error: uploadStatus === "failed" ? "not a video" : null });
      if (req.method === "POST" && req.url === "/v1/dubs") return answer(201, { dubs: [{ id: "job_1", status: "queued" }] });
      answer(404, { error: { code: "NOT_FOUND", message: "no", request_id: "req_t" } });
    });
  });
  await new Promise((r) => api.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${api.address().port}`;
  handle = makeHandler({
    resource: "https://mcp.example.com/mcp",
    issuer: "https://auth.example.com",
    connectionUrl: `${base}/connection`,
    apiUrl: `${base}/v1`,
    openaiChallenge: "proof",
    downloadWait: 50,
  });
});
after(() => api.close());
beforeEach(() => {
  calls = [];
  uploadStatus = "uploaded";
  authDown = false;
});

async function connect(token = GOOD) {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("https://mcp.example.com/mcp"), {
      fetch: (url, init) => handle(new Request(url, init)),
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  return client;
}
const post = (headers = {}) =>
  handle(
    new Request("https://mcp.example.com/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
  );
const get = (path, headers) => handle(new Request(`https://mcp.example.com${path}`, { headers }));
const dub = { source_language: "en", target_languages: ["fr-FR"], has_permission: true };

test("without a connection it says where to sign in", async () => {
  const res = await post();
  assert.equal(res.status, 401);
  const asked = res.headers.get("www-authenticate");
  assert.match(asked, /resource_metadata="https:\/\/mcp\.example\.com\/\.well-known\/oauth-protected-resource\/mcp"/);
  for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
    const meta = await (await get(path)).json();
    assert.equal(meta.resource, "https://mcp.example.com/mcp");
    assert.deepEqual(meta.authorization_servers, ["https://auth.example.com"]);
  }
});

test("an ended connection, a test key and nonsense are refused, and never reach the API", async () => {
  for (const token of [GONE, "rk_test_" + "a".repeat(32), "nonsense"]) {
    const res = await post({ authorization: `Bearer ${token}` });
    assert.equal(res.status, 401, token);
    assert.match(res.headers.get("www-authenticate"), /invalid_token/);
  }
  assert.equal(calls.length, 0);
});

test("a connection is checked once a minute, and Auth being down is not a sign-out", async () => {
  authDown = true;
  const other = makeHandler({
    resource: "https://mcp.example.com/mcp",
    issuer: "x",
    connectionUrl: `http://127.0.0.1:${api.address().port}/connection`,
    apiUrl: "http://127.0.0.1:1",
  });
  const ask = () =>
    other(new Request("https://mcp.example.com/mcp", { method: "GET", headers: { authorization: `Bearer ${GOOD}` } }));
  assert.equal((await ask()).status, 503);
  authDown = false;
  checks = 0;
  assert.equal((await ask()).status, 405);
  assert.equal((await ask()).status, 405);
  assert.equal(checks, 1);
});

test("other websites are refused", async () => {
  const from = async (origin) => (await post({ authorization: `Bearer ${GOOD}`, origin })).status;
  for (const origin of ["https://claude.ai", "https://gemini.google.com", "https://www.perplexity.ai", "https://console.x.ai"]) {
    assert.equal(await from(origin), 200, origin);
  }
  for (const origin of ["https://evil.example", "https://claude.ai.evil.example", "https://notclaude.ai", "https://sites.google.com", "http://claude.ai", "null"]) {
    assert.equal(await from(origin), 403, origin);
  }
});

test("other paths, and OpenAI's check of the domain", async () => {
  assert.equal((await get("/")).status, 404);
  assert.equal((await get("/health")).status, 200);
  assert.equal(await (await get("/.well-known/openai-apps-challenge")).text(), "proof");
});

test("every tool has a title and all its hints, and early-access tools are left out", async () => {
  const client = await connect();
  const { tools } = await client.listTools();
  for (const tool of tools) {
    assert.ok(tool.title, tool.name);
    for (const hint of ["readOnlyHint", "destructiveHint", "openWorldHint"]) {
      assert.equal(typeof tool.annotations?.[hint], "boolean", `${tool.name} ${hint}`);
    }
    assert.doesNotMatch(tool.description, /test key|API key|absolute path/i, tool.name);
  }
  const names = tools.map((t) => t.name);
  assert.ok(!names.some((n) => ["ask_reedapt", "answer_run", "list_lines", "edit_lines"].includes(n)));
  assert.deepEqual(tools.find((t) => t.name === "dub_media")._meta["openai/fileParams"], ["file"]);
  await client.close();
});

test("a link is fetched and dubbed with the person's own connection", async () => {
  const client = await connect();
  const result = await client.callTool({ name: "dub_media", arguments: { ...dub, media_url: "https://example.com/a.mp4" } });
  assert.ok(!result.isError, result.content[0].text);
  assert.equal(calls[0].body.source_url, "https://example.com/a.mp4");
  const started = calls.at(-1);
  assert.deepEqual(started.body, { source_language: "en", target_languages: ["fr-FR"], upload_id: "up_1" });
  assert.equal(started.headers.authorization, `Bearer ${GOOD}`);
  assert.match(started.headers["idempotency-key"], /^connector:/);
  await client.close();
});

test("an attached file keeps a usable name", async () => {
  const client = await connect();
  const file = { download_url: "https://files.example.com/x", file_id: "f1", mime_type: "video/quicktime", file_name: "My clip" };
  await client.callTool({ name: "dub_media", arguments: { ...dub, file } });
  assert.deepEqual(calls[0].body, { source_url: "https://files.example.com/x", filename: "My clip.mov" });
  await client.close();
});

test("a slow download hands back an upload to continue with", async () => {
  uploadStatus = "fetching";
  const client = await connect();
  const first = await client.callTool({ name: "dub_media", arguments: { ...dub, media_url: "https://example.com/a.mp4" } });
  assert.deepEqual(JSON.parse(first.content[0].text).status, "fetching_file");
  assert.ok(!calls.some((c) => c.path === "/v1/dubs"));
  uploadStatus = "uploaded";
  calls = [];
  const second = await client.callTool({ name: "dub_media", arguments: { ...dub, upload_id: "up_1" } });
  assert.ok(!second.isError);
  assert.deepEqual(calls.map((c) => c.path), ["/v1/uploads/up_1", "/v1/dubs"]);
  await client.close();
});

test("nothing starts without permission, from a path, or from a file that failed", async () => {
  const client = await connect();
  const refused = async (args) => {
    const result = await client.callTool({ name: "dub_media", arguments: { ...dub, ...args } });
    assert.ok(result.isError, JSON.stringify(args));
  };
  await refused({ media_url: "https://example.com/a.mp4", has_permission: false });
  await refused({ media_url: "/etc/passwd" });
  await refused({ media_url: "file:///etc/passwd" });
  await refused({ media_url: "http://example.com/a.mp4" });
  await refused({ file: { download_url: "/etc/passwd", file_id: "f" } });
  await refused({});
  await refused({ media_url: "https://example.com/a.mp4", upload_id: "up_1" });
  assert.equal(calls.length, 0);
  uploadStatus = "failed";
  await refused({ media_url: "https://example.com/a.mp4" });
  uploadStatus = "used";
  await refused({ upload_id: "up_1" });
  assert.ok(!calls.some((c) => c.path === "/v1/dubs"));
  await client.close();
});
