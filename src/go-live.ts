// Going live from the chat, for the online connector: a live broadcast to start now, a dub that airs by
// itself, and ending a broadcast.
import type Reedapt from "reedapt";
import { z } from "zod";
import { ASK_FIRST, type Register, type TwoStep, changes, confirmArg } from "./confirm.js";
import {
  LANGUAGES_START, PUBLIC, REMINDERS, broadcasts, checkPlan, description, future, interpretation, into, broadcastId,
  ownBroadcast, showBroadcast, showSchedule, spoken, title,
} from "./live.js";
import { LiveApi, id, spelled, when } from "./live-api.js";
import { run } from "./tools.js";

const GO_LIVE_PAGE = "https://reedapt.live/go-live";
/** A start this close is taken by the next broadcast the person starts. */
const SOON = 2 * 60_000;
const START_NOW =
  `Nothing is on air yet. Give the person ${GO_LIVE_PAGE} in full: the title and languages are already set, and they allow the camera there and press Go live. If they use streaming software, they start it there instead. It has to start within 2 hours. Their stream key is on that page: never ask for it.`;

async function onAir(api: LiveApi) {
  return (await broadcasts(api)).find((s) => s.status === "live");
}

/** Said instead where the app shows cards. */
const START_HERE =
  `Nothing is on air yet. If they are using their camera, call open_camera now: it shows a box in the chat with their camera and a Go live button. Also give the person ${GO_LIVE_PAGE} in full, in one short sentence, for when the box or its camera doesn't work, or they use streaming software; the title and languages are already set there too. It has to start within 2 hours. Their stream key is on that page: never ask for it.`;

export function addGoLiveTools(server: Register, live: () => LiveApi, twoStep: TwoStep, camera = false): void {
  server.registerTool(
    "go_live",
    {
      title: "Go live now",
      description:
        "Gets a live broadcast ready to start right now, with the person's camera or streaming software: sets its title and languages, announces it, and gives the link where they press Go live. This doesn't put them on air by itself: a browser only lets the person turn their camera on. For a later time use schedule_broadcast. To put a finished dub on air with nobody pressing anything, use air_dub if you have it." +
        ASK_FIRST,
      inputSchema: { title, description: description.optional(), spoken_language: spoken.optional(), interpret_into: into.optional(), confirm: confirmArg },
      annotations: changes(false, false),
    },
    ({ title, description = "", spoken_language, interpret_into, confirm }) =>
      run(async () => {
        const api = live();
        const now = await onAir(api);
        if (now) throw new Error(`This account is already live with "${now.title}". End that first (end_broadcast), if the person wants to.`);
        const languages = interpretation(spoken_language, interpret_into);
        const left = await checkPlan(api, languages?.to);
        const would = {
          action: "Get a live broadcast ready to start now",
          title,
          description,
          ...(languages && { interpretation: languages, interpretation_note: LANGUAGES_START }),
          visibility: PUBLIC,
          emails: REMINDERS,
          going_live: "The person presses Go live themselves, or starts their streaming software.",
        };
        return twoStep("go_live", would, confirm, async () => {
          // The same confirmation sent twice announces one broadcast.
          const upcoming = await api.get("/me/scheduled-content", { status: "upcoming", limit: 100 });
          const same = (upcoming.items ?? []).find(
            (s: any) => s.kind === "live" && s.status === "scheduled" && s.title === title && Math.abs(Date.parse(s.scheduled_at) - Date.now()) < 5 * SOON,
          );
          const ready = same ?? (await api.send("POST", "/me/scheduled-live", {
            title, description, scheduled_at: new Date(Date.now() + SOON).toISOString(), interpretation: languages,
          }));
          return { done: true, on_air: false, go_live_page: GO_LIVE_PAGE, broadcast: showSchedule(ready), next: camera ? START_HERE : START_NOW };
        }, left);
      }),
  );

  server.registerTool(
    "end_broadcast",
    {
      title: "End a live broadcast",
      description:
        "Ends the person's broadcast that is on air now, for everyone watching. It can't be started again. The recording of a live broadcast is kept; a video or dub that airs by itself leaves no replay when it is ended early. If they stream from their own software, tell them before they confirm to stop it there first: software that keeps sending can start a new broadcast. Leave broadcast_id out to end the one on air." +
        ASK_FIRST,
      inputSchema: { broadcast_id: broadcastId.optional(), confirm: confirmArg },
      annotations: changes(true, true),
    },
    ({ broadcast_id, confirm }) =>
      run(async () => {
        const api = live();
        const now = broadcast_id ? await ownBroadcast(api, broadcast_id) : await onAir(api);
        if (!now) throw new Error("Nothing is on air on this account right now.");
        if (now.status === "ended") return { done: true, already_ended: true, broadcast: showBroadcast(now) };
        if (now.status !== "live") throw new Error("That broadcast isn't on air.");
        const byItself = now.kind === "scheduled";
        const would = {
          action: "End this live broadcast",
          broadcast: now.title,
          broadcast_id: now.id,
          started_at: now.started_at,
          effect: `It stops for everyone watching and can't be started again. ${byItself ? "Ended early, it leaves no replay on their profile. The dub or video itself isn't deleted." : "The recording is kept."}`,
          ...(!byItself && { streaming_software: "If they stream from their own software, they should stop it there first, or it can start a new broadcast." }),
          can_be_undone: false,
        };
        return twoStep("end_broadcast", would, confirm, async () => ({
          done: true,
          broadcast: showBroadcast(await api.send("POST", `/me/sessions/${now.id}/end`)),
          ...(!byItself && { next: "If the person streams from their own software, make sure it is stopped there too, or it can start a new broadcast." }),
        }));
      }),
  );
}

/** The dub's finished file, or why it can't go on air. */
async function videoOf(reedapt: Reedapt, dubId: string) {
  const dub = await reedapt.dubs.retrieve(dubId);
  if (dub.status !== "completed") throw new Error("That dub isn't finished yet. Only a completed dub can go on air.");
  const found = (await reedapt.dubs.files(dubId)) as Awaited<ReturnType<Reedapt["dubs"]["files"]>> & { up_to_date?: boolean };
  if (found.up_to_date === false) {
    throw new Error("The dub was changed since its file was made. Make the final file first (make_final_file, or Download in Reedapt), then try again.");
  }
  const file = found.files.find((f) => f.kind === "dub");
  if (!file) throw new Error("That dub has no file to put on air.");
  return { dub, file };
}

const WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"] as const;
const repeatWeekly = z
  .object({
    every_weeks: z.number().int().min(1).max(52).default(1),
    days: z.array(z.enum(WEEKDAYS)).min(1).max(7).optional().describe("Left out, the day of starts_at. The first date must be one of them."),
    timezone: z.string().trim().min(1).max(64).describe("The person's time zone, such as Africa/Lagos, so the hour stays the same all year."),
    until: when.optional().describe("No airing after this."),
  })
  .describe("Airs it again every week or few weeks. Needs starts_at.");

export function addAirDubTool(server: Register, reedapt: () => Reedapt, live: () => LiveApi, twoStep: TwoStep, repeats = false): void {
  server.registerTool(
    "air_dub",
    {
      title: "Put a dub on air",
      description:
        "Broadcasts a finished dub on Reedapt Live like a live event, by itself: nobody has to press anything. An audio dub airs over a still picture. Give starts_at for a date and time, or leave it out to go on air as soon as the file has been checked, which takes longer for a longer recording. Up to 1 GB. Change or cancel it with change_scheduled_broadcast and cancel_scheduled_broadcast." +
        ASK_FIRST,
      inputSchema: {
        dub_id: id("The dub's id, from list_dubs."),
        title,
        description: description.optional(),
        starts_at: when.optional(),
        ...(repeats && { repeat_weekly: repeatWeekly.optional() }),
        interpret_into: into.optional().describe("More languages to interpret it into live while it airs, as many as the plan allows (get_live_plan). Leave out for none."),
        confirm: confirmArg,
      },
      annotations: changes(false, false),
    },
    (args) =>
      run(async () => {
        const { dub_id, title, description = "", starts_at, interpret_into, confirm } = args;
        const repeat = (args as { repeat_weekly?: z.infer<typeof repeatWeekly> }).repeat_weekly;
        if (repeat && starts_at === undefined) throw new Error("To repeat it, give starts_at: the first date and time.");
        const recurrence = repeat && {
          frequency: "weekly",
          interval: repeat.every_weeks,
          weekdays: repeat.days,
          timezone: repeat.timezone,
          ends_at: repeat.until && new Date(repeat.until).toISOString(),
        };
        const api = live();
        const at = starts_at === undefined ? undefined : future(starts_at);
        const { dub, file } = await videoOf(reedapt(), dub_id);
        const language = dub.target_language?.toLowerCase().split("-")[0];
        // Left to the account's usual settings, a dub would be interpreted from whatever they usually speak.
        const languages = spoken.safeParse(language).success ? { from: language!, to: interpret_into ?? [] } : undefined;
        if (!languages && interpret_into?.length) throw new Error("Live interpretation doesn't support the language this dub is in. Leave the languages out.");
        const left = await checkPlan(api, languages?.to);
        const would = {
          action: "Put this dub on air on Reedapt Live",
          dub_id,
          title,
          description,
          language: dub.target_language,
          starts: starts_at === undefined ? "As soon as the file has been checked" : spelled(starts_at),
          ...(at && { starts_at, starts_at_utc: at }),
          ...(repeat && {
            repeats: { ...repeat, stopping: "cancel_scheduled_broadcast calls off one date. Stopping all of them is done in Reedapt." },
          }),
          ...(languages?.to.length && { interpretation: languages }),
          visibility: PUBLIC,
          emails: REMINDERS,
          starts_by_itself: true,
          ...(dub.audio && { picture: "It is audio only, so viewers see a still picture." }),
        };
        return twoStep("air_dub", would, confirm, async () => {
          // The same confirmation sent twice airs it once.
          const upcoming = await api.get("/me/scheduled-content", { status: "upcoming", limit: 100 });
          const same = (upcoming.items ?? []).find(
            (s: any) => s.kind === "video" && s.title === title && (at ? Date.parse(s.scheduled_at) === Date.parse(at) : s.air_when_ready || Math.abs(Date.parse(s.scheduled_at) - Date.now()) < 5 * SOON),
          );
          if (same) return { done: true, already_scheduled: true, broadcast: showSchedule(same) };
          const made = await api.send("POST", "/me/scheduled-video", {
            title, description, interpretation: languages, source_url: file.url, file_name: file.filename,
            ...(at ? { scheduled_at: at } : { when_ready: true }),
            ...(recurrence && { recurrence }),
          });
          return {
            done: true,
            on_air: false,
            broadcast: showSchedule(made),
            next: "It isn't on air yet: Reedapt copies and checks the file first. Don't say it is live until get_scheduled_broadcast shows status live. If its status becomes failed, tell the person it didn't air.",
          };
        }, left);
      }),
  );
}
