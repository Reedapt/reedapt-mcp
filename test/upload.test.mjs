// The upload box: who sees its tools, what it sends, and what it refuses before a long upload.
import { Script } from "node:vm";
import assert from "node:assert/strict";
import { test } from "node:test";
import { connect, fake, key, make, names, rpc, seen, writes } from "./fake.mjs";

const ORIGINS = ["https://storage.example.com"];
const BOX = "3f1c1a52-7f0b-4d64-9a55-0d6f0a2f7b11";
const options = { source_language: "auto", target_languages: ["fr"] };
fake(() => ({
  "GET /languages": { target_languages: ["fr", "es"] },
  "GET /usage": { unlimited: false, minutes_remaining: 40 },
  "POST /uploads": { id: "job_1", part_size: 16, part_count: 2, parts: [{ part_number: 1, url: "https://storage.example.com/1" }] },
  "POST /uploads/job_1/parts": { id: "job_1", parts: [{ part_number: 2, url: "https://storage.example.com/2" }] },
  "POST /uploads/job_1/complete": { id: "job_1", status: "uploaded" },
  "POST /dubs": { dubs: [{ id: "job_1", status: "queued", progress: 0, target_language: "fr", metadata: { upload_box: BOX } }], refused: [] },
  "GET /dubs": { data: [{ id: "job_1", status: "queued", metadata: { upload_box: BOX } }, { id: "job_2", status: "queued", metadata: {} }], has_more: false },
}));
const open = (token) => connect(token, make({ uploadOrigins: ORIGINS }));
const tool = async (client, name, args) => client.callTool({ name, arguments: args });

test("the box is offered only where storage is named, and only for dubbing", async () => {
  assert.ok(!(await names(key("d"), make())).includes("upload_from_device"));
  assert.ok((await names(key("d"), make({ uploadOrigins: ORIGINS }))).includes("upload_from_device"));
  assert.ok(!(await names(key("l"), make({ uploadOrigins: ORIGINS }))).includes("start_card_upload"));
  const refused = await rpc(make({ uploadOrigins: ORIGINS }), key("l"), "tools/call", { name: "start_card_upload", arguments: { filename: "a.mp4", size: 1 } });
  assert.equal(refused.status, 403);
});

test("the app is told about the box, and the card's own tools are kept from it", async () => {
  const client = await open();
  assert.match(client.getInstructions(), /upload_from_device/);
  assert.match(client.getInstructions(), /Don't ask them to attach the file/);
  assert.doesNotMatch((await connect()).getInstructions(), /upload_from_device/);
  const { tools } = await client.listTools();
  for (const name of ["start_card_upload", "sign_card_upload", "finish_card_upload", "find_card_dubs"]) {
    assert.deepEqual(tools.find((t) => t.name === name)._meta.ui.visibility, ["app"]);
  }
  const { ui } = tools.find((t) => t.name === "upload_from_device")._meta;
  const { contents } = await client.readResource({ uri: ui.resourceUri });
  assert.deepEqual(contents[0]._meta.ui.csp.connectDomains, ORIGINS);
  assert.doesNotMatch(contents[0].text, /https?:\/\//);
});

test("languages, minutes and permission are checked before the box appears", async () => {
  const client = await open();
  const shown = await tool(client, "upload_from_device", { target_languages: ["fr"], has_permission: true });
  assert.deepEqual(shown.structuredContent.upload.options, options);
  assert.equal(JSON.parse(shown.content[0].text).upload_page, "https://dub.reedapt.com/upload?into=fr");
  assert.ok((await tool(client, "upload_from_device", { target_languages: ["fr"], has_permission: false })).isError);
  assert.match((await tool(client, "upload_from_device", { target_languages: ["fr", "sw"], has_permission: true })).content[0].text, /can't dub into sw/);
  seen.data["GET /usage"] = { unlimited: false, minutes_remaining: 0 };
  assert.match((await tool(client, "upload_from_device", { target_languages: ["fr"], has_permission: true })).content[0].text, /no dubbing minutes left/);
  assert.deepEqual(writes(), []);
});

test("the card starts, signs and finishes an upload, and one press starts one dub", async () => {
  const client = await open();
  const started = await tool(client, "start_card_upload", { filename: "a.mp4", size: 20 });
  assert.deepEqual(started.structuredContent, { upload_id: "job_1", part_size: 16, part_count: 2 });
  const signed = await tool(client, "sign_card_upload", { upload_id: "job_1", part_numbers: [2] });
  assert.equal(signed.structuredContent.parts[0].part_number, 2);
  const finish = { upload_id: "job_1", parts: [{ part_number: 1, etag: '"a"' }, { part_number: 2, etag: '"b"' }], box: BOX, options };
  const done = await tool(client, "finish_card_upload", finish);
  await tool(client, "finish_card_upload", finish);
  assert.equal(done.structuredContent.dubs[0].id, "job_1");
  assert.equal(done.structuredContent.dubs[0].metadata, undefined);
  const dubs = writes().filter((c) => c.path === "/dubs");
  assert.deepEqual(dubs[0].body, { ...options, upload_id: "job_1", metadata: { upload_box: BOX } });
  assert.equal(dubs[0].headers["idempotency-key"], dubs[1].headers["idempotency-key"]);
  assert.ok((await tool(client, "sign_card_upload", { upload_id: "../dubs", part_numbers: [1] })).isError);
});

test("a box finds only its own dubs", async () => {
  const found = await tool(await open(), "find_card_dubs", { box: BOX });
  assert.deepEqual(found.structuredContent.dubs.map((d) => d.id), ["job_1"]);
});

test("a lost answer to the last step finds the dubs it started", async () => {
  seen.answers["POST /dubs"] = [409, { error: { code: "UPLOAD_USED", message: "This upload was already dubbed." } }];
  const args = { upload_id: "job_1", parts: [{ part_number: 1, etag: '"a"' }], box: BOX, options };
  assert.equal((await tool(await open(), "finish_card_upload", args)).structuredContent.dubs[0].id, "job_1");
  const other = await tool(await open(), "finish_card_upload", { ...args, box: "3f1c1a52-7f0b-4d64-9a55-0d6f0a2f7b12" });
  assert.ok(other.isError);
});

test("a refusal comes in plain words, with what to do and whether to try again", async () => {
  const say = async (status, code, message) => {
    seen.answers["POST /uploads"] = [status, { error: { code, message } }];
    const answer = await tool(await open(), "start_card_upload", { filename: "a.mp4", size: 20 });
    assert.ok(answer.isError);
    return JSON.parse(answer.content[0].text);
  };
  const big = await say(413, "FILE_TOO_LARGE", "This file is bigger than your plan allows (1 GB).");
  assert.equal(big.message, "This file is bigger than your plan allows (1 GB).");
  assert.equal(big.try_again, false);
  assert.match(big.what_to_do, /smaller copy/);
  const broken = await say(500, "INTERNAL", "Something went wrong on our side. Please try again.");
  assert.equal(broken.try_again, true);
  assert.match(broken.what_to_do, /Wait a minute/);
});

test("Google Drive links are offered only where Reedapt can fetch them", async () => {
  const told = async (extra) => {
    const client = await connect(key("d"), make(extra));
    const { tools } = await client.listTools();
    return client.getInstructions() + tools.find((t) => t.name === "dub_media").inputSchema.properties.media_url.description;
  };
  assert.match(await told({}), /YouTube, Google Drive and other pages/);
  for (const extra of [{ driveLinks: true }, { driveLinks: true, uploadOrigins: ORIGINS }]) {
    const text = await told(extra);
    assert.match(text, /Anyone with the link/);
    assert.match(text, /Dropbox or Google Drive link/);
    assert.doesNotMatch(text, /YouTube, Google Drive/);
  }
});

test("an app that remembers a card's old address still gets the page", async () => {
  const client = await open();
  const read = async (uri) => (await client.readResource({ uri })).contents[0];
  for (const card of ["upload", "dub-progress"]) {
    const [now, before] = await Promise.all([read(`ui://reedapt/${card}-2.html`), read(`ui://reedapt/${card}-1.html`)]);
    assert.equal(now.text, before.text);
    assert.deepEqual(now._meta, before._meta);
  }
});

test("each card's script runs: the two share one page, so a name used twice stops it all", async () => {
  const { CARD } = await import("../dist/progress-card.js");
  const { UPLOAD_CARD } = await import("../dist/upload-card.js");
  for (const page of [CARD, UPLOAD_CARD]) new Script(page.match(/<script>([\s\S]*)<\/script>/)[1]);
});

test("Gemini shows no cards, so it is given the upload page and never told of a box", async () => {
  const handle = make({ uploadOrigins: ORIGINS });
  const client = await connect(key("d"), (request) => {
    request.headers.set("user-agent", "Google");
    return handle(request);
  });
  assert.match(client.getInstructions(), /gives a link to upload it/);
  const answer = await tool(client, "upload_from_device", { target_languages: ["fr"], has_permission: true });
  assert.match(answer.content[0].text, /upload\?into=fr/);
  assert.match(answer.content[0].text, /don't mention one/);
  assert.doesNotMatch(answer.content[0].text, /refreshing/);
});
