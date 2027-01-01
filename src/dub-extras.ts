// More of dubbing for the online connector: the person's own subtitles, and asking Reedapt for a change.
// Each is off unless the server is set to offer it.
import type Reedapt from "reedapt";
import { z } from "zod";
import { type Register, type TwoStep, WRITTEN_BY_OTHERS, changes, confirmArg, fromPeople } from "./confirm.js";
import { run } from "./tools.js";

export const DUB_EXTRAS = ["subtitles", "requests", "broadcast-upload", "line-editing"] as const;
export type DubExtra = (typeof DUB_EXTRAS)[number];
export const isDubExtra = (name: string): name is DubExtra => (DUB_EXTRAS as readonly string[]).includes(name);

// Under the dubbing API's own limit on a request, in any script.
const MAX_SUBTITLE_BYTES = 240_000;

export const subtitleArgs = {
  subtitles: z
    .string()
    .min(1)
    .max(200_000)
    .optional()
    .describe(
      "The person's own subtitles for this recording, as the whole text of an SRT file. Send it exactly as they gave it: never write, shorten or correct it yourself. Only with one target language.",
    ),
  subtitles_are: z
    .enum(["reference", "final"])
    .optional()
    .describe(
      "With subtitles. final: they are already in the target language and are the words to voice. reference (the default): a guide to what is said, which Reedapt still translates.",
    ),
};

/** The same, as the dubbing API names them. */
export const srtFields = { srt: z.string().min(1).max(200_000).optional(), srt_mode: z.enum(["reference", "final"]).optional() };

export function ownSubtitles(subtitles: string | undefined, subtitles_are: "reference" | "final" | undefined, languages: readonly string[]) {
  if (subtitles === undefined) {
    if (subtitles_are) throw new Error("Send the subtitles with subtitles_are.");
    return {};
  }
  if (new Set(languages).size !== 1) throw new Error("Own subtitles go with one target language. Dub the others in a separate call, without them.");
  if (Buffer.byteLength(JSON.stringify(subtitles)) > MAX_SUBTITLE_BYTES) {
    throw new Error("Those subtitles are too long to send from here. The person can add the file at https://dub.reedapt.com/upload.");
  }
  return { srt: subtitles, srt_mode: subtitles_are ?? ("reference" as const) };
}

const dubId = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,100}$/, "Not an id.")
  .describe("The dub's id, from the tool that started it or list_dubs.");

/** Reedapt's own editing assistant. It only ever proposes here: nothing changes without a yes. */
export function addRequestTools(server: Register, reedapt: () => Reedapt, twoStep: TwoStep): void {
  server.registerTool(
    "ask_reedapt",
    {
      title: "Ask Reedapt for a change",
      description:
        "Hands Reedapt a request about a finished dub in plain words, such as \"Is line 3 natural?\" or \"Make the greeting warmer\". Reedapt answers, or proposes a change and waits: the run then has status needs_input and a `proposal`. Nothing changes until answer_run. Each request counts against the plan's allowance. Accounts that don't have this yet get NOT_AVAILABLE." +
        WRITTEN_BY_OTHERS,
      inputSchema: {
        dub_id: dubId,
        request: z.string().trim().min(1).max(2000).describe("The request, in plain words. Say which lines (by number) when you can."),
      },
      annotations: changes(false, false),
    },
    ({ dub_id, request }) => run(async () => fromPeople({ ...(await reedapt().dubs.requests.create(dub_id, { text: request, autonomy: "ask" })) })),
  );

  server.registerTool(
    "answer_run",
    {
      title: "Answer a proposed change",
      description:
        "Answers a run from ask_reedapt that is waiting (status needs_input): `apply` makes the proposed change and voices those lines again, `decline` drops it. `apply` takes two steps: the first call changes nothing and returns what would happen and a `confirm` code. Ask the person, and call again with that code only if they say yes.",
      inputSchema: {
        run_id: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/, "Not an id.").describe("The run's id, from ask_reedapt."),
        choice: z.enum(["apply", "decline"]),
        confirm: confirmArg,
      },
      annotations: changes(true, false),
    },
    ({ run_id, choice, confirm }) =>
      run(async () => {
        const answer = async () => fromPeople({ ...(await reedapt().runs.answer(run_id, { choice })) });
        if (choice === "decline") return answer();
        const now = await reedapt().runs.retrieve(run_id);
        if (now.status !== "needs_input" || !now.proposal) throw new Error("There is no change waiting on this request.");
        const would = {
          action: "Apply this change and voice the changed lines again",
          dub_id: now.dub_id,
          run_id,
          request: now.request,
          change: now.proposal.summary,
          lines_changed: now.proposal.lines,
        };
        return twoStep("answer_run", would, confirm, answer);
      }),
  );
}
