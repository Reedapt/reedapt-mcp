// The editor's changes to a finished dub's lines, for the online connector. Off unless the server is set
// to offer them.
import { createHash } from "node:crypto";
import type Reedapt from "reedapt";
import { z } from "zod";
import { ASK_FIRST, type Register, type TwoStep, WRITTEN_BY_OTHERS, changes, confirmArg, fromPeople } from "./confirm.js";
import { call } from "./dub-editing.js";
import { READS, run } from "./tools.js";

const id = (what: string) =>
  z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,100}$/, "Not an id.")
    .describe(what);
const dubId = id("The dub's id, from list_dubs.");
const line = z.number().int().min(1).describe("The line number from get_timeline.");
const ms = z.number().int().min(0);
const version = z.string().min(1).max(64).describe("`version` from get_timeline. The change is refused if anyone has changed the lines since.");
const speakerId = id("The speaker's id, from get_timeline.");

const SEE = "Call get_timeline again for the new line numbers and version.";
const NOT_HERE = " Undoing this is done in Reedapt's editor, not from here.";

const after = (made: any) => ({
  ...made,
  next:
    (made.status === "rebuilding" ? "Reedapt is working on it; check get_final_file. " : "Use make_final_file to put it into the files. ") +
    (made.needs_voicing?.length ? `Lines ${made.needs_voicing.join(", ")} aren't voiced yet: revoice_line, one at a time, with a yes each. ` : "") +
    SEE,
});

type Line = { line: number; start_ms: number; end_ms: number; speaker: string | null; text: string };

export function addDubLineTools(server: Register, reedapt: () => Reedapt, twoStep: TwoStep): void {
  const base = (dub: string) => `/dubs/${dub}/editing`;
  const timeline = (dub: string) => call(reedapt(), "GET", base(dub));
  const change = async (dub: string, what: string, body: unknown) => after(await call(reedapt(), "POST", `${base(dub)}/${what}`, body));

  /** The lines as they are now, refusing a version that has moved on before anything is shown. */
  async function at(dub: string, seen: string, numbers: number[]) {
    const now = await timeline(dub);
    if (now.version !== seen) throw new Error("The dub's lines have changed since you read them. Call get_timeline again.");
    const lines: Line[] = numbers.map((n) => {
      const found = now.lines.find((l: Line) => l.line === n);
      if (!found) throw new Error(`There's no line ${n}; this dub has ${now.lines.length}.`);
      return found;
    });
    return { now, lines };
  }

  server.registerTool(
    "get_timeline",
    {
      title: "Get a dub's timeline",
      description:
        "A finished dub's lines with their times in milliseconds, speaker, words and volumes, the speakers, and where the original sound is kept. Read it before changing lines: it gives the `version` those changes need." +
        WRITTEN_BY_OTHERS,
      inputSchema: { dub_id: dubId },
      annotations: READS,
    },
    ({ dub_id }) => run(async () => fromPeople(await timeline(dub_id))),
  );

  server.registerTool(
    "change_line_timing",
    {
      title: "Change a line's timing",
      description:
        "Moves a line, or makes it longer or shorter. Moving it without changing its length keeps its recording. A different length voices the line again, which takes two steps: the first call changes nothing and returns what would happen and a `confirm` code. Ask the person, and call again with that code only if they say yes.",
      inputSchema: { dub_id: dubId, version, line, start_ms: ms, end_ms: ms, confirm: confirmArg },
      annotations: changes(true, true, false),
    },
    ({ dub_id, confirm, ...timing }) =>
      run(async () => {
        if (timing.end_ms <= timing.start_ms) throw new Error("The line must end after it starts.");
        const { lines } = await at(dub_id, timing.version, [timing.line]);
        const now = lines[0]!;
        const save = () => change(dub_id, "timing", timing);
        if (now.end_ms - now.start_ms === timing.end_ms - timing.start_ms) return save();
        const would = {
          action: "Change this line's length and voice it again",
          dub_id,
          line: timing.line,
          words: now.text,
          from: { start_ms: now.start_ms, end_ms: now.end_ms },
          to: { start_ms: timing.start_ms, end_ms: timing.end_ms },
          version: timing.version,
        };
        return twoStep("change_line_timing", would, confirm, save);
      }),
  );

  server.registerTool(
    "split_line",
    {
      title: "Split a line",
      description: "Cuts a line in two at a moment inside it. " + SEE,
      inputSchema: { dub_id: dubId, version, line, at_ms: ms.describe("Where to cut, in the dub's time.") },
      annotations: changes(true, false, false),
    },
    ({ dub_id, ...body }) => run(() => change(dub_id, "split", body)),
  );

  server.registerTool(
    "merge_lines",
    {
      title: "Merge lines",
      description: "Joins lines that follow one another into one, and voices it again." + NOT_HERE + ASK_FIRST,
      inputSchema: { dub_id: dubId, version, lines: z.array(line).min(2).max(20), confirm: confirmArg },
      annotations: changes(true, false, false),
    },
    ({ dub_id, confirm, ...body }) =>
      run(async () => {
        const numbers = [...new Set(body.lines)].sort((a, b) => a - b);
        const { lines } = await at(dub_id, body.version, numbers);
        const would = {
          action: "Merge these lines into one and voice it again",
          dub_id,
          version: body.version,
          lines: lines.map((l) => ({ line: l.line, speaker: l.speaker, words: l.text })),
        };
        return twoStep("merge_lines", would, confirm, () => change(dub_id, "merge", { version: body.version, lines: numbers }));
      }),
  );

  server.registerTool(
    "add_line",
    {
      title: "Add a line",
      description:
        "Adds a line where nothing is said yet. It is silent until voiced with revoice_line. Removing a line is done in Reedapt's editor, so check the words and times with the person first.",
      inputSchema: {
        dub_id: dubId,
        version,
        speaker_id: speakerId,
        start_ms: ms,
        end_ms: ms,
        text: z.string().trim().min(1).max(2000).describe("What is said, in the dub's language."),
        original_text: z.string().trim().max(2000).optional().describe("The same in the original's language."),
      },
      annotations: changes(false, false, false),
    },
    ({ dub_id, ...body }) => run(() => change(dub_id, "lines", body)),
  );

  server.registerTool(
    "move_line_to_speaker",
    {
      title: "Give a line to another speaker",
      description: "Says a line is another speaker's. If their voice differs, the line has to be voiced again with revoice_line before it is heard.",
      inputSchema: { dub_id: dubId, version, line, speaker_id: speakerId },
      annotations: changes(true, true, false),
    },
    ({ dub_id, ...body }) => run(() => change(dub_id, "speaker", body)),
  );

  server.registerTool(
    "keep_original_sound",
    {
      title: "Keep a line's original sound",
      description: "Plays the original recording for a line's time instead of the dubbed voice: for a laugh, a song or a name." + NOT_HERE,
      inputSchema: { dub_id: dubId, version, line },
      annotations: changes(true, false, false),
    },
    ({ dub_id, ...body }) => run(() => change(dub_id, "keep-original", body)),
  );

  server.registerTool(
    "set_mix_levels",
    {
      title: "Set volumes",
      description: "How loud the dubbed voice and the background are: 1 is as made, 0 is silent, 2 is the most. Without `lines` it applies to every line.",
      inputSchema: {
        dub_id: dubId,
        version,
        lines: z.array(line).min(1).max(1000).optional(),
        voice: z.number().min(0).max(2).optional(),
        background: z.number().min(0).max(2).optional(),
      },
      annotations: changes(true, true, false),
    },
    ({ dub_id, ...body }) =>
      run(async () => {
        if (body.voice === undefined && body.background === undefined) throw new Error("Say which volume: voice or background.");
        return change(dub_id, "volume", body);
      }),
  );

  server.registerTool(
    "suggest_translation",
    {
      title: "Suggest another translation",
      description:
        "Asks for a fresh translation of one line. Nothing is saved: to use it, edit the line's words. Each request counts against the account's allowance." + WRITTEN_BY_OTHERS,
      inputSchema: { dub_id: dubId, line },
      annotations: changes(false, false, false),
    },
    ({ dub_id, ...body }) => run(async () => fromPeople({ ...(await call(reedapt(), "POST", `${base(dub_id)}/retranslate`, body)) })),
  );

  server.registerTool(
    "replace_subtitles",
    {
      title: "Replace a dub's subtitles",
      description:
        "Replaces every line of a finished dub with the person's own subtitle file in the dub's language, and voices them again. The present lines are lost." + NOT_HERE + ASK_FIRST,
      inputSchema: {
        dub_id: dubId,
        version,
        srt: z.string().min(1).max(200_000).describe("The whole .srt file, as the person gave it."),
        confirm: confirmArg,
      },
      annotations: changes(true, false, false),
    },
    ({ dub_id, version, srt, confirm }) =>
      run(async () => {
        const { now } = await at(dub_id, version, []);
        const cues = srt.split("\n").filter((l) => l.includes("-->")).length;
        if (!cues) throw new Error("That isn't a subtitle file: send the whole .srt.");
        const would = {
          action: "Replace all the lines with these subtitles and voice them again",
          dub_id,
          version,
          lines_now: now.lines.length,
          lines_after: cues,
          starts_with: srt.slice(0, 400),
          subtitles_checksum: createHash("sha256").update(srt).digest("hex").slice(0, 16),
        };
        return twoStep("replace_subtitles", would, confirm, () => change(dub_id, "subtitles", { version, srt }));
      }),
  );
}
