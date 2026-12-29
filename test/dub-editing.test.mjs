// The online connector's tools for changing a finished dub, against a fake Auth and a fake Reedapt API.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ALL, connect, fake, key, make, names, rpc, seen, twoSteps, use, writes } from "./fake.mjs";

const lines = [
  { line: 1, start_ms: 0, end_ms: 900, speaker: "SPEAKER_00", original_text: "Hello", text: "Bonjour", delivery_style: null, voice_instructions: null },
  { line: 2, start_ms: 900, end_ms: 1800, speaker: "SPEAKER_00", original_text: "Bye", text: "Salut", delivery_style: null, voice_instructions: null },
];
const speaker = { id: "7", name: "SPEAKER_00", gender: "male", voice: "v1", voice_locked: false, lines: [1, 2] };
const files = { files: [{ kind: "dub", filename: "a.mp4", url: "https://x" }], expires_at: "2031-01-01T00:00:00Z" };

fake(() => ({
  "GET /dubs/job_1": { id: "job_1", status: "completed", duration_minutes: 12.4 },
  "GET /dubs/job_1/lines": { dub_id: "job_1", lines },
  "GET /dubs/job_1/speakers": { dub_id: "job_1", speakers: [speaker] },
  "GET /dubs/job_1/voices": { dub_id: "job_1", voices: { male: ["v1", "v2"] } },
  "GET /dubs/job_1/files": files,
  "GET /dubs/job_1/export": { dub_id: "job_1", status: "needed" },
  "GET /usage": { key_mode: "live", minutes_remaining: 100, unlimited: false },
}));

const on = () => make({ dubEditing: true });
const EDITING = [
  "get_speakers", "list_voices", "change_speaker", "revoice_line", "dub_more_languages",
  "make_final_file", "get_final_file", "list_lines", "edit_lines",
  "rename_dub", "retry_dub", "list_folders", "list_folder_dubs", "save_folder", "move_dubs", "share", "download_folder",
];
const client = () => connect(ALL, on());

test("switched off, the tools are exactly today's", async () => {
  const off = await names(key("d"));
  assert.deepEqual(off, [
    "dub_media", "show_dub_progress", "list_languages", "get_usage", "get_dub", "wait_for_dub", "list_dubs", "get_dub_files",
    "get_transcript", "get_subtitles", "get_quality", "cancel_dub",
  ]);
  const res = await rpc(make(), key("l"), "tools/call", { name: "get_speakers", arguments: { dub_id: "job_1" } });
  assert.equal(res.status, 200);
});

test("switched on, they come with the dubbing permission only", async () => {
  const off = await names(key("d"));
  assert.deepEqual((await names(key("d"), on())).sort(), [...off, ...EDITING].sort());
  const live = await names(key("l"), on());
  assert.ok(!EDITING.some((n) => live.includes(n)));
  const res = await rpc(on(), key("l"), "tools/call", { name: "edit_lines", arguments: {} });
  assert.equal(res.status, 403);
  assert.match(res.headers.get("www-authenticate"), /error="insufficient_scope", scope="dubbing"/);
  assert.equal(seen.calls.length, 0);
});

test("speakers, voices and lines are read", async () => {
  const c = await client();
  assert.equal((await use(c, "get_speakers", { dub_id: "job_1" })).value.speakers[0].id, "7");
  assert.deepEqual((await use(c, "list_voices", { dub_id: "job_1" })).value.voices.male, ["v1", "v2"]);
  const read = await use(c, "list_lines", { dub_id: "job_1" });
  assert.equal(read.value.total_lines, 2);
  assert.ok(read.value.content_note);
  assert.deepEqual(writes(), []);
});

test("a new voice or gender says which lines to re-voice, and re-voices none", async () => {
  seen.answers["PATCH /dubs/job_1/speakers/7"] = [200, { ...speaker, voice: "v2" }];
  const c = await client();
  const result = await use(c, "change_speaker", { dub_id: "job_1", speaker_id: "7", voice: "v2" });
  assert.equal(result.value.revoiced, false);
  assert.deepEqual(result.value.lines_to_revoice, [1, 2]);
  assert.deepEqual(writes().map((w) => [w.method, w.path, w.body]), [["PATCH", "/dubs/job_1/speakers/7", { voice: "v2" }]]);
  assert.equal((await use(c, "change_speaker", { dub_id: "job_1", speaker_id: "7", name: "Ann" })).value.lines_to_revoice, undefined);
  assert.ok((await use(c, "change_speaker", { dub_id: "job_1", speaker_id: "7" })).error);
});

test("re-voicing and rewriting are shown first, then done", async () => {
  const voiced = await twoSteps(await client(), "revoice_line", { dub_id: "job_1", line: 2 });
  assert.equal(voiced.would.old_words, "Salut");
  assert.deepEqual(voiced.sent.map((c) => [c.method, c.path]), [["POST", "/dubs/job_1/lines/2/revoice"]]);
  seen.calls = [];
  const edit = { dub_id: "job_1", lines: [{ line: 1, text: "Coucou" }] };
  const edited = await twoSteps(await client(), "edit_lines", edit);
  assert.deepEqual(edited.would.lines, [{ line: 1, speaker: "SPEAKER_00", old: { text: "Bonjour" }, new: { text: "Coucou" } }]);
  assert.deepEqual(edited.sent.map((c) => [c.method, c.path, c.body]), [["POST", "/dubs/job_1/lines/edit", { lines: edit.lines }]]);
  seen.calls = [];
  assert.ok((await use(await client(), "edit_lines", { dub_id: "job_1", lines: [{ line: 9, text: "x" }] })).error);
  assert.deepEqual(writes(), []);
});

test("a busy dub is passed on as such", async () => {
  seen.answers["POST /dubs/job_1/lines/2/revoice"] = [409, { error: { code: "DUB_BUSY", message: "This dub is being changed." } }];
  const c = await client();
  const first = await use(c, "revoice_line", { dub_id: "job_1", line: 2 });
  const result = await use(c, "revoice_line", { dub_id: "job_1", line: 2, confirm: first.value.confirm });
  assert.ok(result.error);
  assert.match(result.text, /DUB_BUSY/);
});

test("more languages shows the minutes, and sent twice asks for one set", async () => {
  const args = { dub_id: "job_1", target_languages: ["ES", "fr", "es"] };
  const c = await client();
  const first = await use(c, "dub_more_languages", args);
  assert.deepEqual(first.value.would.languages, ["es", "fr"]);
  assert.equal(first.value.would.minutes_needed, 24.8);
  assert.equal(first.value.would.minutes_left, 100);
  assert.deepEqual(writes(), []);
  const confirm = first.value.confirm;
  assert.ok(!(await use(c, "dub_more_languages", { ...args, confirm })).error);
  // The minutes have moved by the second send.
  seen.data["GET /usage"] = { key_mode: "live", minutes_remaining: 75.2, unlimited: false };
  assert.ok(!(await use(c, "dub_more_languages", { ...args, confirm })).error);
  const sent = writes();
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0].body, { target_languages: ["es", "fr"] });
  assert.equal(sent[0].headers["idempotency-key"], `connector:more:${confirm}`);
  assert.equal(sent[1].headers["idempotency-key"], sent[0].headers["idempotency-key"]);
  const other = await use(c, "dub_more_languages", { ...args, target_languages: ["de"], confirm });
  assert.equal(other.value.needs_confirmation, true);
  assert.equal(writes().length, 2);
});

test("a start with no answer says it is safe to send again", async () => {
  seen.answers["POST /dubs/job_1/languages"] = [500, { error: { code: "INTERNAL", message: "no" } }];
  const args = { dub_id: "job_1", target_languages: ["de"] };
  const c = await client();
  const first = await use(c, "dub_more_languages", args);
  const result = await use(c, "dub_more_languages", { ...args, confirm: first.value.confirm });
  assert.match(result.text, /won't start them twice/);
  assert.equal(writes().length, 1);
});

test("the final file is made and checked", async () => {
  const c = await client();
  await use(c, "make_final_file", { dub_id: "job_1" });
  assert.equal((await use(c, "get_final_file", { dub_id: "job_1" })).value.status, "needed");
  assert.deepEqual(writes().map((w) => [w.method, w.path]), [["POST", "/dubs/job_1/export"]]);
});

test("an old file says so, in words that fit the switch; a missing field says nothing", async () => {
  for (const handle of [on(), make()]) {
    const c = await connect(ALL, handle);
    seen.data["GET /dubs/job_1/files"] = files;
    assert.equal((await use(c, "get_dub_files", { dub_id: "job_1" })).value.note, undefined);
    seen.data["GET /dubs/job_1/files"] = { ...files, up_to_date: true };
    assert.equal((await use(c, "get_dub_files", { dub_id: "job_1" })).value.note, undefined);
  }
  seen.data["GET /dubs/job_1/files"] = { ...files, up_to_date: false };
  const can = await use(await client(), "get_dub_files", { dub_id: "job_1" });
  assert.match(can.value.note, /changed since.*make_final_file/);
  const cannot = await use(await connect(), "get_dub_files", { dub_id: "job_1" });
  assert.match(cannot.value.note, /changed since.*Download it in Reedapt/);
});
