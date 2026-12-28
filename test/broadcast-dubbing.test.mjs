// The online connector's dubbing of a Live broadcast, against a fake Auth, Reedapt Live and Reedapt API.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ALL, connect, fake, key, make, names, rpc, seen, twoSteps, use, writes } from "./fake.mjs";

const broadcast = {
  id: "b1", title: "Sunday", status: "ended", recording_status: "ready", original_language: "en",
  started_at: "2031-01-05T09:00:00Z", ended_at: "2031-01-05T09:12:30Z",
};
const upload = { id: "job_u", status: "uploaded" };

fake(() => ({
  "GET /me/sessions": {
    sessions: [broadcast, { ...broadcast, id: "b2", status: "live" }, { ...broadcast, id: "b3", source_job_id: "job_9" }],
  },
  "GET /me/sessions/b1/highlights": { highlights: [{ id: "h1", title: "Best bit", status: "ready", duration_seconds: 90 }] },
  "GET /uploads/job_u": upload,
  "GET /usage": { key_mode: "live", minutes_remaining: 100, unlimited: false },
}));

const on = (extra) => make({ broadcastDubbing: true, ...extra });
const client = () => connect(ALL, on());
const args = { broadcast_id: "b1", target_languages: ["fr", "es", "fr"] };

test("offered only when switched on, to a connection with both permissions", async () => {
  assert.ok((await names(ALL, on())).includes("dub_broadcast"));
  assert.ok(!(await names(ALL)).includes("dub_broadcast"));
  assert.ok(!(await names(key("d"), on())).includes("dub_broadcast"));
  assert.ok(!(await names(key("l"), on())).includes("dub_broadcast"));
  for (const [token, scope] of [[key("d"), "live"], [key("l"), "dubbing"]]) {
    const res = await rpc(on(), token, "tools/call", { name: "dub_broadcast", arguments: args });
    assert.equal(res.status, 403);
    assert.match(res.headers.get("www-authenticate"), new RegExp(`scope="${scope}"`));
  }
  assert.equal(seen.calls.length, 0);
});

test("shown with its length and minutes first, then dubbed", async () => {
  seen.answers["POST /uploads"] = [202, { id: "job_u", status: "fetching" }];
  seen.answers["POST /dubs"] = [201, { dubs: [{ id: "job_u" }], refused: [] }];
  const { would, result, sent } = await twoSteps(await client(), "dub_broadcast", args);
  assert.deepEqual(
    [would.title, would.length_minutes, would.languages, would.minutes_needed, would.minutes_left],
    ["Sunday", 12.5, ["es", "fr"], 25, 100],
  );
  assert.equal(result.dubs[0].id, "job_u");
  assert.deepEqual(sent.map((c) => [c.path, c.body]), [
    ["/uploads", { source_session_id: "b1" }],
    ["/dubs", { source_language: "auto", target_languages: ["es", "fr"], upload_id: "job_u" }],
  ]);
});

test("the same confirmation sent twice asks with the same keys, so nothing is dubbed twice", async () => {
  seen.answers["POST /uploads"] = [202, { id: "job_u", status: "fetching" }];
  seen.answers["POST /dubs"] = [201, { dubs: [], refused: [] }];
  const c = await client();
  const { confirm } = (await use(c, "dub_broadcast", args)).value;
  await use(c, "dub_broadcast", { ...args, confirm });
  // By now the upload has been dubbed: the same request still answers with those dubs.
  seen.data["GET /uploads/job_u"] = { ...upload, status: "used" };
  assert.ok(!(await use(c, "dub_broadcast", { ...args, confirm })).error);
  const keys = (path) => writes().filter((w) => w.path === path).map((w) => w.headers["idempotency-key"]);
  for (const path of ["/uploads", "/dubs"]) {
    assert.equal(keys(path).length, 2);
    assert.equal(new Set(keys(path)).size, 1);
  }
});

test("the spoken language is Live's only when the broadcast was interpreted, and the person's when they say it", async () => {
  const spoken = async (extra) => (await use(await client(), "dub_broadcast", { ...args, ...extra })).value.would.spoken_language;
  assert.equal(await spoken(), "Detected by Reedapt");
  assert.equal(await spoken({ source_language: "fr" }), "fr");
  seen.data["GET /me/sessions"] = { sessions: [{ ...broadcast, languages: ["es"], original_language: "pt" }] };
  assert.equal(await spoken(), "pt");
});

test("a recording still being copied starts no dub yet", async () => {
  seen.answers["POST /uploads"] = [202, { id: "job_u", status: "fetching" }];
  seen.data["GET /uploads/job_u"] = { ...upload, status: "fetching" };
  const c = await connect(ALL, make({ broadcastDubbing: true, downloadWait: 0 }));
  const { confirm } = (await use(c, "dub_broadcast", args)).value;
  const result = await use(c, "dub_broadcast", { ...args, confirm });
  assert.equal(result.value.status, "copying_recording", result.text);
  assert.deepEqual(writes().map((w) => w.path), ["/uploads"]);
});

test("a highlight is dubbed from its own recording", async () => {
  seen.answers["POST /uploads"] = [202, { id: "job_u", status: "fetching" }];
  const { would, sent } = await twoSteps(await connect(ALL, on({ liveExtras: ["highlights"] })), "dub_broadcast", { ...args, highlight_id: "h1" });
  assert.deepEqual([would.title, would.length_minutes], ["Best bit", 1.5]);
  assert.deepEqual(sent[0].body, { source_session_id: "h1" });
});

test("what can't be dubbed is said plainly, and nothing is written", async () => {
  const c = await client();
  for (const [broadcast_id, words] of [["nope", /no broadcast of yours/], ["b2", /isn't ready/], ["b3", /already a dub/]]) {
    const result = await use(c, "dub_broadcast", { ...args, broadcast_id });
    assert.ok(result.error);
    assert.match(result.text, words);
  }
  assert.deepEqual(writes(), []);
  for (const [code, words] of [["BROADCAST_NO_FILE", /can't be dubbed/], ["NOT_AVAILABLE", /isn't available/]]) {
    seen.answers["POST /uploads"] = [409, { error: { code, message: "raw" } }];
    const { confirm } = (await use(c, "dub_broadcast", args)).value;
    const result = await use(c, "dub_broadcast", { ...args, confirm });
    assert.ok(result.error);
    assert.match(result.text, words);
  }
});
