// Dubbing a finished Reedapt Live broadcast or highlight, for the online connector. Offered when the
// connection may both dub and use Live, and the server is set to.
import { createHash } from "node:crypto";
import Reedapt, { APIError } from "reedapt";
import { z } from "zod";
import { ASK_FIRST, type Register, type TwoStep, changes, confirmArg } from "./confirm.js";
import { call } from "./dub-editing.js";
import { LiveApi, id } from "./live-api.js";
import { FOLLOW } from "./progress.js";
import { dubOptions, run } from "./tools.js";

const POLL = 3_000;

/** Why Reedapt said no, in words for the person. */
const REFUSALS: Record<string, string> = {
  BROADCAST_NOT_FOUND: "There's no broadcast of yours with that id.",
  BROADCAST_NOT_READY: "The replay isn't ready yet. Try again once it's up.",
  BROADCAST_ALREADY_A_DUB: "That video is already a dub. To add languages, dub its original.",
  BROADCAST_NO_FILE: "This one can't be dubbed from Reedapt Live yet: there's no recording that can safely be used.",
  LIVE_UNAVAILABLE: "Reedapt Live can't be reached right now. Try again in a minute.",
  NOT_AVAILABLE: "Dubbing a broadcast isn't available on this account yet.",
};

const plain = (err: unknown) => (err instanceof APIError && REFUSALS[err.code] ? new Error(REFUSALS[err.code]) : err);

const tenth = (minutes: number) => Math.round(minutes * 10) / 10;

/** The broadcast, or the highlight cut from it, as the person's own lists show it. */
async function source(live: LiveApi, broadcastId: string, highlightId?: string) {
  const broadcast = ((await live.get("/me/sessions", { include: "scheduled" })).sessions ?? []).find((s: any) => s.id === broadcastId);
  if (!broadcast) throw new Error(REFUSALS.BROADCAST_NOT_FOUND);
  if (broadcast.kind === "scheduled") throw new Error(REFUSALS.BROADCAST_NO_FILE);
  if (broadcast.source_job_id) throw new Error(REFUSALS.BROADCAST_ALREADY_A_DUB);
  // Live only knows the spoken language when the broadcast was interpreted; otherwise it repeats the last one's.
  const language = broadcast.languages?.length ? broadcast.original_language : undefined;
  if (highlightId) {
    const { highlights = [] } = await live.get(`/me/sessions/${broadcastId}/highlights`);
    const highlight = highlights.find((h: any) => h.id === highlightId);
    if (!highlight) throw new Error("That broadcast has no highlight with that id.");
    if (highlight.status !== "ready") throw new Error("That highlight isn't ready yet. Try again once it is.");
    const seconds: number | null = highlight.duration_seconds ?? null;
    return { id: highlightId, title: highlight.title, language, seconds };
  }
  if (broadcast.status !== "ended" || broadcast.recording_status !== "ready") {
    throw new Error(REFUSALS.BROADCAST_NOT_READY);
  }
  const ran = (Date.parse(broadcast.ended_at) - Date.parse(broadcast.started_at)) / 1000;
  return { id: broadcast.id, title: broadcast.title, language, seconds: ran > 0 ? ran : null };
}

/** Has Reedapt copy the recording into an upload, and answers its id. The same code gives the same upload. */
async function copy(reedapt: Reedapt, sessionId: string, code: string): Promise<string> {
  const start = (key: string) =>
    call<{ id: string }>(reedapt, "POST", "/uploads", { source_session_id: sessionId }, key);
  const key = `connector:live:${code}`;
  const { id } = await start(key);
  // A copy that failed earlier is remembered under its key for a day, so it gets one more under another.
  if ((await reedapt.uploads.retrieve(id)).status !== "failed") return id;
  return (await start(`${key}:${id}`)).id;
}

export function addBroadcastDubTool(
  server: Register,
  reedapt: () => Reedapt,
  live: () => LiveApi,
  twoStep: TwoStep,
  { downloadWait, startBy, highlights }: { downloadWait: number; startBy: number; highlights: boolean },
): void {
  server.registerTool(
    "dub_broadcast",
    {
      title: "Dub a broadcast",
      description:
        `Dubs a finished Reedapt Live broadcast${highlights ? ", or one of its highlights," : ""} into one or more languages, straight from Reedapt: nothing to download or upload. Uses one minute of the plan per minute of video, per language. If it answers that the recording is still being copied, call again with the same arguments and \`confirm\`. Returns one dub per language.` +
        ASK_FIRST,
      inputSchema: {
        broadcast_id: id("The broadcast's id, from list_broadcasts."),
        ...(highlights && { highlight_id: id("To dub one highlight instead of the whole broadcast: its id, from list_highlights.").optional() }),
        ...dubOptions,
        confirm: confirmArg,
      },
      annotations: changes(false, true),
    },
    ({ broadcast_id, highlight_id: chosen, source_language, target_languages, confirm, ...rest }) =>
      run(async () => {
        const languages = [...new Set(target_languages.map((l) => l.trim().toLowerCase()))].sort();
        const highlight_id = chosen as string | undefined;
        const found = await source(live(), broadcast_id, highlight_id);
        const spoken = source_language === "auto" ? (found.language ?? "auto") : source_language;
        const usage = await reedapt().usage.retrieve();
        const each = found.seconds === null ? null : tenth(found.seconds / 60);
        const would = {
          action: "Dub this broadcast",
          broadcast_id,
          ...(highlight_id && { highlight_id }),
          title: found.title,
          spoken_language: spoken === "auto" ? "Detected by Reedapt" : spoken,
          languages,
          ...rest,
          length_minutes: each ?? "Not known",
          minutes_needed: each === null ? "Not known" : tenth(each * languages.length),
        };
        // Shown but not part of the code: it moves once the dubs start, and sending again must not start more.
        const left = { minutes_left: usage.unlimited ? "Unlimited" : (usage.minutes_remaining ?? "Not known") };
        return twoStep(
          "dub_broadcast",
          would,
          confirm,
          async (code) => {
            const client = reedapt();
            let uploadId: string;
            try {
              uploadId = await copy(client, found.id, code);
            } catch (err) {
              throw plain(err);
            }
            const notStarted = {
              done: false,
              status: "copying_recording",
              upload_id: uploadId,
              next: "The dub has not started. Call dub_broadcast again with the same arguments and confirm, in about 30 seconds.",
            };
            const deadline = Math.min(Date.now() + downloadWait, startBy);
            for (;;) {
              const upload = await client.uploads.retrieve(uploadId);
              // "used": the dubs exist, and the same request below answers with them.
              if (upload.status === "uploaded" || upload.status === "used") break;
              if (upload.status === "failed") throw new Error(upload.error ?? "The recording couldn't be copied.");
              if (Date.now() + POLL > deadline) return notStarted;
              await new Promise((done) => setTimeout(done, POLL));
            }
            if (Date.now() > startBy) return notStarted;
            const params = { ...rest, source_language: spoken, target_languages: languages };
            const key = createHash("sha256").update(JSON.stringify([uploadId, params])).digest("hex");
            try {
              const made = await client.dubs.create({ ...params, upload_id: uploadId }, { idempotencyKey: `connector:${key}` });
              return { ...made, next: FOLLOW };
            } catch (err) {
              if (err instanceof APIError && err.status < 500) throw plain(err);
              throw new Error(
                `The dubs may or may not have started (${err instanceof Error ? err.message : err}). Call this again with the same arguments and confirm: it won't start them twice.`,
              );
            }
          },
          left,
        );
      }),
  );
}
