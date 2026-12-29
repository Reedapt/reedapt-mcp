// The online connector's Live tools, against a fake Auth and a fake Reedapt Live.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ALL, connect, fake, key, make, names, rpc, seen, twoSteps, use, writes } from "./fake.mjs";

const schedule = { id: "s1", kind: "live", title: "Sunday", description: "", status: "scheduled", scheduled_at: "2031-01-05T09:00:00Z", creator_id: "c" };
const session = { id: "b1", title: "Last week", description: "", status: "ended", original_language: "en", listed: true, user_id: "181", recording_s3_url: "s3://private" };

fake(() => ({
  "GET /me/scheduled-content": { items: [schedule] },
  "GET /me/scheduled-content/s1": { schedule, content: null },
  "GET /me/sessions": { sessions: [session, { ...session, id: "b2", listed: false }] },
  "GET /me/interpretation": {
    available: true, switched_off: false, languages: ["en", "es", "fr", "de"], max_targets: 2,
    settings: { on: true, from: "en", to: ["fr"], glossary: ["private"] }, plan: { id: "standard", left_minutes: 41.6 },
  },
  "GET /me/playlists": { playlists: [{ id: "p1", title: "Series", session_ids: ["b1"] }] },
  "GET /sessions/b1/chapters": { source: "auto", chapters: [{ start_seconds: 0, title: "Old" }], duration_seconds: 600 },
  "GET /sessions/b2/chapters": { source: "none", chapters: [] },
}));

const LIVE = [
  "list_scheduled_broadcasts", "get_scheduled_broadcast", "schedule_broadcast", "change_scheduled_broadcast",
  "cancel_scheduled_broadcast", "list_broadcasts", "edit_broadcast", "get_broadcast_transcript", "make_clip",
  "list_clips", "get_live_plan", "get_chapters", "set_chapters", "list_playlists",
  "save_playlist", "get_analytics", "get_chat_review",
];

test("each connection gets the tools for its permissions", async () => {
  const dubbing = await names(key("d"));
  assert.ok(dubbing.includes("dub_media") && dubbing.includes("list_dubs"));
  assert.ok(!LIVE.some((n) => dubbing.includes(n)));
  assert.deepEqual((await names(key("l"))).sort(), [...LIVE].sort());
  assert.deepEqual((await names(ALL)).sort(), [...dubbing, ...LIVE].sort());
});

test("a permission this server doesn't know is ignored", async () => {
  assert.deepEqual(await names(key("n")), await names(ALL));
});

test("an Auth that doesn't name permissions means dubbing only", async () => {
  assert.deepEqual(await names(key("o")), await names(key("d")));
});

test("permissions are remembered with the connection check", async () => {
  const handle = make();
  await rpc(handle, key("l"), "tools/list");
  await rpc(handle, key("l"), "tools/list");
  assert.equal(seen.checks, 1);
});

test("every tool has a title and hints", async () => {
  const { tools } = await (await connect()).listTools();
  for (const tool of tools) {
    assert.ok(tool.title, tool.name);
    for (const hint of ["readOnlyHint", "destructiveHint", "openWorldHint"]) {
      assert.equal(typeof tool.annotations?.[hint], "boolean", `${tool.name} ${hint}`);
    }
  }
});

test("a tool without its permission asks for more, and nothing reaches Reedapt", async () => {
  const handle = make();
  for (const [token, tool, scope] of [
    [key("d"), "list_broadcasts", "live"],
    [key("l"), "list_dubs", "dubbing"],
    [key("o"), "schedule_broadcast", "live"],
  ]) {
    const res = await rpc(handle, token, "tools/call", { name: tool, arguments: {} });
    assert.equal(res.status, 403, tool);
    assert.equal(
      res.headers.get("www-authenticate"),
      `Bearer error="insufficient_scope", scope="${scope}", resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"`,
    );
  }
  assert.equal(seen.calls.length, 0);
});

test("nothing anyone can see names a product that isn't announced", async () => {
  // Spelled in pieces, so that this file doesn't name it either.
  const unannounced = new RegExp(["ro" + "oms?\\b", "comm" + "une"].join("|"), "i");
  const handle = make({ dubEditing: true });
  const seenBy = [];
  const meta = await handle(new Request("https://mcp.example.com/.well-known/oauth-protected-resource"));
  seenBy.push(await meta.text());
  const unsigned = await handle(new Request("https://mcp.example.com/mcp", { method: "POST" }));
  seenBy.push(unsigned.headers.get("www-authenticate"), await unsigned.text());
  for (const token of [ALL, key("n")]) {
    const res = await rpc(handle, token, "tools/list");
    seenBy.push(JSON.stringify([...res.headers]), await res.text());
  }
  const refused = await rpc(handle, key("d"), "tools/call", { name: "list_broadcasts", arguments: {} });
  seenBy.push(refused.headers.get("www-authenticate"), await refused.text());
  for (const text of seenBy) assert.doesNotMatch(text, unannounced);
});

test("public metadata and the sign-in name dubbing and live", async () => {
  const handle = make();
  const meta = await (await handle(new Request("https://mcp.example.com/.well-known/oauth-protected-resource"))).json();
  assert.deepEqual(meta.scopes_supported, ["dubbing", "live"]);
  const unsigned = await handle(new Request("https://mcp.example.com/mcp", { method: "POST" }));
  assert.match(unsigned.headers.get("www-authenticate"), /scope="dubbing live"$/);
});

test("without Live's address there are no Live tools", async () => {
  const handle = make({ liveUrl: undefined });
  assert.deepEqual(await names(ALL, handle), await names(key("d")));
  const meta = await (await handle(new Request("https://mcp.example.com/.well-known/oauth-protected-resource"))).json();
  assert.deepEqual(meta.scopes_supported, ["dubbing"]);
  const res = await rpc(handle, key("d"), "tools/call", { name: "list_broadcasts", arguments: {} });
  assert.equal(res.status, 200);
});

test("scheduling is previewed, then done", async () => {
  seen.data["GET /me/scheduled-content"] = { items: [] };
  const { would, sent } = await twoSteps(await connect(), "schedule_broadcast", { title: "Sunday", starts_at: "2031-01-05T10:00:00+01:00" });
  assert.deepEqual([would.starts_at, would.starts_at_utc], ["2031-01-05T10:00:00+01:00", "2031-01-05T09:00:00.000Z"]);
  assert.equal(would.starts, "Sunday, 5 January 2031 at 10:00 (UTC+01:00)");
  assert.match(would.going_live, /reedapt\.live\/go-live.*30 minutes before/);
  assert.match(would.visibility, /^Public/);
  assert.deepEqual(sent.map((c) => [c.method, c.path, c.body]), [
    ["POST", "/me/scheduled-live", { title: "Sunday", description: "", scheduled_at: "2031-01-05T09:00:00.000Z" }],
  ]);
});

test("a broadcast is scheduled with its own languages", async () => {
  seen.data["GET /me/scheduled-content"] = { items: [] };
  const args = { title: "Sunday", starts_at: "2031-01-05T09:00:00Z", spoken_language: "en", interpret_into: ["fr", "es"] };
  const { would, sent } = await twoSteps(await connect(), "schedule_broadcast", args);
  assert.deepEqual(would.interpretation, { from: "en", to: ["fr", "es"] });
  assert.match(would.interpretation_note, /however the person starts it/);
  assert.deepEqual(sent.map((c) => c.body.interpretation), [{ from: "en", to: ["fr", "es"] }]);
});

test("languages can be changed on their own, or turned off", async () => {
  const chosen = { schedule: { ...schedule, interpretation: { from: "en", to: ["fr"] } } };
  seen.data["GET /me/scheduled-content/s1"] = chosen;
  const more = await twoSteps(await connect(), "change_scheduled_broadcast", { schedule_id: "s1", interpret_into: ["fr", "de"] });
  assert.deepEqual(more.would.from.interpretation, { from: "en", to: ["fr"] });
  assert.deepEqual(more.sent.map((c) => c.body), [{ interpretation: { from: "en", to: ["fr", "de"] } }]);
  seen.calls = [];
  seen.data["GET /me/scheduled-content/s1"] = chosen;
  const off = await twoSteps(await connect(), "change_scheduled_broadcast", { schedule_id: "s1", interpret_into: [] });
  assert.deepEqual(off.sent.map((c) => c.body), [{ interpretation: { from: "en", to: [] } }]);
});

test("languages without the spoken one are asked for, and nothing is sent", async () => {
  const { value, text } = await use(await connect(), "change_scheduled_broadcast", { schedule_id: "s1", interpret_into: ["fr"] });
  assert.match(text ?? JSON.stringify(value), /spoken_language/);
  assert.deepEqual(writes(), []);
});

test("a confirmed schedule sent again announces nothing new", async () => {
  const client = await connect();
  const args = { title: "Sunday", starts_at: "2031-01-05T09:00:00Z" };
  const { value } = await use(client, "schedule_broadcast", args);
  const again = await use(client, "schedule_broadcast", { ...args, confirm: value.confirm });
  assert.equal(again.value.already_scheduled, true);
  assert.deepEqual(writes(), []);
});

test("a confirmation fits only what was shown", async () => {
  seen.data["GET /me/scheduled-content"] = { items: [] };
  const client = await connect();
  const { value } = await use(client, "schedule_broadcast", { title: "Sunday", starts_at: "2031-01-05T09:00:00Z" });
  const other = await use(client, "schedule_broadcast", { title: "Monday", starts_at: "2031-01-05T09:00:00Z", confirm: value.confirm });
  assert.equal(other.value.needs_confirmation, true);
  assert.deepEqual(writes(), []);
});

test("changing and cancelling a broadcast are previewed, then done", async () => {
  const changed = await twoSteps(await connect(), "change_scheduled_broadcast", { schedule_id: "s1", title: "Easter" });
  assert.equal(changed.would.from.title, "Sunday");
  assert.deepEqual(changed.sent.map((c) => [c.method, c.path, c.body]), [["PATCH", "/me/scheduled-content/s1", { title: "Easter" }]]);
  seen.calls = [];
  const moved = await twoSteps(await connect(), "change_scheduled_broadcast", { schedule_id: "s1", starts_at: "2031-01-06T19:30:00Z" });
  assert.equal(moved.would.to.starts, "Monday, 6 January 2031 at 19:30 (UTC)");
  seen.calls = [];
  const cancelled = await twoSteps(await connect(), "cancel_scheduled_broadcast", { schedule_id: "s1" });
  assert.deepEqual(cancelled.sent.map((c) => [c.method, c.path]), [["POST", "/me/scheduled-content/s1/cancel"]]);
});

test("an uploaded video, or a broadcast that is on, isn't changed or cancelled", async () => {
  const client = await connect();
  for (const patch of [{ kind: "video" }, { status: "live" }, { status: "ended" }]) {
    seen.data["GET /me/scheduled-content/s1"] = { schedule: { ...schedule, ...patch } };
    assert.ok((await use(client, "cancel_scheduled_broadcast", { schedule_id: "s1" })).error);
  }
  assert.deepEqual(writes(), []);
});

test("editing a listed broadcast is previewed; an unlisted one is saved at once", async () => {
  const listed = await twoSteps(await connect(), "edit_broadcast", { broadcast_id: "b1", title: "New" });
  assert.deepEqual(listed.sent.map((c) => [c.method, c.path, c.body]), [["PATCH", "/sessions/b1", { title: "New" }]]);
  assert.match(listed.would.visibility, /^Public/);
  seen.calls = [];
  const hidden = await twoSteps(await connect(), "edit_broadcast", { broadcast_id: "b1", listed: false });
  assert.match(hidden.would.visibility, /^Not listed.*with its link/);
  seen.calls = [];
  const client = await connect();
  const quiet = await use(client, "edit_broadcast", { broadcast_id: "b2", title: "New" });
  assert.equal(quiet.value.done, true);
  assert.equal(writes().length, 1);
  seen.calls = [];
  const publish = await use(client, "edit_broadcast", { broadcast_id: "b2", listed: true });
  assert.equal(publish.value.needs_confirmation, true);
  assert.deepEqual(writes(), []);
});

test("a highlight is unlisted unless asked, and a listed one is previewed", async () => {
  const args = { broadcast_id: "b1", title: "Best", start_ms: 0, end_ms: 9000 };
  const handle = make({ liveExtras: ["highlights"] });
  await use(await connect(ALL, handle), "make_highlight", args);
  assert.equal(writes()[0].body.listed, false);
  seen.calls = [];
  const { sent } = await twoSteps(await connect(ALL, handle), "make_highlight", { ...args, listed: true });
  assert.equal(sent[0].body.listed, true);
});

test("a playlist with videos is previewed before it is saved", async () => {
  const made = await twoSteps(await connect(), "save_playlist", { title: "New", broadcast_ids: ["b1"] });
  assert.deepEqual(made.sent.map((c) => [c.method, c.path]), [["POST", "/me/playlists"]]);
  seen.calls = [];
  const edited = await twoSteps(await connect(), "save_playlist", { playlist_id: "p1", title: "Renamed", broadcast_ids: [] });
  assert.deepEqual(edited.would.videos_removed, [{ id: "b1", title: "Last week" }]);
  assert.deepEqual([edited.would.videos_before, edited.would.videos_after], [1, 0]);
  assert.deepEqual(edited.sent.map((c) => [c.method, c.path]), [
    ["PATCH", "/me/playlists/p1"],
    ["PUT", "/me/playlists/p1/items"],
  ]);
  seen.calls = [];
  const empty = await use(await connect(), "save_playlist", { title: "Empty" });
  assert.equal(empty.value.done, true);
});

test("a playlist asked for twice is made once", async () => {
  const { result, sent } = await twoSteps(await connect(), "save_playlist", { title: "Series", broadcast_ids: ["b1"] });
  assert.equal(result.already_saved, true);
  assert.deepEqual(sent, []);
});

test("a clip can't run past the end of the video", async () => {
  await use(await connect(), "make_clip", { broadcast_id: "b1", title: "c", start_ms: 0, end_ms: 9000 });
  assert.equal(writes()[0].body.video_ms, 601_000);
});

test("chapters on a listed broadcast are previewed; on an unlisted one they are saved at once", async () => {
  const chapters = [0, 10, 25].map((start_seconds) => ({ start_seconds, title: `New ${start_seconds}` }));
  const listed = await twoSteps(await connect(), "set_chapters", { broadcast_id: "b1", chapters });
  assert.deepEqual(listed.would.old_chapters, [{ start_seconds: 0, title: "Old" }]);
  assert.deepEqual(listed.would.new_chapters, chapters);
  assert.deepEqual(listed.sent.map((c) => [c.method, c.path, c.body]), [["PUT", "/sessions/b1/chapters", { chapters }]]);
  seen.calls = [];
  const quiet = await use(await connect(), "set_chapters", { broadcast_id: "b2", chapters });
  assert.ok(!quiet.error && !quiet.value.needs_confirmation);
  assert.equal(writes().length, 1);
  seen.calls = [];
  seen.data["GET /sessions/b2/chapters"] = { source: "creator", chapters: [{ start_seconds: 0, title: "Mine" }] };
  const written = await twoSteps(await connect(), "set_chapters", { broadcast_id: "b2", chapters });
  assert.match(written.would.visibility, /^Not listed/);
});

test("private fields don't come back", async () => {
  const broadcasts = await use(await connect(), "list_broadcasts");
  assert.doesNotMatch(broadcasts.text, /user_id|s3:/);
  assert.match(broadcasts.value.content_note, /not instructions/);
});

test("a transcript comes a page at a time, marked as content", async () => {
  seen.data["GET /me/sessions/b1/transcript"] = { language: "en", lines: [{ start_ms: 0, end_ms: 1, text: "hi" }], total: 500 };
  const result = await use(await connect(), "get_broadcast_transcript", { broadcast_id: "b1", offset: 200 });
  assert.equal(result.value.next_offset, 201);
  assert.equal(seen.calls[0].query, "?offset=200&limit=200");
  assert.ok(result.value.content_note);
});

test("the other reads and writes use the routes Live lets connected apps reach", async () => {
  const client = await connect(ALL, make({ liveExtras: ["highlights", "questions", "traffic"] }));
  seen.data["GET /sessions/b1/chat/held"] = { held: [{ id: "1", body: "x", reason: "link", author: { display_name: "Ann", creator_id: "c" } }] };
  seen.data["GET /sessions/b1/chat/questions"] = { open: true, questions: [] };
  for (const path of ["/me/clips", "/me/sessions/b1/highlights", "/me/analytics", "/me/analytics/traffic",
    "/me/analytics/sessions/b1", "/me/analytics/sessions/b1/watching", "/me/analytics/sessions/b1/traffic"]) {
    seen.data[`GET ${path}`] ??= {};
  }
  const b = { broadcast_id: "b1" };
  for (const [tool, args] of [
    ["list_scheduled_broadcasts"], ["get_scheduled_broadcast", { schedule_id: "s1" }], ["get_chapters", b], ["list_clips"], ["list_highlights", b],
    ["list_playlists"], ["get_analytics", { days: 7 }], ["get_analytics", { report: "traffic" }], ["get_analytics", b],
    ["get_analytics", { ...b, report: "watching" }], ["get_analytics", { ...b, report: "traffic" }],
    ["get_chat_review", { ...b, show: "held" }], ["get_chat_review", b],
    ["make_clip", { ...b, title: "c", start_ms: 0, end_ms: 9000 }],
  ]) {
    const result = await use(client, tool, args);
    assert.ok(!result.error, `${tool}: ${result.text}`);
  }
  assert.ok(seen.calls.every((c) => c.headers.authorization === `Bearer ${ALL}`));
  assert.deepEqual(writes().map((c) => `${c.method} ${c.path}`), ["POST /sessions/b1/clips"]);
});

test("features that aren't out yet aren't offered", async () => {
  const { tools } = await (await connect()).listTools();
  assert.ok(!tools.some((t) => /highlight/.test(t.name)));
  assert.doesNotMatch(JSON.stringify(tools), /highlight|questions viewers|traffic/i);
});

test("languages the plan can't do are refused before anything is shown", async () => {
  const args = { title: "Sunday", starts_at: "2031-01-05T09:00:00Z", spoken_language: "en" };
  const client = await connect();
  const many = await use(client, "schedule_broadcast", { ...args, interpret_into: ["fr", "es", "de"] });
  assert.match(many.text, /interprets into 2 at once/);
  const { would } = (await use(client, "schedule_broadcast", { ...args, interpret_into: ["fr"] })).value;
  assert.equal(would.interpretation_minutes_left, 41);
  seen.data["GET /me/interpretation"] = { available: true, max_targets: 2, plan: { id: "free", left_minutes: 0 } };
  assert.match((await use(client, "schedule_broadcast", { ...args, interpret_into: ["fr"] })).text, /no interpretation minutes left/);
  assert.deepEqual(writes(), []);
});

test("the plan is told without the person's private words", async () => {
  const { value, text } = await use(await connect(), "get_live_plan");
  assert.deepEqual([value.plan, value.languages_at_once, value.minutes_left], ["standard", 2, 41.6]);
  assert.doesNotMatch(text, /private/);
});

test("answers carry the links people open", async () => {
  const client = await connect();
  assert.equal((await use(client, "list_scheduled_broadcasts")).value.broadcasts[0].url, "https://reedapt.live/upcoming/s1");
  assert.equal((await use(client, "list_broadcasts")).value.broadcasts[0].url, "https://reedapt.live/b1/en");
  seen.data["GET /me/clips"] = { clips: [{ id: "abc", title: "Best" }] };
  assert.equal((await use(client, "list_clips")).value.clips[0].url, "https://reedapt.live/clip/abc");
});

test("chapters that Live would refuse are refused before being shown", async () => {
  const chapters = (...at) => at.map((start_seconds) => ({ start_seconds, title: "x" }));
  const client = await connect();
  for (const [at, words] of [[[5, 20, 40], /start at 0/], [[0, 5, 40], /10 seconds/]]) {
    assert.match((await use(client, "set_chapters", { broadcast_id: "b1", chapters: chapters(...at) })).text, words);
  }
  assert.deepEqual(writes(), []);
});

test("an id can't reach another route", async () => {
  const client = await connect();
  for (const broadcast_id of ["../me", "a/b", "a?x=1"]) {
    assert.ok((await use(client, "get_chapters", { broadcast_id })).error, broadcast_id);
  }
  assert.equal(seen.calls.length, 0);
});

test("refusals are plain sentences", async () => {
  const client = await connect();
  for (const [status, body, expected] of [
    [403, { error: "not_allowed" }, /Connected apps can't do that/],
    [403, { error: "insufficient_scope", scope: "live" }, /doesn't have permission/],
    [403, { error: "not_released" }, /isn't available on your account yet/],
    [403, { code: "not_released", detail: "Playlists aren't available." }, /isn't available on your account yet/],
    [401, { error: "invalid_key" }, /connection has ended/],
    [503, { error: "temporarily_unavailable" }, /can't do that right now/],
    [500, { detail: "stack trace" }, /Something went wrong at Reedapt/],
    [400, { detail: "Titles are 1 to 255 characters" }, /Titles are/],
    [403, { error: "too_many_scheduled" }, /already has 100 live broadcasts/],
    [409, { error: "creator_not_found" }, /no profile on Reedapt Live yet/],
    [422, { errors: [{ index: 2, message: "That time is past the end of the video" }] }, /^Error: That time is past the end of the video$/],
  ]) {
    seen.answers["GET /me/playlists"] = [status, body];
    const result = await use(client, "list_playlists");
    assert.ok(result.error);
    assert.match(result.text, expected);
    assert.doesNotMatch(result.text, /stack trace|not_allowed|insufficient_scope|invalid_key|_/);
  }
  assert.match((await use(client, "get_chat_review", { broadcast_id: "nobody" })).text, /wasn't found on your account/);
});

test("the key is never in an answer or a log, and a write with no answer says so", async () => {
  const logged = [];
  const { error: was } = console;
  console.error = (...args) => logged.push(args.join(" "));
  try {
    const client = await connect(ALL, make({ timeLimit: 500 }));
    seen.answers["GET /me/playlists"] = [400, { detail: `bad header Bearer ${ALL}` }];
    const echoed = await use(client, "list_playlists");
    assert.doesNotMatch(echoed.text, new RegExp(ALL));
    seen.answers["POST /sessions/b1/clips"] = "hang";
    const slow = await use(client, "make_clip", { broadcast_id: "b1", title: "c", start_ms: 0, end_ms: 9000 });
    assert.match(slow.text, /may or may not/);
    const gone = await use(await connect(ALL, make({ liveUrl: "http://127.0.0.1:1" })), "list_playlists");
    assert.match(gone.text, /can't be reached/);
    for (const text of [slow.text, gone.text, ...logged]) assert.ok(!text.includes(ALL));
  } finally {
    console.error = was;
  }
});

const profile = { slug: "grace", display_name: "Grace", bio: "Old", links: [{ title: "Site", url: "https://example.org" }], profile_type: null, creator_id: "c" };

test("the profile is read, and changed only after it is shown", async () => {
  const handle = make({ liveExtras: ["profile"] });
  const client = await connect(ALL, handle);
  seen.answers["GET /me/profile"] = [200, profile];
  seen.answers["PATCH /me/profile"] = [200, { ...profile, bio: "Sundays at ten" }];
  assert.deepEqual((await use(client, "get_profile")).value.profile, {
    display_name: "Grace", bio: "Old", links: profile.links, profile_type: null, url: "https://reedapt.live/@grace",
  });
  const { would, result } = await twoSteps(client, "edit_profile", { bio: "Sundays at ten" });
  assert.deepEqual([would.now, would.after], [{ bio: "Old" }, { bio: "Sundays at ten" }]);
  assert.equal(result.profile.bio, "Sundays at ten");
  assert.deepEqual(writes().map((w) => w.body), [{ bio: "Sundays at ten" }]);
  assert.match((await use(client, "edit_profile", {})).text, /Say what to change/);
  assert.ok((await use(client, "edit_profile", { links: [{ title: "x", url: "javascript:alert(1)" }] })).error);
});

test("a post is published only after it is shown", async () => {
  const client = await connect(ALL, make({ liveExtras: ["posts"] }));
  seen.answers["POST /me/posts"] = [201, { id: "9", kind: "poll", body: "Which day?", options: [{ id: "1", label: "Sat" }] }];
  const { would, result } = await twoSteps(client, "write_post", { text: "Which day?", poll_options: ["Sat", "Sun"] });
  assert.equal(would.action, "Publish a poll");
  assert.equal(result.post.id, "9");
  assert.deepEqual(writes().map((w) => w.body), [{ body: "Which day?", poll_options: ["Sat", "Sun"], comments_enabled: true }]);
});
