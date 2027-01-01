// A video from the person's device straight onto Reedapt Live: the upload box, ending in a scheduled broadcast.
import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type Reedapt from "reedapt";
import { APIError } from "reedapt";
import { z } from "zod";
import { ASK_FIRST, type TwoStep, changes, confirmArg } from "./confirm.js";
import { call } from "./dub-editing.js";
import { type LiveApi, spelled, when } from "./live-api.js";
import { PUBLIC, REMINDERS, description, future, showSchedule, title } from "./live.js";
import { addCard } from "./progress.js";
import { cardPage } from "./progress-card.js";
import { run, visible } from "./tools.js";
import { body, script, style } from "./upload-card.js";
import { CARD_ONLY, WRITES, forCard } from "./upload.js";

export const BROADCAST_UPLOAD_URI = "ui://reedapt/broadcast-upload-1.html";
const STUDIO = "https://reedapt.live/studio";
const MAX_BYTES = 1024 * 1024 * 1024;
const SOON = 60_000;

/** The upload box's script, ending in a broadcast instead of a dub. */
function broadcastScript(): string {
  const swap = (from: string, text: string, to: string) => {
    if (!from.includes(text)) throw new Error(`The upload box's script no longer says ${text}`);
    return from.replace(text, to);
  };
  let made = script;
  made = swap(made, `ask("finish_card_upload"`, `ask("finish_card_broadcast"`);
  made = swap(made, `"Starting your dub"`, `"Scheduling it"`);
  made = swap(made, `, or call dub_media with upload_id " + job.upload_id + "."`, `."`);
  made = swap(made, `" The file is uploaded. Once`, `" The file is uploaded, but nothing is scheduled. Once`);
  return (
    made +
    `
  began = (result) => {
    el("upload").hidden = true;
    el("title").textContent = "Scheduled";
    el("note").textContent = result.said;
    request("ui/update-model-context", { content: [{ type: "text", text: "The person uploaded the video in the upload box. " + result.said + " Its id is " + result.broadcast.id + ". It isn't on air yet, so don't schedule it again." }] }).catch(() => {});
  };
  const chooseAny = choose;
  choose = (picked) => {
    if (!picked || busy) return;
    const problem = !/\\.(mp4|mp3|m4a)$/i.test(picked.name) ? "Only an MP4 video, or MP3 or M4A audio, can go on air."
      : picked.size > ${MAX_BYTES} ? "That file is over 1 GB, the most that can go on air." : "";
    el("problem").textContent = problem;
    if (!problem) chooseAny(picked);
  };
  show = (result) => {
    const given = result && result.structuredContent && result.structuredContent.upload;
    if (!given) {
      if (result && result.isError) queueMicrotask(() => { el("note").textContent = "The upload box isn't ready yet. See the reply in the chat."; });
      return false;
    }
    box = given.box;
    pageUrl = given.page || "";
    options = given.options;
    el("title").textContent = "Upload a video to air";
    el("into").textContent = given.about;
    el("upload").hidden = false;
    return false;
  };
`
  );
}

const CARD = () =>
  cardPage({
    style,
    body: body.replace(`accept="video/*,audio/*,.mkv,.m4a,.flac"`, `accept="video/mp4,audio/mpeg,audio/mp4,.mp4,.mp3,.m4a"`),
    script: broadcastScript().slice(1),
  });

const shown = { title, description: description.default(""), starts_at: when.optional() };

function wouldAir(title: string, description: string, starts_at: string | undefined) {
  return {
    action: "Upload a video and put it on air",
    title,
    description,
    starts: starts_at ? spelled(starts_at) : "As soon as Reedapt has checked the file",
    ...(starts_at && { starts_at }),
    visibility: PUBLIC,
    emails: REMINDERS,
    starts_by_itself: true,
  };
}

export function addBroadcastUploadTools(
  server: McpServer,
  reedapt: () => Reedapt,
  live: () => LiveApi,
  twoStep: TwoStep,
  /** Marks what was agreed to, for the box to hand back. It mustn't depend on the token, which is renewed during a long upload. */
  seal: TwoStep,
  origins: readonly string[],
): void {
  server.registerTool(
    "broadcast_video_from_device",
    {
      title: "Put a video from this device on air",
      description:
        "Shows a box in the chat where the person chooses an MP4 video (or MP3 or M4A audio, up to 1 GB) from their computer or phone. Once uploaded it is scheduled on Reedapt Live and airs by itself, like a live event. Give starts_at for a date and time, or leave it out to air as soon as the file has been checked. For a finished dub use air_dub instead." +
        ASK_FIRST,
      inputSchema: {
        ...shown,
        has_permission: z.boolean().describe("True only when the person has said they own this recording, or may broadcast it. Ask them if they haven't said."),
        confirm: confirmArg,
      },
      annotations: changes(false, false),
      _meta: { ui: { resourceUri: BROADCAST_UPLOAD_URI }, "ui/resourceUri": BROADCAST_UPLOAD_URI, "openai/outputTemplate": BROADCAST_UPLOAD_URI, "openai/widgetAccessible": true },
    },
    async ({ title, description, starts_at, has_permission, confirm }) => {
      let upload: Record<string, unknown> | undefined;
      const result = await run(async () => {
        if (!has_permission) throw new Error("Ask the person to confirm they own this recording, or have permission to broadcast it.");
        if (starts_at) future(starts_at);
        const would = wouldAir(title, description, starts_at);
        return twoStep("broadcast_video_from_device", would, confirm, async () => {
          const agreed = (await seal("broadcast_box", would, undefined, async () => undefined)) as { confirm: string };
          upload = {
            box: randomUUID(),
            options: { title, description, starts_at, confirm: agreed.confirm },
            page: STUDIO,
            about: `${title}. ${starts_at ? `Airs ${would.starts}` : "Airs as soon as it is checked"}.`,
          };
          return {
            status: "waiting_for_file",
            next: `Nothing is scheduled until the file is uploaded in the box. If the app shows no box, the person can do this at ${STUDIO}. Don't say it is scheduled before the box or list_scheduled_broadcasts says so.`,
          };
        });
      });
      return result.isError || !upload ? result : { ...result, structuredContent: visible({ upload }) };
    },
  );

  server.registerTool(
    "finish_card_broadcast",
    {
      title: "Finish the upload and schedule it",
      description: "Only the upload box uses this.",
      inputSchema: {
        upload_id: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
        parts: z.array(z.object({ part_number: z.number().int().positive(), etag: z.string().min(1).max(128) })).min(1).max(1000),
        box: z.string().uuid(),
        options: z.object({ ...shown, confirm: z.string() }),
      },
      annotations: WRITES,
      _meta: CARD_ONLY,
    },
    ({ upload_id, parts, options }) =>
      forCard(async () => {
        const { title, description, starts_at, confirm } = options;
        const schedule = async () => {
          try {
            await call(reedapt(), "POST", `/uploads/${upload_id}/complete`, { parts });
          } catch (err) {
            // An earlier press may have got through. The link below is only given for a finished upload.
            if (!(err instanceof APIError) || err.status >= 500) throw err;
          }
          const file = await call<{ url: string; filename: string; size: number }>(reedapt(), "GET", `/uploads/${upload_id}/link`);
          if (file.size > MAX_BYTES) throw new Error("That file is over 1 GB, the most that can go on air.");
          const api = live();
          const at = starts_at && new Date(starts_at).toISOString();
          // The same press sent twice airs it once.
          const upcoming = await api.get("/me/scheduled-content", { status: "upcoming", limit: 100 });
          let made = (upcoming.items ?? []).find(
            (s: any) => s.kind === "video" && s.title === title && (at ? Date.parse(s.scheduled_at) === Date.parse(at) : s.air_when_ready || Math.abs(Date.parse(s.scheduled_at) - Date.now()) < 5 * SOON),
          );
          made ??= await api.send("POST", "/me/scheduled-video", {
            title,
            description,
            source_url: file.url,
            file_name: file.filename,
            ...(at ? { scheduled_at: at } : { when_ready: true }),
          });
          return {
            done: true,
            broadcast: showSchedule(made),
            said: `${title} is scheduled. Reedapt is copying and checking the file.`,
          };
        };
        const answer = (await seal("broadcast_box", wouldAir(title, description, starts_at), confirm, schedule)) as Record<string, unknown>;
        if (answer.needs_confirmation) throw new Error("This box no longer matches what was agreed to. Ask for a new one in the chat.");
        return answer;
      }),
  );

  addCard(server, "broadcast-upload", "Put a video on air", [BROADCAST_UPLOAD_URI], CARD(), origins);
}
