// Going live from the chat, against a fake Auth, Reedapt Live and Reedapt API.
import assert from "node:assert/strict";
import { test } from "node:test";
import { instructionsFor } from "../dist/tools.js";
import { ALL, connect, fake, key, make, names, rpc, seen, twoSteps, use, writes } from "./fake.mjs";

const onAir = { id: "b1", title: "Sunday", status: "live", original_language: "en", started_at: "2031-01-05T09:00:00Z", listed: true };
const video = { id: "s2", kind: "video", title: "Sermon", status: "preparing", scheduled_at: "2031-01-05T09:00:00Z" };
const dub = { id: "job_1", status: "completed", audio: false, target_language: "fr" };

fake(() => ({
  "GET /me/scheduled-content": { items: [] },
  "GET /me/scheduled-content/s2": { schedule: video, content: null },
  "GET /me/sessions": { sessions: [] },
  "GET /me/interpretation": { available: true, switched_off: false, languages: ["en", "es", "fr"], max_targets: 2, plan: { id: "standard", left_minutes: 41 } },
  "GET /dubs/job_1": dub,
  "GET /dubs/job_1/files": { files: [{ kind: "dub", filename: "sermon.mp4", url: "https://files.example.com/a?sig=secret" }], expires_at: "2031-01-01T00:00:00Z" },
}));

const on = () => make({ liveExtras: ["go-live"] });
const client = () => connect(ALL, on());
const air = { dub_id: "job_1", title: "Sermon" };

test("offered only when switched on, and a dub on air needs both permissions", async () => {
  const all = await names(ALL, on());
  for (const name of ["go_live", "end_broadcast", "air_dub"]) {
    assert.ok(all.includes(name), name);
    assert.ok(!(await names(ALL)).includes(name), name);
  }
  assert.ok((await names(key("l"), on())).includes("go_live"));
  assert.ok(!(await names(key("l"), on())).includes("air_dub"));
  const res = await rpc(on(), key("l"), "tools/call", { name: "air_dub", arguments: air });
  assert.equal(res.status, 403);
  assert.match(res.headers.get("www-authenticate"), /scope="dubbing"/);
});

test("the instructions say what can be done, and only when it can", () => {
  const ways = { drive: false, box: true };
  assert.match(instructionsFor({ ...ways, goLive: true }), /use go_live.*air_dub/);
  assert.doesNotMatch(instructionsFor({ ...ways, goLive: true }), /starting or ending a broadcast/);
  assert.match(instructionsFor(ways), /starting or ending a broadcast/);
  assert.doesNotMatch(instructionsFor(ways), /go_live/);
});

test("go live gets it ready and says the person isn't on air yet", async () => {
  seen.answers["POST /me/scheduled-live"] = [201, { id: "s9", kind: "live", title: "Hello", status: "scheduled" }];
  const { would, result, sent } = await twoSteps(await client(), "go_live", { title: "Hello", spoken_language: "en", interpret_into: ["fr"] });
  assert.match(would.visibility, /Public/);
  assert.equal(result.on_air, false);
  assert.equal(result.go_live_page, "https://reedapt.live/go-live");
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].body.interpretation, { from: "en", to: ["fr"] });
  const wait = Date.parse(sent[0].body.scheduled_at) - Date.now();
  assert.ok(wait > 0 && wait <= 120_000);
});

test("go live twice announces one broadcast, and not while already live", async () => {
  const c = await client();
  const { confirm } = (await use(c, "go_live", { title: "Hello" })).value;
  seen.data["GET /me/scheduled-content"] = { items: [{ id: "s9", kind: "live", title: "Hello", status: "scheduled", scheduled_at: new Date(Date.now() + 60_000).toISOString() }] };
  assert.equal((await use(c, "go_live", { title: "Hello", confirm })).value.broadcast.id, "s9");
  assert.equal(writes().length, 0);
  seen.data["GET /me/sessions"] = { sessions: [onAir] };
  assert.match((await use(c, "go_live", { title: "Other" })).text, /already live with "Sunday"/);
});

test("ending asks first, then ends the one on air", async () => {
  seen.data["GET /me/sessions"] = { sessions: [onAir] };
  seen.answers["POST /me/sessions/b1/end"] = [200, { ...onAir, status: "ended" }];
  const { would, result, sent } = await twoSteps(await client(), "end_broadcast", {});
  assert.equal(would.broadcast, "Sunday");
  assert.equal(would.can_be_undone, false);
  assert.deepEqual(sent.map((c) => c.path), ["/me/sessions/b1/end"]);
  assert.equal(result.broadcast.status, "ended");
});

test("what ending does to the recording depends on what is on air", async () => {
  const c = await client();
  seen.data["GET /me/sessions"] = { sessions: [onAir] };
  const camera = (await use(c, "end_broadcast", {})).value.would;
  assert.match(camera.effect, /recording is kept/);
  assert.match(camera.streaming_software, /stop it there first/);
  seen.data["GET /me/sessions"] = { sessions: [{ ...onAir, kind: "scheduled" }] };
  const airing = (await use(c, "end_broadcast", {})).value.would;
  assert.match(airing.effect, /leaves no replay/);
  assert.doesNotMatch(airing.effect, /recording is kept/);
  assert.equal(airing.streaming_software, undefined);
});

test("ending with nothing on air changes nothing", async () => {
  assert.match((await use(await client(), "end_broadcast", {})).text, /Nothing is on air/);
  assert.equal(writes().length, 0);
});

test("a dub airs in its own language, and its link is never shown", async () => {
  seen.answers["POST /me/scheduled-video"] = [201, { ...video, air_when_ready: true }];
  const { would, result, sent } = await twoSteps(await client(), "air_dub", air);
  assert.deepEqual(sent[0].body, {
    title: "Sermon", description: "", interpretation: { from: "fr", to: [] },
    source_url: "https://files.example.com/a?sig=secret", file_name: "sermon.mp4", when_ready: true,
  });
  assert.equal(result.on_air, false);
  assert.doesNotMatch(JSON.stringify([would, result]), /secret|files\.example/);
});

test("a dub can be set for a time", async () => {
  seen.answers["POST /me/scheduled-video"] = [201, video];
  const { would, sent } = await twoSteps(await client(), "air_dub", { ...air, starts_at: "2031-01-05T10:00:00+01:00", interpret_into: ["es"] });
  assert.equal(would.starts, "Sunday, 5 January 2031 at 10:00 (UTC+01:00)");
  assert.equal(sent[0].body.scheduled_at, "2031-01-05T09:00:00.000Z");
  assert.equal(sent[0].body.when_ready, undefined);
});

test("a dub that can't air is refused before anything is asked", async () => {
  const c = await client();
  for (const [change, says] of [[{ status: "processing" }, /isn't finished/]]) {
    seen.data["GET /dubs/job_1"] = { ...dub, ...change };
    assert.match((await use(c, "air_dub", air)).text, says);
  }
  seen.data["GET /dubs/job_1"] = { ...dub, target_language: "yo" };
  assert.match((await use(c, "air_dub", { ...air, interpret_into: ["en"] })).text, /doesn't support/);
  seen.data["GET /dubs/job_1/files"] = { up_to_date: false, files: [] };
  assert.match((await use(c, "air_dub", air)).text, /final file/);
  assert.equal(writes().length, 0);
});

test("a video waiting to air can be cancelled from the chat only when this is on", async () => {
  seen.answers["POST /me/scheduled-content/s2/cancel"] = [200, { ...video, status: "cancelled" }];
  const { sent } = await twoSteps(await client(), "cancel_scheduled_broadcast", { schedule_id: "s2" });
  assert.deepEqual(sent.map((c) => c.path), ["/me/scheduled-content/s2/cancel"]);
  assert.match((await use(await connect(), "cancel_scheduled_broadcast", { schedule_id: "s2" })).text, /uploaded video/);
});

test("an audio dub airs too, and the person is told viewers see a still picture", async () => {
  seen.data["GET /dubs/job_1"] = { ...dub, audio: true };
  seen.data["GET /dubs/job_1/files"] = { files: [
    { kind: "dubbed_audio_wav", filename: "a.wav", url: "https://files.example.com/w" },
    { kind: "dub", filename: "a.mp3", url: "https://files.example.com/m" },
  ] };
  seen.answers["POST /me/scheduled-video"] = [201, video];
  const { would, sent } = await twoSteps(await client(), "air_dub", air);
  assert.match(would.picture, /still picture/);
  assert.equal(sent[0].body.source_url, "https://files.example.com/m");
});

test("the camera test is offered only where it is switched on, and asks the app for the camera", async () => {
  assert.ok(!(await names(ALL, on())).includes("test_camera"));
  const c = await connect(ALL, make({ liveExtras: ["camera-test"] }));
  const tool = (await c.listTools()).tools.find((t) => t.name === "test_camera");
  const page = (await c.readResource({ uri: tool._meta.ui.resourceUri })).contents[0];
  assert.deepEqual(page._meta.ui.permissions, { camera: {}, microphone: {} });
  const script = page.text.match(/<script>([\s\S]*)<\/script>/)[1];
  assert.doesNotThrow(() => new Function(script));
});
