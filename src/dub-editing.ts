// Changing a finished dub, for the online connector. Off unless the server is set to offer it.
import Reedapt, { APIError } from "reedapt";
import { z } from "zod";
import { ASK_FIRST, type Register, type TwoStep, WRITTEN_BY_OTHERS, changes, confirmArg, fromPeople } from "./confirm.js";
import { FOLLOW } from "./progress.js";
import { READS, addLineTools, run } from "./tools.js";

const id = (what: string) =>
  z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,100}$/, "Not an id.")
    .describe(what);
const dubId = id("The dub's id, from the tool that started it or list_dubs.");
const line = z.number().int().min(1).describe("The line number from list_lines.");

/** The library has no methods for these yet, so they go through its general request. */
export function call<T = any>(reedapt: Reedapt, method: "GET" | "POST" | "PATCH", path: string, body?: unknown, idempotencyKey?: string) {
  return reedapt.request<T>(
    { method: method as "GET" | "POST", path, body, retry: method === "GET" ? "safe" : "unsafe" },
    { idempotencyKey },
  );
}

export function addDubEditingTools(server: Register, reedapt: () => Reedapt, twoStep: TwoStep): void {
  server.registerTool(
    "get_speakers",
    {
      title: "Get a dub's speakers",
      description: "Who speaks in a finished dub: each speaker's name, gender, voice and line numbers." + WRITTEN_BY_OTHERS,
      inputSchema: { dub_id: dubId },
      annotations: READS,
    },
    ({ dub_id }) => run(async () => fromPeople(await call(reedapt(), "GET", `/dubs/${dub_id}/speakers`))),
  );

  server.registerTool(
    "list_voices",
    {
      title: "List a dub's voices",
      description: "The voices a dub's speakers can be given, by gender.",
      inputSchema: { dub_id: dubId },
      annotations: READS,
    },
    ({ dub_id }) => run(() => call(reedapt(), "GET", `/dubs/${dub_id}/voices`)),
  );

  server.registerTool(
    "change_speaker",
    {
      title: "Change a speaker",
      description:
        "Changes a speaker's name, gender or voice. It doesn't voice anything again: a new voice or gender is only heard after their lines are re-voiced (revoice_line), one at a time and each with a yes. Say how many lines that is first; for a speaker with many, https://dub.reedapt.com is quicker. For a woman's or man's voice, choose one from list_voices.",
      inputSchema: {
        dub_id: dubId,
        speaker_id: id("The speaker's id, from get_speakers."),
        name: z.string().trim().min(1).max(100).optional(),
        gender: z.enum(["male", "female", "neutral"]).optional(),
        voice: z.string().min(1).max(100).optional().describe("A voice from list_voices."),
      },
      annotations: changes(true, true),
    },
    ({ dub_id, speaker_id, ...change }) =>
      run(async () => {
        if (Object.values(change).every((v) => v === undefined)) throw new Error("Say what to change: name, gender or voice.");
        const speaker = await call(reedapt(), "PATCH", `/dubs/${dub_id}/speakers/${speaker_id}`, change);
        if (change.gender === undefined && change.voice === undefined) return fromPeople({ speaker });
        return fromPeople({
          speaker,
          revoiced: false,
          lines_to_revoice: speaker.lines,
          note: "Nothing has been voiced again yet. To hear the change, re-voice these lines with revoice_line, one at a time, then make the final file.",
        });
      }),
  );

  server.registerTool(
    "revoice_line",
    {
      title: "Voice a line again",
      description:
        "Records one line of a dub again with its current words and voice, replacing the recording it has. One line at a time: while the dub is busy (DUB_BUSY), wait and check get_dub." +
        ASK_FIRST,
      inputSchema: { dub_id: dubId, line, confirm: confirmArg },
      annotations: changes(true, false),
    },
    ({ dub_id, line, confirm }) =>
      run(async () => {
        const { lines } = await reedapt().dubs.lines.list(dub_id);
        const now = lines.find((l) => l.line === line);
        if (!now) throw new Error(`There's no line ${line}; this dub has ${lines.length}.`);
        const would = {
          action: "Voice this line again, replacing its recording. The words stay the same.",
          dub_id,
          line,
          speaker: now.speaker,
          old_words: now.text,
          new_words: now.text,
          delivery_style: now.delivery_style ?? null,
          voice_instructions: now.voice_instructions ?? null,
        };
        return twoStep("revoice_line", would, confirm, () => call(reedapt(), "POST", `/dubs/${dub_id}/lines/${line}/revoice`));
      }),
  );

  server.registerTool(
    "dub_more_languages",
    {
      title: "Dub into more languages",
      description:
        "Makes new dubs of this dub's original, one per language, so the file isn't needed again. Each uses the original's length in minutes from the plan." + ASK_FIRST,
      inputSchema: {
        dub_id: dubId,
        target_languages: z.array(z.string().trim().toLowerCase().min(2).max(20)).min(1).max(30).describe("Codes from list_languages."),
        confirm: confirmArg,
      },
      annotations: changes(false, true),
    },
    ({ dub_id, target_languages, confirm }) =>
      run(async () => {
        const languages = [...new Set(target_languages)].sort();
        const dub = await reedapt().dubs.retrieve(dub_id);
        const usage = await reedapt().usage.retrieve();
        const each = dub.duration_minutes ?? null;
        const would = {
          action: "Dub into more languages",
          dub_id,
          languages,
          minutes_per_language: each,
          minutes_needed: each === null ? "Not known" : Math.round(each * languages.length * 10) / 10,
        };
        // Shown but not part of the code: it moves once the dubs start, and sending again must not start more.
        const left = { minutes_left: usage.unlimited ? "Unlimited" : (usage.minutes_remaining ?? "Not known") };
        return twoStep(
          "dub_more_languages",
          would,
          confirm,
          async (code) => {
            try {
              const made = await call(reedapt(), "POST", `/dubs/${dub_id}/languages`, { target_languages: languages }, `connector:more:${code}`);
              return { ...made, next: FOLLOW };
            } catch (err) {
              if (err instanceof APIError && err.status < 500) throw err;
              throw new Error(
                `The dubs may or may not have started (${err instanceof Error ? err.message : err}). Call this again with the same arguments and confirm: it won't start them twice.`,
              );
            }
          },
          left,
        );
      }),
  );

  server.registerTool(
    "make_final_file",
    {
      title: "Make the final file",
      description:
        "Builds a changed dub's video or audio file with every change. If the answer is working, check get_final_file until it is ready, then use get_dub_files.",
      inputSchema: { dub_id: dubId },
      annotations: changes(false, true, false),
    },
    ({ dub_id }) => run(() => call(reedapt(), "POST", `/dubs/${dub_id}/export`)),
  );

  server.registerTool(
    "get_final_file",
    {
      title: "Check the final file",
      description:
        "Whether a dub's files have every change: ready, working (being changed), needed (call make_final_file) or failed (call make_final_file again).",
      inputSchema: { dub_id: dubId },
      annotations: READS,
    },
    ({ dub_id }) => run(() => call(reedapt(), "GET", `/dubs/${dub_id}/export`)),
  );

  addLineTools(server, reedapt, twoStep);
}
