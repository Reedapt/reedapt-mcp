// Reedapt Live tools for the online connector: scheduled and past broadcasts, what is made from them,
// playlists, analytics and chat.
import { z } from "zod";
import { ASK_FIRST, Register, TwoStep, WRITTEN_BY_OTHERS, changes, confirmArg, fromPeople } from "./confirm.js";
import { LiveApi, id, page, pick, spelled, when } from "./live-api.js";
import { pictureArgs, pictureFrom, savePicture } from "./picture.js";
import { READS, run } from "./tools.js";

const TRANSCRIPT_PAGE = 200;
const LIST_PAGE = 20;

const SCHEDULE = ["id", "kind", "title", "description", "scheduled_at", "status", "session_id", "started_at", "ended_at", "failure_code", "interpretation", "air_when_ready"] as const;
const BROADCAST = [
  "id", "title", "description", "status", "listed", "kind", "languages", "original_language", "started_at",
  "ended_at", "created_at", "recording_status", "views", "likes", "comments", "held_for_review",
] as const;
const CLIP = ["id", "title", "start_ms", "end_ms", "session_id", "session_title", "created_at"] as const;

/** Parts of the tools for Live features that aren't out for everyone. */
export const LIVE_EXTRAS = ["highlights", "questions", "traffic", "profile", "posts", "go-live", "camera", "air-dub", "collaborators", "trim", "end-screens", "restreaming", "moderation", "thumbnails", "next-broadcast", "redirect", "recaps", "markers", "reminder-line", "alert-message", "notifications", "videos", "publish-dubs", "comments", "schedule-picture", "repeats"] as const;
export type LiveExtra = (typeof LIVE_EXTRAS)[number];
/** These show only to people their release reaches, so the team can try them while the connector is open to everyone. */
const EXTRA_RELEASES: Partial<Record<LiveExtra, string>> = {
  posts: "community-posts",
  "go-live": "connector-go-live",
  camera: "connector-go-live",
  "air-dub": "connector-go-live",
  collaborators: "live-collaborators",
  trim: "replay-trim",
  "end-screens": "end-screens",
  restreaming: "restreaming",
  "next-broadcast": "next-broadcast",
  redirect: "live-redirect",
  recaps: "sermon-recaps",
  markers: "replay-highlights",
  "reminder-line": "reminder-emails",
  "alert-message": "live-alerts",
  videos: "video-upload",
  "publish-dubs": "connector-go-live",
  repeats: "connector-go-live",
};
// Everything from here on is still being released to connected apps, whatever its own release says.
const MORE: readonly LiveExtra[] = LIVE_EXTRAS.slice(LIVE_EXTRAS.indexOf("air-dub"));
/** The releases a person needs, all of them, before they see an extra. */
export const releasesFor = (extra: LiveExtra): string[] => [EXTRA_RELEASES[extra], MORE.includes(extra) ? "connector-more" : undefined].filter((r) => r !== undefined);
export const isLiveExtra = (name: string): name is LiveExtra => (LIVE_EXTRAS as readonly string[]).includes(name);

const SITE = "https://reedapt.live";
const GO_LIVE =
  "The person starts it themselves, from https://reedapt.live/go-live or their streaming software, between 30 minutes before the start time and 2 hours after. Outside that it isn't counted as this broadcast. Their stream key is on that page: never ask for it.";

export const showSchedule = (s: any) => ({ ...pick(s, SCHEDULE), ...(s?.id && { url: `${SITE}/upcoming/${s.id}` }) });
export const showBroadcast = (s: any) => ({
  ...pick(s, BROADCAST),
  ...(s?.id && s.original_language && { url: `${SITE}/${s.id}/${String(s.original_language).toLowerCase()}` }),
});
const showClip = (c: any) => ({ ...pick(c, CLIP), ...(c?.id && { url: `${SITE}/clip/${c.id}` }) });

const PROFILE = ["display_name", "bio", "links", "profile_type"] as const;
const showProfile = (p: any) => ({ ...pick(p, PROFILE), ...(p?.slug && { url: `${SITE}/@${p.slug}` }) });

export const PUBLIC = "Public. It is listed on Reedapt Live and anyone can see it.";
const UNLISTED = "Not listed on Reedapt Live. Anyone with its link can still watch it.";
export const REMINDERS = "Followers and people who asked to be reminded may get an email. How many isn't known here.";

export const broadcastId = id("The broadcast's id, from list_broadcasts.");
const scheduleId = id("The scheduled broadcast's id, from list_scheduled_broadcasts.");
export const title = z.string().trim().min(1).max(255);
export const description = z.string().trim().max(5000);
const offset = z.number().int().min(0).default(0);
const limit = z.number().int().min(1).max(100).default(LIST_PAGE);
const ms = z.number().int().min(0);

/** The languages Live hears and speaks. Live has the final word. */
const language = z.enum(["ar", "de", "en", "es", "fr", "it", "ja", "ko", "pt", "ru", "zh"]);
export const spoken = language.describe("The language spoken in the broadcast. Live doesn't detect it: ask the person, but only when interpret_into is given.");
export const into = z
  .array(language)
  .max(5)
  .describe("Languages to interpret it into live, as many as the plan allows (get_live_plan). An empty list airs the original alone. Leave out to follow the person's own interpretation settings.");
export const LANGUAGES_START = "These languages start with the broadcast, however the person starts it. They have nothing more to choose.";

/** What the person's Live plan allows and has left. */
async function plan(api: LiveApi) {
  const found = await api.get("/me/interpretation");
  const { plan: bought, settings } = found;
  return {
    interpretation_available: found.available === true && !found.switched_off,
    languages: found.languages ?? [],
    languages_at_once: found.max_targets ?? null,
    plan: bought?.id ?? null,
    minutes_left: bought?.left_minutes ?? "No limit",
    usual_settings: settings ? pick(settings, ["on", "from", "to"]) : null,
  };
}

/** Refuses languages the plan can't do before anything is shown, and says what is left. */
export async function checkPlan(api: LiveApi, to: string[] | undefined) {
  if (!to?.length) return {};
  const now = await plan(api);
  if (!now.interpretation_available) throw new Error("Live interpretation isn't available on this account right now. Leave the languages out.");
  if (now.languages_at_once !== null && to.length > now.languages_at_once) {
    throw new Error(`This account's plan interprets into ${now.languages_at_once} at once. Choose fewer.`);
  }
  if (typeof now.minutes_left === "number" && now.minutes_left <= 0) {
    throw new Error("This account has no interpretation minutes left, so the broadcast would air in its original language only. Tell the person; plans are in Reedapt Live.");
  }
  return { interpretation_minutes_left: Math.floor(Number(now.minutes_left)) || now.minutes_left };
}

/** The languages as Live takes them, or undefined to leave them as they are. */
export function interpretation(from: string | undefined, to: string[] | undefined, now?: { from: string; to: string[] }) {
  if (from === undefined && to === undefined) return undefined;
  const chosen = { from: from ?? now?.from, to: to ?? now?.to };
  if (!chosen.from) throw new Error("Say which language is spoken in the broadcast (spoken_language).");
  if (!chosen.to) throw new Error("Say which languages to interpret into (interpret_into).");
  return chosen;
}

const path = (id: string) => `/me/scheduled-content/${id}`;

async function scheduled(api: LiveApi, scheduleId: string): Promise<any> {
  return (await api.get(path(scheduleId))).schedule;
}

const WAITING = ["awaiting_upload", "preparing", "ready_for_confirmation"];

/** A broadcast that can still be changed or cancelled. `videos`: including a video that airs by itself. */
async function upcomingLive(api: LiveApi, scheduleId: string, videos: boolean): Promise<any> {
  const schedule = await scheduled(api, scheduleId);
  if (videos && schedule.kind === "video" && WAITING.includes(schedule.status)) return schedule;
  if (schedule.kind !== "live" && !videos) throw new Error("That is an uploaded video set to air. Change it in Reedapt: connected apps can't.");
  if (schedule.status === "live") throw new Error(videos ? "That broadcast is live now. End it with end_broadcast." : "That broadcast is live now. End it from Reedapt.");
  if (schedule.status !== "scheduled" && schedule.status !== "cancelled") throw new Error("That broadcast is already over.");
  return schedule;
}

export const future = (time: string) => {
  if (Date.parse(time) <= Date.now()) throw new Error("The start time must be in the future.");
  return new Date(time).toISOString();
};

export async function broadcasts(api: LiveApi): Promise<any[]> {
  return (await api.get("/me/sessions", { include: "scheduled" })).sessions ?? [];
}

export async function ownBroadcast(api: LiveApi, broadcastId: string): Promise<any> {
  const found = (await broadcasts(api)).find((s) => s.id === broadcastId);
  if (!found) throw new Error("That broadcast wasn't found on your account.");
  return found;
}

export function addLiveTools(server: Register, live: () => LiveApi, twoStep: TwoStep, extras: ReadonlySet<LiveExtra>): void {
  server.registerTool(
    "get_live_plan",
    {
      title: "Get the Live plan",
      description:
        "What the account's Reedapt Live plan includes: whether live interpretation is available, the languages it can interpret between, how many at once, the minutes left, and the person's usual settings. These minutes are separate from dubbing minutes. Check it before offering interpretation.",
      annotations: READS,
    },
    () => run(() => plan(live())),
  );

  server.registerTool(
    "list_scheduled_broadcasts",
    {
      title: "List scheduled broadcasts",
      description: "The account's broadcasts on Reedapt Live that are coming up (soonest first) or, with when past, those already over or cancelled." + WRITTEN_BY_OTHERS,
      inputSchema: {
        when: z.enum(["upcoming", "past"]).default("upcoming"),
        limit,
        cursor: z.string().max(200).optional().describe("next_cursor from the last call, for more."),
      },
      annotations: READS,
    },
    ({ when, limit, cursor }) =>
      run(async () => {
        const found = await live().get("/me/scheduled-content", { status: when, limit, cursor });
        return fromPeople({
          broadcasts: (found.items ?? []).map(showSchedule),
          next_cursor: found.next_cursor ?? null,
        });
      }),
  );

  server.registerTool(
    "get_scheduled_broadcast",
    {
      title: "Get a scheduled broadcast",
      description: "One scheduled broadcast: title, description, start time, status and, if chosen, its interpretation languages." + WRITTEN_BY_OTHERS,
      inputSchema: { schedule_id: scheduleId },
      annotations: READS,
    },
    ({ schedule_id }) => run(async () => fromPeople({ broadcast: showSchedule(await scheduled(live(), schedule_id)) })),
  );

  server.registerTool(
    "schedule_broadcast",
    {
      title: "Schedule a live broadcast",
      description:
        "Announces a live broadcast on Reedapt Live for a date and time. It is public at once: a scheduled broadcast can't be private or unlisted. To repeat one every week, schedule each date. " +
        GO_LIVE +
        ASK_FIRST,
      inputSchema: {
        title,
        description: description.optional(),
        starts_at: when,
        spoken_language: spoken.optional(),
        interpret_into: into.optional(),
        ...(extras.has("thumbnails") && pictureArgs),
        confirm: confirmArg,
      },
      annotations: changes(false, false),
      ...(extras.has("thumbnails") && { _meta: { "openai/fileParams": ["picture"] } }),
    },
    ({ title, description = "", starts_at, spoken_language, interpret_into, picture, picture_url, confirm }) =>
      run(async () => {
        const api = live();
        const at = future(starts_at);
        const languages = interpretation(spoken_language, interpret_into);
        const left = await checkPlan(api, languages?.to);
        const cover = pictureFrom(picture, picture_url);
        const would = {
          action: "Schedule a live broadcast",
          title,
          description,
          starts: spelled(starts_at),
          starts_at,
          starts_at_utc: at,
          ...(languages && { interpretation: languages, interpretation_note: LANGUAGES_START }),
          ...(cover && { picture: cover.source }),
          visibility: PUBLIC,
          emails: REMINDERS,
          going_live: GO_LIVE,
        };
        return twoStep("schedule_broadcast", would, confirm, async () => {
          // The same confirmation sent twice announces one broadcast.
          const upcoming = await api.get("/me/scheduled-content", { status: "upcoming", limit: 100 });
          const same = (upcoming.items ?? []).find(
            (s: any) => s.kind === "live" && s.status === "scheduled" && s.title === title && Date.parse(s.scheduled_at) === Date.parse(at),
          );
          if (same) return { done: true, already_scheduled: true, broadcast: showSchedule(same) };
          const thumbnail_id = cover && (await savePicture(api, cover));
          const made = await api.send("POST", "/me/scheduled-live", { title, description, scheduled_at: at, interpretation: languages, thumbnail_id });
          return { done: true, broadcast: showSchedule(made), going_live: GO_LIVE };
        }, left);
      }),
  );

  server.registerTool(
    "change_scheduled_broadcast",
    {
      title: "Change a scheduled broadcast",
      description: "Changes the title, description, start time or interpretation languages of a live broadcast that hasn't started. It is public, so people see the change." + ASK_FIRST,
      inputSchema: {
        schedule_id: scheduleId,
        title: title.optional(),
        description: description.optional(),
        starts_at: when.optional(),
        spoken_language: spoken.optional(),
        interpret_into: into.optional(),
        confirm: confirmArg,
      },
      annotations: changes(true, true),
    },
    ({ schedule_id, title, description, starts_at, spoken_language, interpret_into, confirm }) =>
      run(async () => {
        const api = live();
        if ([title, description, starts_at, spoken_language, interpret_into].every((v) => v === undefined)) {
          throw new Error("Say what to change: title, description, starts_at or the languages.");
        }
        const scheduled_at = starts_at === undefined ? undefined : future(starts_at);
        const now = await upcomingLive(api, schedule_id, extras.has("go-live"));
        if (now.status === "cancelled") throw new Error("That broadcast was cancelled.");
        const languages = interpretation(spoken_language, interpret_into, now.interpretation);
        const left = await checkPlan(api, languages?.to);
        const change = { title, description, scheduled_at, interpretation: languages };
        const would = {
          action: "Change a scheduled broadcast",
          broadcast: now.title,
          schedule_id,
          from: { title: now.title, description: now.description ?? "", starts_at_utc: now.scheduled_at, interpretation: now.interpretation },
          to: JSON.parse(
            JSON.stringify({ title, description, starts: starts_at && spelled(starts_at), starts_at, starts_at_utc: scheduled_at, interpretation: languages }),
          ),
          ...(languages && { interpretation_note: LANGUAGES_START }),
          visibility: PUBLIC,
          emails: starts_at === undefined ? "No email is sent for this change." : REMINDERS,
        };
        return twoStep("change_scheduled_broadcast", would, confirm, async () => ({
          done: true,
          broadcast: showSchedule(await api.send("PATCH", path(schedule_id), change)),
        }), left);
      }),
  );

  server.registerTool(
    "cancel_scheduled_broadcast",
    {
      title: "Cancel a scheduled broadcast",
      description: "Calls off a live broadcast that hasn't started. This can't be undone." + ASK_FIRST,
      inputSchema: { schedule_id: scheduleId, confirm: confirmArg },
      annotations: changes(true, true),
    },
    ({ schedule_id, confirm }) =>
      run(async () => {
        const api = live();
        const now = await upcomingLive(api, schedule_id, extras.has("go-live"));
        if (now.status === "cancelled") return { done: true, already_cancelled: true };
        const would = {
          action: "Cancel a scheduled broadcast",
          broadcast: now.title,
          schedule_id,
          starts_at_utc: now.scheduled_at,
          visibility: "It leaves the public list. People with its link see that it was called off.",
          emails: REMINDERS,
          can_be_undone: false,
        };
        return twoStep("cancel_scheduled_broadcast", would, confirm, async () => ({
          done: true,
          broadcast: showSchedule(await api.send("POST", `${path(schedule_id)}/cancel`)),
        }));
      }),
  );

  server.registerTool(
    "list_broadcasts",
    {
      title: "List broadcasts",
      description:
        "The account's broadcasts on Reedapt Live, newest first, with their status (ended for past ones), whether each is publicly listed, views, and the link to watch it. Videos the person uploaded to Live aren't in this list: they are at https://reedapt.live/studio/content." +
        WRITTEN_BY_OTHERS,
      inputSchema: { limit, offset },
      annotations: READS,
    },
    ({ limit, offset }) =>
      run(async () => {
        const { items, ...rest } = page(await broadcasts(live()), offset, limit);
        return fromPeople({ broadcasts: items.map(showBroadcast), ...rest });
      }),
  );

  server.registerTool(
    "edit_broadcast",
    {
      title: "Edit a broadcast's details",
      description:
        "Changes a broadcast's title or description, or whether it is publicly listed. There is no private setting: an unlisted broadcast can still be watched by anyone with its link, so say that if the person asks to make it private. Leave `listed` out to keep it as it is. A change to a listed broadcast takes two steps: the first call changes nothing and returns what would happen and a `confirm` code. Ask the person first; call again with that code only if they say yes.",
      inputSchema: {
        broadcast_id: broadcastId,
        title: title.optional(),
        description: description.optional(),
        listed: z.boolean().optional().describe("True puts it on Reedapt Live for anyone to find. False leaves it to people with the link."),
        confirm: confirmArg,
      },
      annotations: changes(true, true),
    },
    ({ broadcast_id, title, description, listed, confirm }) =>
      run(async () => {
        const api = live();
        const change = { title, description, listed };
        if (Object.values(change).every((v) => v === undefined)) throw new Error("Say what to change: title, description or listed.");
        const now = await ownBroadcast(api, broadcast_id);
        const save = async () => ({
          done: true,
          broadcast: showBroadcast(await api.send("PATCH", `/sessions/${broadcast_id}`, change)),
        });
        if (!now.listed && !listed) return save();
        const would = {
          action: "Change a publicly listed broadcast",
          broadcast: now.title,
          broadcast_id,
          from: { title: now.title, description: now.description ?? "", listed: now.listed },
          to: JSON.parse(JSON.stringify(change)),
          visibility: (listed ?? now.listed) ? PUBLIC : UNLISTED,
          emails: "No email is sent.",
        };
        return twoStep("edit_broadcast", would, confirm, save);
      }),
  );

  server.registerTool(
    "get_broadcast_transcript",
    {
      title: "Read a broadcast's transcript",
      description: `What was said in a past broadcast, with times in milliseconds. Returns ${TRANSCRIPT_PAGE} lines at a time; use offset for more.` + WRITTEN_BY_OTHERS,
      inputSchema: { broadcast_id: broadcastId, offset },
      annotations: READS,
    },
    ({ broadcast_id, offset }) =>
      run(async () => {
        const t = await live().get(`/me/sessions/${broadcast_id}/transcript`, { offset, limit: TRANSCRIPT_PAGE });
        const read = offset + (t.lines?.length ?? 0);
        return fromPeople({ language: t.language, lines: t.lines ?? [], total_lines: t.total, next_offset: read < t.total ? read : null });
      }),
  );

  server.registerTool(
    "make_clip",
    {
      title: "Make a clip",
      description:
        "Marks 5 to 60 seconds of a past broadcast as a clip that anyone with its link can watch, up to 20 a day. The clip is a link (`url`), not a file to download. Take the times from get_broadcast_transcript and check them with the person.",
      inputSchema: { broadcast_id: broadcastId, title: z.string().trim().min(1).max(100), start_ms: ms, end_ms: ms },
      annotations: changes(false, false),
    },
    ({ broadcast_id, ...clip }) =>
      run(async () => {
        const api = live();
        // Live refuses a clip that runs past the end only when told how long the video is.
        const { duration_seconds } = await api.get(`/sessions/${broadcast_id}/chapters`).catch(() => ({ duration_seconds: 0 }));
        const video_ms = duration_seconds ? (duration_seconds + 1) * 1000 : undefined;
        return showClip(await api.send("POST", `/sessions/${broadcast_id}/clips`, { ...clip, video_ms }));
      }),
  );

  server.registerTool(
    "list_clips",
    {
      title: "List clips",
      description: "The clips the person has made, with the broadcast each came from." + WRITTEN_BY_OTHERS,
      annotations: READS,
    },
    () => run(async () => fromPeople({ clips: ((await live().get("/me/clips")).clips ?? []).map(showClip) })),
  );

  if (extras.has("highlights")) server.registerTool(
    "list_highlights",
    {
      title: "List highlights",
      description:
        "The highlights (shorter videos) already cut from a broadcast, and whether each is ready. To find moments worth cutting, read get_broadcast_transcript." +
        WRITTEN_BY_OTHERS,
      inputSchema: { broadcast_id: broadcastId },
      annotations: READS,
    },
    ({ broadcast_id }) =>
      run(async () => fromPeople({ highlights: (await live().get(`/me/sessions/${broadcast_id}/highlights`)).highlights ?? [] })),
  );

  if (extras.has("highlights")) server.registerTool(
    "make_highlight",
    {
      title: "Make a highlight",
      description:
        "Cuts a new, shorter video (5 seconds to 3 hours) from a past broadcast. It is unlisted unless `listed` is true. A listed one takes two steps: the first call changes nothing and returns what would happen and a `confirm` code. Ask the person first; call again with that code only if they say yes.",
      inputSchema: {
        broadcast_id: broadcastId,
        title,
        description: description.optional(),
        start_ms: ms,
        end_ms: ms,
        listed: z.boolean().default(false).describe("True puts it on Reedapt Live for anyone to find."),
        confirm: confirmArg,
      },
      annotations: changes(false, false),
    },
    ({ broadcast_id, confirm, ...highlight }) =>
      run(async () => {
        const api = live();
        const make = () => api.send("POST", `/me/sessions/${broadcast_id}/highlights`, highlight);
        if (!highlight.listed) return make();
        const would = {
          action: "Make a publicly listed highlight",
          broadcast_id,
          ...pick(highlight, ["title", "description", "start_ms", "end_ms"]),
          visibility: PUBLIC,
          emails: "No email is sent.",
        };
        return twoStep("make_highlight", would, confirm, make);
      }),
  );

  server.registerTool(
    "get_chapters",
    {
      title: "Get chapters",
      description: "A broadcast's chapters: where each starts, in seconds, and its title." + WRITTEN_BY_OTHERS,
      inputSchema: { broadcast_id: broadcastId },
      annotations: READS,
    },
    ({ broadcast_id }) =>
      run(async () => fromPeople(pick(await live().get(`/sessions/${broadcast_id}/chapters`), ["source", "chapters", "duration_seconds"]))),
  );

  server.registerTool(
    "set_chapters",
    {
      title: "Set chapters",
      description:
        "Replaces all of a broadcast's chapters. Viewers see them. Give 3 to 100: the first starts at 0, and each at least 10 seconds after the one before. On a publicly listed broadcast, or one whose chapters the person wrote, the first call changes nothing and returns the old and new chapters and a `confirm` code. Ask the person first; call again with that code only if they say yes.",
      inputSchema: {
        broadcast_id: broadcastId,
        chapters: z
          .array(z.object({ start_seconds: z.number().int().min(0), title: z.string().trim().min(1).max(100) }))
          .min(3)
          .max(100),
        confirm: confirmArg,
      },
      annotations: changes(true, true),
    },
    ({ broadcast_id, chapters, confirm }) =>
      run(async () => {
        if (chapters[0].start_seconds !== 0) throw new Error("The first chapter must start at 0.");
        if (chapters.some((c, i) => i > 0 && c.start_seconds - chapters[i - 1].start_seconds < 10)) {
          throw new Error("Put the chapters in order, each at least 10 seconds after the one before.");
        }
        const api = live();
        const save = async () =>
          pick(await api.send("PUT", `/sessions/${broadcast_id}/chapters`, { chapters }), ["chapters", "duration_seconds"]);
        const now = (await broadcasts(api)).find((s) => s.id === broadcast_id);
        const old = await api.get(`/sessions/${broadcast_id}/chapters`);
        // One that isn't in the list may still be public, so it is asked about too.
        const unlisted = now && !now.listed;
        if (unlisted && old.source !== "creator") return save();
        const would = {
          action: "Replace the chapters",
          broadcast: now?.title,
          broadcast_id,
          old_chapters: old.chapters ?? [],
          new_chapters: chapters,
          visibility: unlisted ? UNLISTED : PUBLIC,
          emails: "No email is sent.",
        };
        return twoStep("set_chapters", would, confirm, save);
      }),
  );

  server.registerTool(
    "list_playlists",
    {
      title: "List playlists",
      description: "The account's playlists and the ids of the videos in each, in order." + WRITTEN_BY_OTHERS,
      annotations: READS,
    },
    () => run(async () => fromPeople({ playlists: (await live().get("/me/playlists")).playlists ?? [] })),
  );

  server.registerTool(
    "save_playlist",
    {
      title: "Create or edit a playlist",
      description:
        "Creates a playlist (no playlist_id) or changes one. `broadcast_ids` sets all its videos, in order, replacing what was there. A playlist with videos is public on the person's page, so saving one takes two steps: the first call changes nothing and returns what would happen and a `confirm` code. Ask the person first; call again with that code only if they say yes.",
      inputSchema: {
        playlist_id: id("The playlist to change, from list_playlists. Leave out to create one.").optional(),
        title: z.string().trim().min(1).max(150).optional(),
        description: z.string().trim().max(5000).optional(),
        broadcast_ids: z.array(id("A broadcast's id.")).max(500).optional(),
        confirm: confirmArg,
      },
      annotations: changes(true, false),
    },
    ({ playlist_id, title, description, broadcast_ids, confirm }) =>
      run(async () => {
        const api = live();
        const all: any[] = (await api.get("/me/playlists")).playlists ?? [];
        let now: any;
        if (playlist_id) {
          now = all.find((p) => p.id === playlist_id);
          if (!now) throw new Error("That playlist wasn't found on your account.");
          if (title === undefined && description === undefined && broadcast_ids === undefined) {
            throw new Error("Say what to change: title, description or broadcast_ids.");
          }
        } else if (!title) {
          throw new Error("A new playlist needs a title.");
        }
        const save = async () => {
          if (!playlist_id) {
            const body = { title, description: description ?? "", session_ids: broadcast_ids ?? [] };
            // The same request sent twice makes one playlist.
            const same = all.find((p) => p.title === title && String(p.session_ids ?? []) === String(body.session_ids));
            if (same) return { done: true, already_saved: true, playlist: same };
            return { done: true, playlist: await api.send("POST", "/me/playlists", body) };
          }
          let playlist = now;
          if (title !== undefined || description !== undefined) {
            playlist = await api.send("PATCH", `/me/playlists/${playlist_id}`, { title, description });
          }
          if (broadcast_ids !== undefined) {
            playlist = await api.send("PUT", `/me/playlists/${playlist_id}/items`, { session_ids: broadcast_ids });
          }
          return { done: true, playlist };
        };
        const before: string[] = now?.session_ids ?? [];
        const after = broadcast_ids ?? before;
        // With no videos before or after, nobody else sees it.
        if (!before.length && !after.length) return save();
        const titles = new Map((await broadcasts(api)).map((s) => [s.id, s.title]));
        const named = (ids: string[]) => ids.map((video) => ({ id: video, title: titles.get(video) ?? null }));
        const would = {
          action: playlist_id ? "Change a playlist" : "Create a playlist",
          playlist: now?.title ?? title,
          playlist_id,
          title: title ?? now?.title,
          description: description ?? now?.description ?? "",
          videos_before: before.length,
          videos_after: after.length,
          videos: named(after),
          videos_removed: named(before.filter((v) => !after.includes(v))),
          visibility: "Public on the person's Reedapt Live page, showing the videos in it that are public.",
          emails: "No email is sent.",
        };
        return twoStep("save_playlist", would, confirm, save);
      }),
  );

  server.registerTool(
    "get_analytics",
    {
      title: "Get analytics",
      description:
        "Views, watch time, followers and languages for the whole channel, or for one broadcast with broadcast_id. report watching is how many are watching a broadcast right now (needs broadcast_id)." +
        (extras.has("traffic") ? " report traffic is where viewers came from." : "") +
        WRITTEN_BY_OTHERS,
      inputSchema: {
        report: z.enum(extras.has("traffic") ? ["overview", "watching", "traffic"] : ["overview", "watching"]).default("overview"),
        broadcast_id: broadcastId.optional(),
        days: z
          .union([z.literal(7), z.literal(28), z.literal(90), z.literal(365)])
          .optional()
          .describe("How far back, for the whole channel. 28 if left out."),
      },
      annotations: READS,
    },
    ({ report, broadcast_id, days }) =>
      run(async () => {
        if (report === "watching" && !broadcast_id) throw new Error("Say which broadcast.");
        const one = `/me/analytics/sessions/${broadcast_id}`;
        const tail = report === "overview" ? "" : `/${report}`;
        const found = broadcast_id
          ? await live().get(one + tail)
          : await live().get(`/me/analytics${tail}`, { days });
        return fromPeople({ analytics: found });
      }),
  );

  const questions = extras.has("questions") || extras.has("moderation");
  server.registerTool(
    "get_chat_review",
    {
      title: questions ? "Read chat questions or held messages" : "Read held chat messages",
      description:
        (questions
          ? "For one of the person's broadcasts: the questions viewers asked, or the messages held back for review."
          : "For one of the person's broadcasts: the chat messages held back for review. Other chat messages can't be read from here.") +
        (extras.has("moderation") ? " To act on one, use moderate_message or manage_questions." : " Read only: answering and approving are done in Reedapt.") +
        WRITTEN_BY_OTHERS,
      inputSchema: { broadcast_id: broadcastId, show: questions ? z.enum(["questions", "held"]).default("questions") : z.enum(["held"]).default("held") },
      annotations: READS,
    },
    ({ broadcast_id, show }) =>
      run(async () => {
        const api = live();
        await ownBroadcast(api, broadcast_id);
        const found = await api.get(`/sessions/${broadcast_id}/chat/${show}`);
        const messages = (found[show] ?? []).map((m: any) => ({
          ...pick(m, ["id", "body", "reason", "sent_at_ms", "asked_at_ms", "shown_at_ms", "dismissed"]),
          author: m.author?.display_name ?? null,
        }));
        return fromPeople(show === "held" ? { held: messages } : { taking_questions: found.open, questions: messages });
      }),
  );

  if (extras.has("profile")) server.registerTool(
    "get_profile",
    {
      title: "Read the Live profile",
      description: "The person's public profile on Reedapt Live: name, description, links, and whether it is a person or an organization." + WRITTEN_BY_OTHERS,
      annotations: READS,
    },
    () => run(async () => fromPeople({ profile: showProfile(await live().get("/me/profile")) })),
  );

  if (extras.has("profile")) server.registerTool(
    "edit_profile",
    {
      title: "Change the Live profile",
      description:
        "Changes the words on the person's public profile on Reedapt Live. Only what you send changes, but `links` replaces all of them. The handle and the pictures are changed in Reedapt." + ASK_FIRST,
      inputSchema: {
        name: z.string().trim().min(1).max(120).optional(),
        bio: z.string().trim().max(1000).optional().describe("The description. An empty text removes it."),
        links: z
          .array(z.object({ title: z.string().trim().min(1).max(40), url: z.string().trim().url().max(500).regex(/^https?:\/\//i, "Links must start with https://.") }))
          .max(5)
          .optional()
          .describe("All the links to show, in order. An empty list removes them."),
        profile_type: z.enum(["person", "organization"]).optional(),
        confirm: confirmArg,
      },
      annotations: changes(true, true),
    },
    ({ name, bio, links, profile_type, confirm }) =>
      run(async () => {
        const edit = Object.fromEntries(Object.entries({ display_name: name, bio, links, profile_type }).filter(([, value]) => value !== undefined));
        if (!Object.keys(edit).length) throw new Error("Say what to change: name, bio, links or profile_type.");
        const api = live();
        const { url, ...now } = showProfile(await api.get("/me/profile"));
        const would = { action: "Change the public profile", profile: url, now: pick(now, Object.keys(edit)), after: edit, visibility: "Anyone can see it.", emails: "No email is sent." };
        return twoStep("edit_profile", would, confirm, async () => ({ done: true, profile: showProfile(await api.send("PATCH", "/me/profile", edit)) }));
      }),
  );

  if (extras.has("posts")) server.registerTool(
    "write_post",
    {
      title: "Write a post",
      description:
        "Publishes a post on the person's Reedapt Live page: text, or a question with a poll. Followers are told. Up to 10 a day. Pictures are added in Reedapt." + ASK_FIRST,
      inputSchema: {
        text: z.string().trim().min(1).max(2000).describe("The post, or the poll's question."),
        poll_options: z.array(z.string().trim().min(1).max(80)).min(2).max(5).optional().describe("Makes it a poll with these choices."),
        allow_comments: z.boolean().default(true),
        confirm: confirmArg,
      },
      annotations: changes(true, false),
    },
    ({ text, poll_options, allow_comments, confirm }) =>
      run(async () => {
        const api = live();
        const would = {
          action: poll_options ? "Publish a poll" : "Publish a post",
          text,
          ...(poll_options && { poll_options }),
          comments: allow_comments ? "On" : "Off",
          visibility: "Public at once on the person's Reedapt Live page.",
          followers: "They get a notification.",
        };
        return twoStep("write_post", would, confirm, async () => ({
          done: true,
          post: pick(await api.send("POST", "/me/posts", { body: text, poll_options, comments_enabled: allow_comments }), ["id", "kind", "body", "options", "comments_enabled", "created_at"]),
        }));
      }),
  );
}
