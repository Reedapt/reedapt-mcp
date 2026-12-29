// Calls the online connector the way an AI tool does, against a fake Auth and a fake Reedapt API.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, beforeEach, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { makeHandler } from "../dist/hosted.js";
import { visible } from "../dist/tools.js";

const GOOD = "rk_live_" + "a".repeat(32);
const GONE = "rk_live_" + "b".repeat(32);
let calls = [];
let checks = 0;
let uploadStatus = "uploaded";
let authDown = false;
let dubStatus = "processing";
let finishedAt = null;
// A path the fake API answers this way instead: "hang", or an error status.
let trouble = {};
let recent = [];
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
      // The look at how many dubs started lately, which every dub makes.
      if (req.url === "/v1/dubs?limit=5&offset=0" || req.url === "/v1/dubs?limit=5") return answer(200, { data: recent, has_more: false });
      calls.push({ method: req.method, path: req.url, headers: req.headers, body: body ? JSON.parse(body) : undefined });
      const wrong = trouble[`${req.method} ${req.url}`];
      if (wrong === "hang") return;
      if (wrong) {
        res.setHeader("retry-after", "60");
        return answer(wrong, { error: { code: wrong === 429 ? "RATE_LIMITED" : "INTERNAL", message: "no", request_id: "req_t" } });
      }
      if (req.url.startsWith("/v1/dubs?")) return answer(200, { data: recent, has_more: false });
      if (req.url === "/v1/dubs/job_1") return answer(200, { id: "job_1", status: dubStatus, name: "Talk", target_language: "fr", completed_at: finishedAt });
      if (req.method === "POST" && req.url === "/v1/dubs/job_1/cancel") return answer(200, {});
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
    waitHold: 200,
  });
});
after(() => {
  api.closeAllConnections();
  api.close();
});
beforeEach(() => {
  calls = [];
  uploadStatus = "uploaded";
  authDown = false;
  dubStatus = "processing";
  finishedAt = null;
  trouble = {};
  recent = [];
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

test("the spoken language is detected unless the person said it", async () => {
  const client = await connect();
  const { tools } = await client.listTools();
  const schema = tools.find((t) => t.name === "dub_media").inputSchema;
  assert.ok(!schema.required.includes("source_language"));
  const { source_language: _, ...rest } = dub;
  const result = await client.callTool({ name: "dub_media", arguments: { ...rest, media_url: "https://example.com/a.mp4" } });
  assert.ok(!result.isError, result.content[0].text);
  assert.equal(calls.at(-1).body.source_language, "auto");
  await client.close();
});

test("an app is told what Reedapt does before it uses a tool", async () => {
  const client = await connect();
  const told = client.getInstructions();
  assert.match(told, /works out the spoken language/);
  assert.ok(told.length < 2500, `${told.length} characters`);
  await client.close();
});

test("a link without a file name can be given one, and a refusal keeps the file", async () => {
  const client = await connect();
  await client.callTool({ name: "dub_media", arguments: { ...dub, media_url: "https://example.com/get?id=1", filename: "talk.mp4" } });
  assert.deepEqual(calls[0].body, { source_url: "https://example.com/get?id=1", filename: "talk.mp4" });
  trouble = { "POST /v1/dubs": 429 };
  const full = await client.callTool({ name: "dub_media", arguments: { ...dub, media_url: "https://example.com/a.mp4" } });
  assert.ok(full.isError);
  assert.match(full.content[0].text, /^Error: no No dub was started.+upload_id "up_1"/);
  await client.close();
});

test("the progress card: its page, its data, and older dubs by id", async () => {
  const client = await connect();
  const { tools } = await client.listTools();
  const { ui } = tools.find((t) => t.name === "show_dub_progress")._meta;
  const { contents } = await client.readResource({ uri: ui.resourceUri });
  assert.equal(contents[0].mimeType, "text/html;profile=mcp-app");
  assert.doesNotMatch(contents[0].text, /https?:\/\//);
  recent = [{ id: "job_2", name: "a.mp4", target_language: "fr", status: "completed", progress: 100, metadata: { note: "private" } }];
  const result = await client.callTool({ name: "show_dub_progress", arguments: { dub_ids: ["job_2", "job_1", "job_2"] } });
  assert.deepEqual(result.structuredContent.dubs.map((d) => [d.id, d.status]), [["job_2", "completed"], ["job_1", "processing"]]);
  assert.doesNotMatch(JSON.stringify(result), /private/);
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  await client.close();
});

test("the card plays dubs only when it is told where they are kept", async () => {
  const read = async (handler) => {
    const res = await handler(
      new Request("https://mcp.example.com/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${GOOD}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri: "ui://reedapt/dub-progress-1.html" } }),
      }),
    );
    const text = await res.text();
    return JSON.parse(text.startsWith("{") ? text : text.match(/^data: (.+)$/m)[1]).result.contents[0];
  };
  const plays = await read(make({ mediaOrigin: "https://files.example.com" }));
  assert.match(plays.text, /<html data-plays /);
  assert.deepEqual(plays._meta.ui.csp.resourceDomains, ["https://files.example.com"]);
  const without = await read(make({}));
  assert.doesNotMatch(without.text, /<html data-plays /);
  assert.deepEqual(without._meta.ui.csp.resourceDomains, []);
});

test("a dub that failed isn't cancelled, which would delete it", async () => {
  dubStatus = "failed";
  const client = await connect();
  const result = await client.callTool({ name: "cancel_dub", arguments: { dub_id: "job_1" } });
  assert.ok(result.isError);
  assert.ok(!calls.some((c) => c.method === "POST"));
  await client.close();
});

test("a finished dub is never cancelled, even while its lines are being changed", async () => {
  const client = await connect();
  for (const [status, at] of [["completed", "2026-12-29T10:00:00"], ["processing", "2026-12-29T10:00:00"]]) {
    dubStatus = status;
    finishedAt = at;
    const result = await client.callTool({ name: "cancel_dub", arguments: { dub_id: "job_1" } });
    assert.ok(result.isError);
    assert.match(result.content[0].text, /finished/);
  }
  assert.ok(!calls.some((c) => c.method === "POST"));
  await client.close();
});

test("cancelling a running dub asks first", async () => {
  const client = await connect();
  const first = JSON.parse((await client.callTool({ name: "cancel_dub", arguments: { dub_id: "job_1" } })).content[0].text);
  assert.equal(first.needs_confirmation, true);
  assert.equal(first.would.name, "Talk");
  assert.ok(!calls.some((c) => c.method === "POST"));
  const second = await client.callTool({ name: "cancel_dub", arguments: { dub_id: "job_1", confirm: first.confirm } });
  assert.ok(!second.isError, second.content[0].text);
  assert.deepEqual(calls.filter((c) => c.method === "POST").map((c) => c.path), ["/v1/dubs/job_1/cancel"]);
  await client.close();
});

test("many languages at once, or many dubs in an hour, ask first", async () => {
  const client = await connect();
  const start = async (args) => JSON.parse((await client.callTool({ name: "dub_media", arguments: { ...dub, media_url: "https://example.com/a.mp4", ...args } })).content[0].text);
  const many = { target_languages: ["fr", "es", "de", "it"] };
  const first = await start(many);
  assert.equal(first.needs_confirmation, true);
  assert.ok(!calls.some((c) => c.method === "POST"));
  assert.equal((await start({ target_languages: ["fr", "es", "de", "ja"], confirm: first.confirm })).needs_confirmation, true, "a code fits only what was shown");
  assert.ok((await start({ ...many, confirm: first.confirm })).dubs);

  const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString().slice(0, 19);
  recent = [1, 5, 10, 20, 50].map((m, i) => ({ id: `job_${i}`, created_at: ago(m) }));
  assert.equal((await start({})).needs_confirmation, true);
  recent = [1, 5, 10, 20, 90].map((m, i) => ({ id: `job_${i}`, created_at: ago(m) }));
  assert.ok((await start({})).dubs);
  await client.close();
});

test("a slow download after a yes doesn't ask again", async () => {
  uploadStatus = "fetching";
  const client = await connect();
  const start = async (args) => JSON.parse((await client.callTool({ name: "dub_media", arguments: { ...dub, target_languages: ["fr", "es", "de", "it"], ...args } })).content[0].text);
  const { confirm } = await start({ media_url: "https://example.com/a.mp4" });
  const waiting = await start({ media_url: "https://example.com/a.mp4", confirm });
  assert.equal(waiting.status, "fetching_file");
  uploadStatus = "uploaded";
  assert.ok((await start({ upload_id: waiting.upload_id, confirm: waiting.confirm })).dubs);
  await client.close();
});

test("words that can't be seen are taken out, and the ones languages need stay", () => {
  const hidden = String.fromCodePoint(0xe0049, 0x200b, 0x202e, 0x2066, 0xfeff, 0x1b);
  assert.deepEqual(visible({ a: [`Ta${hidden}lk\n\tone`], n: 1, none: null }), { a: ["Talk\n\tone"], n: 1, none: null });
  const persian = "می\u200cخواهم 👨\u200d👩\u200d👧";
  assert.equal(visible(persian), persian);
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

const address = () => `http://127.0.0.1:${api.address().port}`;
const make = (extra) =>
  makeHandler({
    resource: "https://mcp.example.com/mcp",
    issuer: "x",
    connectionUrl: `${address()}/connection`,
    apiUrl: `${address()}/v1`,
    ...extra,
  });
async function call(handler, name, args) {
  const res = await handler(
    new Request("https://mcp.example.com/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${GOOD}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }),
  );
  return (await res.json()).result;
}

test("a refusal is remembered, but not one from while Auth was down", async () => {
  const handler = make();
  const ask = async (token) =>
    (await handler(new Request("https://mcp.example.com/mcp", { headers: { authorization: `Bearer ${token}` } }))).status;
  authDown = true;
  checks = 0;
  assert.equal(await ask(GONE), 503);
  authDown = false;
  assert.equal(await ask(GONE), 401);
  assert.equal(await ask(GONE), 401);
  assert.equal(checks, 2);
  assert.equal(await ask(GOOD), 405);
});

test("a wait looks once, pauses while the dub runs, and says when to check again", async () => {
  const client = await connect();
  const wait = async () =>
    JSON.parse((await client.callTool({ name: "wait_for_dub", arguments: { dub_id: "job_1" } })).content[0].text);
  let began = Date.now();
  const running = await wait();
  assert.ok(Date.now() - began >= 190);
  assert.equal(running.still_running, true);
  assert.equal(running.dub.status, "processing");
  assert.match(running.next, /30 seconds/);
  assert.equal(calls.length, 1);
  dubStatus = "completed";
  calls = [];
  assert.partialDeepStrictEqual(await wait(), { id: "job_1", status: "completed" });
  assert.equal(calls.length, 1);
  await client.close();
});

test("a slow or busy API gets a clear error in time, with no retry", async () => {
  const handler = make({ timeLimit: 300 });
  trouble = { "GET /v1/dubs/job_1": "hang" };
  const began = Date.now();
  const slow = await call(handler, "get_dub", { dub_id: "job_1" });
  assert.ok(Date.now() - began < 2_000);
  assert.ok(slow.isError);
  assert.match(slow.content[0].text, /took too long/);
  trouble = { "GET /v1/dubs/job_1": 429 };
  calls = [];
  const busy = await call(handler, "get_dub", { dub_id: "job_1" });
  assert.match(busy.content[0].text, /RATE_LIMITED/);
  assert.equal(calls.length, 1);
});

test("a dub whose start got no answer is tried again by upload_id, under the same key", async () => {
  const handler = make({ timeLimit: 10_500, downloadWait: 50 });
  trouble = { "POST /v1/dubs": 500 };
  const failed = await call(handler, "dub_media", { ...dub, media_url: "https://example.com/a.mp4" });
  assert.ok(failed.isError);
  assert.match(failed.content[0].text, /may or may not have started.*upload_id "up_1"/);
  const key = calls.at(-1).headers["idempotency-key"];
  trouble = {};
  await call(handler, "dub_media", { ...dub, upload_id: "up_1" });
  assert.equal(calls.at(-1).headers["idempotency-key"], key);
});

test("a dub isn't started without time left to hear the answer", async () => {
  const result = await call(make({ timeLimit: 5_000 }), "dub_media", { ...dub, upload_id: "up_1" });
  assert.equal(JSON.parse(result.content[0].text).status, "fetching_file");
  assert.ok(!calls.some((c) => c.path === "/v1/dubs"));
});

test("sends a person with a browser to the page, and a tool to sign in", async () => {
  const get = (h, path, headers) => h(new Request(`https://mcp.example.com${path}`, { headers }));
  const browser = { accept: "text/html,application/xhtml+xml,*/*;q=0.8" };
  const withPage = makeHandler({ resource: "https://mcp.example.com/mcp", issuer: "https://auth.example.com", connectionUrl: "http://127.0.0.1:9/no", apiUrl: "http://127.0.0.1:9/v1", page: "https://example.com/apps" });
  for (const path of ["/", "/mcp"]) {
    const res = await get(withPage, path, browser);
    assert.equal(res.status, 302);
    assert.equal(res.headers.get("location"), "https://example.com/apps");
  }
  assert.equal((await get(withPage, "/mcp", { accept: "text/event-stream" })).status, 401);
  assert.equal((await get(withPage, "/mcp", { accept: "*/*" })).status, 401);
  assert.equal((await get(withPage, "/other", browser)).status, 404);
  // Without a page, as it was.
  assert.equal((await get(handle, "/", browser)).status, 404);
  assert.equal((await get(handle, "/mcp", browser)).status, 401);
});
