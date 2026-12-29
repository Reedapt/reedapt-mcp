// The online connector's tools for naming dubs and keeping them in folders.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ALL, connect, fake, make, seen, twoSteps, use, writes } from "./fake.mjs";

const folder = (id, more) => ({ id, name: id, role: "owner", owner_name: null, dubs: 0, dub_ids: [], shared_with: 0, ...more });
fake(() => ({
  "GET /folders": {
    folders: [
      folder("mine"),
      folder("team", { shared_with: 3, dubs: 1, dub_ids: ["job_2"] }),
      folder("theirs", { role: "viewer", owner_name: "Ada", shared_with: null }),
    ],
  },
  "GET /folders/mine/dubs": { data: [], has_more: false },
}));
const client = () => connect(ALL, make({ dubEditing: true }));

test("a dub is renamed", async () => {
  const c = await client();
  assert.ok(!(await use(c, "rename_dub", { dub_id: "job_1", name: " Easter " })).error);
  assert.deepEqual(writes().map((w) => [w.method, w.path, w.body]), [["PATCH", "/dubs/job_1", { name: "Easter" }]]);
  assert.ok((await use(c, "rename_dub", { dub_id: "job_1", name: "  " })).error);
});

test("folders are listed without every dub's id, and read", async () => {
  const c = await client();
  const { value } = await use(c, "list_folders");
  assert.ok(value.content_note);
  assert.deepEqual(value.folders.map((f) => [f.id, f.yours, f.dub_ids]), [["mine", true, undefined], ["team", true, undefined], ["theirs", false, undefined]]);
  assert.equal((await use(c, "list_folder_dubs", { folder_id: "mine", limit: 5 })).value.has_more, false);
  assert.equal(seen.calls.at(-1).query, "?limit=5&offset=0");
});

test("a folder is made, or renamed", async () => {
  const c = await client();
  seen.answers["POST /folders"] = [201, folder("new")];
  seen.answers["PATCH /folders/mine"] = [200, folder("mine", { name: "Sermons" })];
  assert.equal((await use(c, "save_folder", { name: "new" })).value.id, "new");
  assert.equal((await use(c, "save_folder", { name: "Sermons", folder_id: "mine" })).value.name, "Sermons");
  seen.answers["POST /folders"] = [409, { error: { code: "FOLDER_NAME_TAKEN", message: "You already have a folder with this name." } }];
  assert.match((await use(c, "save_folder", { name: "new" })).text, /already have a folder/);
});

test("dubs move at once when nobody else is affected", async () => {
  const c = await client();
  assert.ok(!(await use(c, "move_dubs", { dub_ids: ["job_1", "job_1"], folder_id: "mine" })).error);
  assert.ok(!(await use(c, "move_dubs", { dub_ids: ["job_1"] })).error);
  assert.deepEqual(writes().map((w) => w.body), [{ dub_ids: ["job_1"], folder_id: "mine" }, { dub_ids: ["job_1"], folder_id: null }]);
});

test("moving into or out of a shared folder is asked about first", async () => {
  const into = await twoSteps(await client(), "move_dubs", { dub_ids: ["job_1"], folder_id: "team" });
  assert.equal(into.would.people_who_can_open_them_after, 3);
  seen.calls = [];
  const out = await twoSteps(await client(), "move_dubs", { dub_ids: ["job_2"] });
  assert.deepEqual(out.would.shared_folders_they_leave, [{ name: "team", people_who_lose_them: 3 }]);
});

test("someone else's folder and an unknown one are refused before anything is sent", async () => {
  const c = await client();
  assert.match((await use(c, "move_dubs", { dub_ids: ["job_1"], folder_id: "theirs" })).text, /someone else/);
  assert.match((await use(c, "move_dubs", { dub_ids: ["job_1"], folder_id: "gone" })).text, /no folder/);
  assert.deepEqual(writes(), []);
});

const failed = { id: "job_9", name: "talk.mp4", status: "failed", target_language: "fr", duration_minutes: 12, error: { code: "PROCESSING_TIMEOUT", message: "It took too long." } };
const usage = { unlimited: false, minutes_remaining: 40 };

test("a failed dub is tried again only after its minutes are shown", async () => {
  seen.answers["GET /dubs/job_9"] = [200, failed];
  seen.answers["GET /usage"] = [200, usage];
  seen.answers["POST /dubs/job_9/retry"] = [200, { ...failed, status: "queued", error: null }];
  const { would, result: done } = await twoSteps(await client(), "retry_dub", { dub_id: "job_9" });
  assert.deepEqual([would.minutes_needed, would.minutes_left, would.why_it_failed], [12, 40, "It took too long."]);
  assert.equal(done.status, "queued");
  assert.deepEqual(writes().map((w) => w.path), ["/dubs/job_9/retry"]);
});

test("a dub that didn't fail isn't tried again, and a refusal is passed on", async () => {
  const c = await client();
  seen.answers["GET /dubs/job_1"] = [200, { ...failed, id: "job_1", status: "completed" }];
  assert.match((await use(c, "retry_dub", { dub_id: "job_1" })).text, /completed/);
  assert.deepEqual(writes(), []);
  seen.answers["GET /dubs/job_9"] = [200, failed];
  seen.answers["GET /usage"] = [200, usage];
  seen.answers["POST /dubs/job_9/retry"] = [409, { error: { code: "NO_SPEECH", message: "We couldn't hear anyone speaking." } }];
  const { value } = await use(c, "retry_dub", { dub_id: "job_9" });
  assert.match((await use(c, "retry_dub", { dub_id: "job_9", confirm: value.confirm })).text, /couldn't hear anyone/);
});

test("sharing names the person and what they can do first", async () => {
  seen.answers["POST /folders/mine/share"] = [200, { email: "ada@example.com", role: "editor", email_sent: true, link: "https://dub.example.com/join/x" }];
  const { would, result: done } = await twoSteps(await client(), "share", { folder_id: "mine", email: "Ada@Example.com", can_edit: true });
  assert.deepEqual([would.folder, would.email, would.they_can], ["mine", "ada@example.com", "Open it and change it"]);
  assert.equal(done.link, undefined);
  assert.deepEqual(writes().map((w) => w.body), [{ email: "ada@example.com", role: "editor" }]);
});

test("a dub's link is handed over only when the email didn't go", async () => {
  seen.answers["GET /dubs/job_1"] = [200, { ...failed, id: "job_1", status: "completed" }];
  seen.answers["POST /dubs/job_1/share"] = [200, { email: "a@example.com", role: "viewer", email_sent: false, link: "https://dub.example.com/join/x" }];
  const { result: done } = await twoSteps(await client(), "share", { dub_id: "job_1", email: "a@example.com" });
  assert.equal(done.link, "https://dub.example.com/join/x");
});

test("sharing refuses both, neither, someone else's folder and an unfinished dub", async () => {
  const c = await client();
  const email = "a@example.com";
  assert.match((await use(c, "share", { email })).text, /not both/);
  assert.match((await use(c, "share", { email, dub_id: "job_1", folder_id: "mine" })).text, /not both/);
  assert.match((await use(c, "share", { email, folder_id: "theirs" })).text, /someone else/);
  seen.answers["GET /dubs/job_9"] = [200, failed];
  assert.match((await use(c, "share", { email, dub_id: "job_9" })).text, /finished/);
  assert.deepEqual(writes(), []);
});

test("a folder is downloaded as one file", async () => {
  seen.answers["POST /folders/mine/download"] = [200, { status: "preparing", count: 2, waiting: 1 }];
  assert.equal((await use(await client(), "download_folder", { folder_id: "mine" })).value.status, "preparing");
});
