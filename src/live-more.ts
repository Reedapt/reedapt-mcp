// The rest of a creator's settings, videos and comments on Reedapt Live, for the online connector.
// Each is off unless the server is set to offer it.
import type Reedapt from "reedapt";
import { z } from "zod";
import { ASK_FIRST, type Register, type TwoStep, WRITTEN_BY_OTHERS, changes, confirmArg, fromPeople } from "./confirm.js";
import { type LiveExtra, PUBLIC, REMINDERS, broadcastId, broadcasts, description, ownBroadcast, title } from "./live.js";
import { LiveApi, id, pick } from "./live-api.js";
import { READS, run } from "./tools.js";

const STUDIO = "https://reedapt.live/studio";
const NO_UNDO = (what: string) => ` ${what} is done in Reedapt, not from here.`;

const scheduleId = id("The scheduled broadcast's id, from list_scheduled_broadcasts.");
const cursor = z.string().max(300).optional().describe("next_cursor from the last call, for more.");
const permission = z.boolean().describe("True only when the person has said they own this recording, or may publish it. Ask them if they haven't said.");

function permitted(has_permission: boolean) {
  if (!has_permission) throw new Error("Ask the person to confirm they own this recording, or have permission to publish it.");
}

const person = (c: any) => (c ? { handle: c.slug ? `@${c.slug}` : null, name: c.display_name ?? null } : null);

export function addMoreLiveTools(server: Register, live: () => LiveApi, twoStep: TwoStep, extras: ReadonlySet<LiveExtra>): void {
  if (extras.has("next-broadcast")) addNextBroadcastTools(server, live, twoStep);
  if (extras.has("redirect")) addRedirectTools(server, live, twoStep);
  if (extras.has("recaps")) addRecapTools(server, live, twoStep);
  if (extras.has("markers")) addMarkerTools(server, live);
  if (extras.has("reminder-line")) addReminderLineTool(server, live, twoStep);
  if (extras.has("alert-message")) addAlertTools(server, live, twoStep);
  if (extras.has("notifications")) addNotificationTool(server, live);
  if (extras.has("videos")) addVideoListTool(server, live);
  if (extras.has("comments")) addCommentTools(server, live, twoStep);
}

const showNext = (n: any) => ({
  ...pick(n, ["title", "listed", "live_captions", "schedule_id", "scheduled_at"]),
  chosen_by_them: n?.set === true,
  comes_from: n?.from,
  has_picture: Boolean(n?.thumbnail_id),
});

function addNextBroadcastTools(server: Register, live: () => LiveApi, twoStep: TwoStep): void {
  server.registerTool(
    "get_next_broadcast",
    {
      title: "Get the next broadcast's title",
      description:
        "What the broadcast the person starts next from streaming software or their browser will be called, and whether it will be listed. comes_from says why: a scheduled one, their choice, their last broadcast, or the first defaults." +
        WRITTEN_BY_OTHERS,
      annotations: READS,
    },
    () => run(async () => fromPeople({ next: showNext(await live().get("/me/next-broadcast")) })),
  );

  server.registerTool(
    "set_next_broadcast",
    {
      title: "Set the next broadcast's title",
      description:
        "Sets the title of the broadcast the person starts next, and whether it is listed. It keeps the picture already chosen, and starts nothing. A scheduled live broadcast about then takes precedence. A listed one takes two steps: the first call changes nothing and returns what would happen and a `confirm` code. Ask the person, and call again with that code only if they say yes.",
      inputSchema: { title, listed: z.boolean().describe("True puts it on Reedapt Live for anyone to find."), confirm: confirmArg },
      annotations: changes(true, true),
    },
    ({ title, listed, confirm }) =>
      run(async () => {
        const api = live();
        const now = await api.get("/me/next-broadcast");
        const save = async () => ({
          done: true,
          next: showNext(await api.send("PUT", "/me/next-broadcast", { title, listed, thumbnail_id: now.thumbnail_id, live_captions: now.live_captions })),
        });
        if (!listed) return save();
        const would = { action: "Set the next broadcast's title and list it", title, visibility: `${PUBLIC} This applies once it starts.`, emails: REMINDERS };
        return twoStep("set_next_broadcast", would, confirm, save);
      }),
  );
}

const showTarget = (t: any) => (t ? { kind: t.kind, id: t.id, title: t.title, status: t.status, scheduled_at: t.scheduled_at, by: person(t.creator) } : null);

function addRedirectTools(server: Register, live: () => LiveApi, twoStep: TwoStep): void {
  server.registerTool(
    "get_redirect",
    {
      title: "Get where viewers go next",
      description:
        "Where one of the person's broadcasts sends its viewers when it ends (`now`), and what it could send them to (`choices`): the person's own live and coming broadcasts, or another channel's with handle." +
        WRITTEN_BY_OTHERS,
      inputSchema: {
        broadcast_id: broadcastId,
        handle: z.string().trim().regex(/^@?[A-Za-z0-9_.-]{1,60}$/, "Not a handle.").optional(),
      },
      annotations: READS,
    },
    ({ broadcast_id, handle }) =>
      run(async () => {
        const api = live();
        const [current, found] = await Promise.all([
          api.get(`/me/redirect/${broadcast_id}`),
          api.get(`/me/redirect/${broadcast_id}/targets`, { handle }),
        ]);
        return fromPeople({ now: showTarget(current.target), choices: (found.items ?? []).map(showTarget) });
      }),
  );

  server.registerTool(
    "set_redirect",
    {
      title: "Choose where viewers go next",
      description:
        "Sends a broadcast's viewers to another public broadcast when it ends. Take to_kind and to_id from get_redirect." + NO_UNDO("Turning this off") + ASK_FIRST,
      inputSchema: {
        broadcast_id: broadcastId,
        to_kind: z.enum(["session", "schedule"]).describe("session: live now. schedule: still to come."),
        to_id: id("The id of the broadcast to send them to."),
        confirm: confirmArg,
      },
      annotations: changes(true, true),
    },
    ({ broadcast_id, to_kind, to_id, confirm }) =>
      run(async () => {
        const api = live();
        if (to_id === broadcast_id) throw new Error("Choose a different broadcast.");
        const broadcast = await ownBroadcast(api, broadcast_id);
        const would = {
          action: "Send this broadcast's viewers on when it ends",
          broadcast: broadcast.title,
          broadcast_id,
          to_kind,
          to_id,
          visibility: "Everyone watching is sent there when it ends.",
        };
        return twoStep("set_redirect", would, confirm, async () => ({
          done: true,
          now: showTarget((await api.send("PUT", `/me/redirect/${broadcast_id}`, { kind: to_kind, id: to_id })).target),
        }));
      }),
  );
}

function addRecapTools(server: Register, live: () => LiveApi, twoStep: TwoStep): void {
  server.registerTool(
    "get_recap",
    {
      title: "Get a replay's recap",
      description: "The summary and key points shown with one of the person's replays, and whether they are hidden." + WRITTEN_BY_OTHERS,
      inputSchema: { broadcast_id: broadcastId },
      annotations: READS,
    },
    ({ broadcast_id }) => run(async () => fromPeople({ recap: await live().get(`/sessions/${broadcast_id}/recap`) })),
  );

  server.registerTool(
    "set_recap",
    {
      title: "Change a replay's recap",
      description:
        "Replaces the summary and key points of a replay that already has a recap, or hides it. On a publicly listed replay, showing new words takes two steps: the first call changes nothing and returns what would happen and a `confirm` code. Ask the person, and call again with that code only if they say yes.",
      inputSchema: {
        broadcast_id: broadcastId,
        summary: z.string().trim().min(1).max(2000),
        points: z.array(z.string().trim().min(1).max(500)).min(1).max(5),
        hidden: z.boolean().default(false).describe("True stops viewers seeing it."),
        confirm: confirmArg,
      },
      annotations: changes(true, true),
    },
    ({ broadcast_id, summary, points, hidden, confirm }) =>
      run(async () => {
        const api = live();
        // An uploaded video or published dub isn't in the list: ask before changing it, as for a listed one.
        const broadcast = (await broadcasts(api)).find((s) => s.id === broadcast_id);
        const save = async () => ({ done: true, recap: await api.send("PUT", `/sessions/${broadcast_id}/recap`, { summary, points, hidden }) });
        if (hidden || (broadcast && !broadcast.listed)) return save();
        const now = await api.get(`/sessions/${broadcast_id}/recap`);
        const would = {
          action: "Change a publicly listed replay's recap",
          broadcast: broadcast?.title,
          broadcast_id,
          from: pick(now, ["summary", "points", "hidden"]),
          to: { summary, points },
          visibility: PUBLIC,
        };
        return twoStep("set_recap", would, confirm, save);
      }),
  );
}

const marker = (m: any) => pick(m, ["id", "label", "created_at", "media_ms"]);

function addMarkerTools(server: Register, live: () => LiveApi): void {
  server.registerTool(
    "list_markers",
    {
      title: "List a broadcast's markers",
      description: "The moments marked during one of the person's broadcasts." + WRITTEN_BY_OTHERS,
      inputSchema: { broadcast_id: broadcastId },
      annotations: READS,
    },
    ({ broadcast_id }) =>
      run(async () => fromPeople({ markers: ((await live().get(`/sessions/${broadcast_id}/markers`)).markers ?? []).map(marker) })),
  );

  server.registerTool(
    "add_marker",
    {
      title: "Mark this moment",
      description: "Marks the present moment of a broadcast that is on air, to cut a highlight from later. Viewers don't see it.",
      inputSchema: { broadcast_id: broadcastId, label: z.string().trim().max(80).optional() },
      annotations: changes(false, false, false),
    },
    ({ broadcast_id, label }) =>
      run(async () => ({ done: true, marker: marker(await live().send("POST", `/sessions/${broadcast_id}/markers`, { label })) })),
  );
}

function addReminderLineTool(server: Register, live: () => LiveApi, twoStep: TwoStep): void {
  server.registerTool(
    "set_reminder_line",
    {
      title: "Set a reminder email's first line",
      description:
        "Sets the line that a scheduled broadcast's reminder email begins with. An empty text lets Reedapt write it again. It can't be changed once the reminder has gone." + ASK_FIRST,
      inputSchema: { schedule_id: scheduleId, line: z.string().trim().max(200), confirm: confirmArg },
      annotations: changes(true, true),
    },
    ({ schedule_id, line, confirm }) =>
      run(async () => {
        const api = live();
        const { schedule } = await api.get(`/me/scheduled-content/${schedule_id}`);
        const would = {
          action: "Change the reminder email's first line",
          broadcast: schedule.title,
          schedule_id,
          from: schedule.reminder_line ?? "",
          to: line,
          emails: "It is read by everyone who is reminded.",
        };
        return twoStep("set_reminder_line", would, confirm, async () => ({
          done: true,
          ...(await api.send("PUT", `/me/scheduled-content/${schedule_id}/reminder-line`, { line })),
        }));
      }),
  );
}

function addAlertTools(server: Register, live: () => LiveApi, twoStep: TwoStep): void {
  server.registerTool(
    "get_alert_message",
    {
      title: "Get the go-live notification",
      description: "The words people who asked to be notified get when this person goes live. Empty means the usual \"name is live\"." + WRITTEN_BY_OTHERS,
      annotations: READS,
    },
    () => run(async () => fromPeople(await live().get("/me/alerts/message"))),
  );

  server.registerTool(
    "set_alert_message",
    {
      title: "Change the go-live notification",
      description: "Sets the one line sent to people's devices each time the person goes live: up to 80 characters, no links. Empty goes back to the usual one." + ASK_FIRST,
      inputSchema: { message: z.string().trim().max(80), confirm: confirmArg },
      annotations: changes(true, true),
    },
    ({ message, confirm }) =>
      run(async () => {
        const api = live();
        const now = await api.get("/me/alerts/message");
        const would = { action: "Change the go-live notification", from: now.message ?? "", to: message, sent_to: "Everyone who asked to be notified, each time they go live." };
        return twoStep("set_alert_message", would, confirm, async () => ({ done: true, ...(await api.send("PUT", "/me/alerts/message", { message })) }));
      }),
  );
}

const NOTIFICATION_KINDS = "creator_live,schedule_failed,schedule_needs_confirmation,chat_mention,collab_invite,creator_post";

function addNotificationTool(server: Register, live: () => LiveApi): void {
  server.registerTool(
    "list_notifications",
    {
      title: "Read Live notifications",
      description:
        "The person's notifications on Reedapt Live, newest first: who went live or posted, a scheduled broadcast that failed or needs confirming, mentions and collaboration invitations. Reading them here doesn't mark them read." +
        WRITTEN_BY_OTHERS,
      inputSchema: { cursor },
      annotations: READS,
    },
    ({ cursor }) =>
      run(async () => {
        const found = await live().get("/me/notifications", { kinds: NOTIFICATION_KINDS, cursor });
        return fromPeople({
          notifications: (found.notifications ?? []).map((n: any) => ({
            ...pick(n, ["kind", "title", "created_at", "read"]),
            ...(n.session_id && { broadcast_id: n.session_id }),
            ...(n.schedule_id && { schedule_id: n.schedule_id }),
            ...(n.creator && { by: person(n.creator) }),
          })),
          unread: found.unread_count,
          next_cursor: found.next_cursor || null,
        });
      }),
  );
}

const VIDEO = ["id", "title", "description", "language", "state", "listed", "duration_seconds", "created_at"] as const;
const showVideo = (v: any) => ({ ...pick(v, VIDEO), ...(v?.id && v.language && { url: `https://reedapt.live/${v.id}/${v.language}` }) });

function addVideoListTool(server: Register, live: () => LiveApi): void {
  server.registerTool(
    "list_videos",
    {
      title: "List uploaded videos",
      description:
        "The videos the person has published on Reedapt Live from uploaded files (`videos`), and uploaded files that are ready but not published (`files`), which publish_video can publish." +
        WRITTEN_BY_OTHERS,
      annotations: READS,
    },
    () =>
      run(async () => {
        const api = live();
        const [videos, contents] = await Promise.all([api.get("/me/videos"), api.get("/me/contents", { limit: 100 })]);
        const files = (contents.items ?? []).filter((c: any) => c.status === "ready" && c.preparation_status === "ready");
        return fromPeople({
          videos: (videos.videos ?? []).map(showVideo),
          files: files.map((c: any) => pick(c, ["content_id", "file_name", "duration_ms", "created_at"])),
        });
      }),
  );
}

const visibility = (listed: boolean) => (listed ? PUBLIC : "Not listed on Reedapt Live. Anyone with its link can watch it.");

/** Needs the release that lets a connected app put things on the person's page. */
export function addPublishVideoTool(server: Register, live: () => LiveApi, twoStep: TwoStep): void {
  server.registerTool(
    "publish_video",
    {
      title: "Publish an uploaded video",
      description:
        "Publishes an uploaded file as a video on the person's Reedapt Live page, to watch at any time. Files come from list_videos; uploading one for this is done at " +
        `${STUDIO}.` +
        ASK_FIRST,
      inputSchema: {
        content_id: id("The file's content_id, from list_videos."),
        title,
        description: description.optional(),
        language: z.string().trim().toLowerCase().regex(/^[a-z]{2,3}$/, "A language code such as en.").describe("The language spoken in it. Ask the person."),
        listed: z.boolean().default(false).describe("True puts it on Reedapt Live for anyone to find."),
        has_permission: permission,
        confirm: confirmArg,
      },
      annotations: changes(false, true),
    },
    ({ has_permission, confirm, ...video }) =>
      run(async () => {
        permitted(has_permission);
        const api = live();
        const would = { action: "Publish this video", ...video, visibility: visibility(video.listed) };
        return twoStep("publish_video", would, confirm, async () => ({
          done: true,
          video: showVideo(await api.send("POST", "/me/videos", video)),
          next: "It is being prepared. list_videos shows when it is ready.",
        }));
      }),
  );
}

const DUB = ["title", "listed", "target_language", "recording_status", "published_at"] as const;
const showDub = (d: any) => ({
  broadcast_id: d.session_id,
  dub_id: d.job_id,
  ...pick(d, DUB),
  ...(d.session_id && d.target_language && { url: `https://reedapt.live/${d.session_id}/${d.target_language}` }),
});

export function addPublishDubTools(server: Register, reedapt: () => Reedapt, live: () => LiveApi, twoStep: TwoStep): void {
  server.registerTool(
    "list_published_dubs",
    {
      title: "List dubs published on Live",
      description: "The person's dubs that are on their Reedapt Live page." + WRITTEN_BY_OTHERS,
      annotations: READS,
    },
    () => run(async () => fromPeople({ dubs: ((await live().get("/me/dubs")).published ?? []).map(showDub) })),
  );

  server.registerTool(
    "publish_dub",
    {
      title: "Publish a dub on Live",
      description:
        "Publishes a finished dub on the person's Reedapt Live page as a video to watch at any time, with the original sound as a second track. To broadcast it like a live event instead, use air_dub. A dub changed since its final file was made needs make_final_file first." +
        ASK_FIRST,
      inputSchema: {
        dub_id: id("The dub's id, from list_dubs."),
        title: title.optional().describe("Left out, it takes the file's name."),
        listed: z.boolean().default(false).describe("True puts it on Reedapt Live for anyone to find."),
        has_permission: permission,
        confirm: confirmArg,
      },
      annotations: changes(false, true),
    },
    ({ dub_id, title, listed, has_permission, confirm }) =>
      run(async () => {
        permitted(has_permission);
        const api = live();
        const dub = await reedapt().dubs.retrieve(dub_id);
        if (dub.status !== "completed") throw new Error("That dub isn't finished yet. Only a completed dub can be published.");
        const would = { action: "Publish this dub", dub_id, title: title ?? "The file's name", language: dub.target_language, listed, visibility: visibility(listed) };
        return twoStep("publish_dub", would, confirm, async () => ({
          done: true,
          dub: showDub(await api.send("POST", "/me/dubs", { job_id: dub_id, title, listed })),
          next: "It is being copied. list_published_dubs shows when it is ready.",
        }));
      }),
  );
}

const COMMENT_PAGES = 5;

const showComment = (c: any) => ({
  ...pick(c, ["id", "body", "likes", "replies", "created_at", "is_mine", "by_creator", "pending"]),
  author: c.author?.display_name ?? null,
});

async function findComment(api: LiveApi, broadcastId: string, commentId: string): Promise<any> {
  let cursor: string | undefined;
  for (let page = 0; page < COMMENT_PAGES; page++) {
    const found: any = await api.get(`/sessions/${broadcastId}/comments`, { sort: "newest", cursor });
    const comment = (found.comments ?? []).find((c: any) => c.id === commentId);
    if (comment) return comment;
    cursor = found.next_cursor || undefined;
    if (!cursor) break;
  }
  throw new Error("That comment wasn't found among this video's recent comments. Take the id from list_comments, and reply to the comment itself rather than to one of its replies.");
}

function addCommentTools(server: Register, live: () => LiveApi, twoStep: TwoStep): void {
  const videoId = id("The video's id: a broadcast_id from list_broadcasts or list_published_dubs, or a video's id from list_videos.");
  const commentId = z.string().regex(/^\d{1,19}$/, "Not an id.").describe("The comment's id, from list_comments.");

  server.registerTool(
    "list_comments",
    {
      title: "Read comments",
      description: "The comments on one of the person's videos. With replies_to, the replies to one comment." + WRITTEN_BY_OTHERS,
      inputSchema: { broadcast_id: videoId, replies_to: commentId.optional(), sort: z.enum(["top", "newest"]).default("newest"), cursor },
      annotations: READS,
    },
    ({ broadcast_id, replies_to, sort, cursor }) =>
      run(async () => {
        const api = live();
        const found = replies_to
          ? await api.get(`/comments/${replies_to}/replies`, { cursor })
          : await api.get(`/sessions/${broadcast_id}/comments`, { sort, cursor });
        return fromPeople({
          comments: (found.comments ?? []).map(showComment),
          next_cursor: found.next_cursor || null,
          comments_on: found.comments_enabled,
        });
      }),
  );

  server.registerTool(
    "reply_to_comment",
    {
      title: "Reply to a comment",
      description:
        "Posts a public reply, in the person's name, to a comment on one of their videos. Use their words or words they have approved. Hiding or removing a comment is done in Reedapt." +
        ASK_FIRST,
      inputSchema: { broadcast_id: videoId, comment_id: commentId, text: z.string().trim().min(1).max(2000), confirm: confirmArg },
      annotations: changes(false, false),
    },
    ({ broadcast_id, comment_id, text, confirm }) =>
      run(async () => {
        const api = live();
        const comment = await findComment(api, broadcast_id, comment_id);
        const would = {
          action: "Reply to this comment",
          broadcast_id,
          comment_id,
          their_comment: comment.body,
          their_name: comment.author?.display_name ?? null,
          reply: text,
          visibility: "Anyone watching the video can read it, under the person's name.",
        };
        return twoStep("reply_to_comment", would, confirm, async () => ({
          done: true,
          reply: showComment(await api.send("POST", `/sessions/${broadcast_id}/comments`, { body: text, parent_id: comment_id })),
        }));
      }),
  );
}
