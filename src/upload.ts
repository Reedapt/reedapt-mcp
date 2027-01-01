// A box in the chat that takes a video from the person's device, for apps that can't pass an attached file.
import { createHash, randomUUID } from "node:crypto";
import type Reedapt from "reedapt";
import { APIError } from "reedapt";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { call } from "./dub-editing.js";
import { ownSubtitles, srtFields, subtitleArgs } from "./dub-extras.js";
import { type Row, addCard, rowOf } from "./progress.js";
import { READS, dubOptions, run, visible } from "./tools.js";
import { UPLOAD_CARD } from "./upload-card.js";

// Apps keep a card's page by its address, so a changed page needs a new one.
export const UPLOAD_URI = "ui://reedapt/upload-5.html";
const OLD_UPLOAD_URIS = ["ui://reedapt/upload-4.html", "ui://reedapt/upload-3.html", "ui://reedapt/upload-2.html", "ui://reedapt/upload-1.html"];
const UPLOAD_PAGE = "https://dub.reedapt.com/upload";
// On a dub, which box it came from.
const BOX = "upload_box";
export const WRITES = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;
/** For the card alone: the AI app isn't shown these tools. */
export const CARD_ONLY = { ui: { visibility: ["app"] }, "openai/visibility": "private", "openai/widgetAccessible": true };

const boxId = z.string().uuid();
const uploadId = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);

interface Signed {
  id: string;
  part_size: number;
  part_count: number;
  parts?: { part_number: number; url: string }[];
}

/** The answer as data too, which is what a card reads. */
export async function forCard(work: () => Promise<Record<string, unknown>>) {
  let value: Record<string, unknown> = {};
  const result = await run(async () => (value = await work()));
  return result.isError ? result : { ...result, structuredContent: visible(value) };
}

async function dubsOf(reedapt: Reedapt, box: string): Promise<Row[]> {
  const recent = (await reedapt.dubs.list({ limit: 50 })).data as (Row & { metadata?: Record<string, string> })[];
  return recent.filter((d) => d.metadata?.[BOX] === box).map(rowOf);
}

export function addUploadTools(server: McpServer, reedapt: () => Reedapt, origins: readonly string[], mediaOrigin?: string, cards = true, subtitles = false): void {
  server.registerTool(
    "upload_from_device",
    {
      title: "Upload from this device",
      description: !cards
        ? "Gives a link to the page where the person uploads a video or audio file from their computer or phone, with the language already chosen. Use it whenever the file is on their device. Settle the languages and the permission first, and check get_usage: a dub uses one minute of the plan per minute of video, per language."
        : "Shows a box in the chat where the person chooses a video or audio file from their computer or phone. The dub starts by itself once the file is uploaded, and the box then shows its progress. Use it whenever the file is on their device and not in the chat yet, instead of asking them to attach it, or when they attached one you can't pass to dub_media. Settle the languages and the permission first, and check get_usage: a dub uses one minute of the plan per minute of video, per language. Call it once per file.",
      inputSchema: {
        ...dubOptions,
        ...(subtitles && subtitleArgs),
        has_permission: z
          .boolean()
          .describe("True only when the person has said they own this recording, or may dub it and the voices in it. Ask them if they haven't said."),
      },
      annotations: READS,
      _meta: { ui: { resourceUri: UPLOAD_URI }, "ui/resourceUri": UPLOAD_URI, "openai/outputTemplate": UPLOAD_URI, "openai/widgetAccessible": true },
    },
    async ({ has_permission, subtitles: own, subtitles_are, ...chosen }) => {
      let upload: Record<string, unknown> = {};
      const result = await run(async () => {
        if (!has_permission) {
          throw new Error("Ask the person to confirm they own this recording, or have permission to dub it and the voices in it.");
        }
        const options = { ...chosen, ...ownSubtitles(own, subtitles_are, chosen.target_languages) };
        // Said now, not after a long upload.
        const [{ target_languages: offered }, usage] = await Promise.all([reedapt().languages.list(), reedapt().usage.retrieve()]);
        const missing = options.target_languages.filter((code) => !offered.includes(code.toLowerCase().split("-")[0]!));
        if (missing.length) throw new Error(`This account can't dub into ${missing.join(", ")} right now. It can dub into: ${offered.join(", ")}.`);
        if (!usage.unlimited && usage.minutes_remaining != null && usage.minutes_remaining <= 0) {
          throw new Error("This account has no dubbing minutes left. The person can get more at https://dub.reedapt.com.");
        }
        // For someone the box can't help, or whose app never shows it. The page takes one language.
        const [first, ...others] = options.target_languages;
        const page = `${UPLOAD_PAGE}?into=${encodeURIComponent(first!)}`;
        upload = { box: randomUUID(), options, page };
        return {
          status: "waiting_for_file",
          upload_page: page,
          ...(own !== undefined && { your_subtitles: "The box carries the subtitles. The upload_page doesn't: there the person adds the subtitle file themselves." }),
          next: !cards
            ? "This app can't show an upload box, so don't mention one. Give the person the upload_page link in full: it opens in Reedapt with the language already chosen, and they start the dub there." +
              (others.length ? " The page starts one language; once that dub is ready you can add the others with dub_more_languages if you have it." : "") +
              " Then find the dub with list_dubs."
            : "Some versions of the app don't show the box, and you can't tell. So say both, in one or two short sentences: they can choose the file in the box here (refreshing the page can bring it up), or else upload it at upload_page, which opens in Reedapt with the language already chosen. Give that link in full." +
            (others.length ? " The page starts one language; once that dub is ready you can add the others with dub_more_languages if you have it." : "") +
            " With the box, the dub starts by itself and the box follows it, so don't call dub_media or show_dub_progress for it. After the page, find the dub with list_dubs.",
        };
      });
      return result.isError ? result : { ...result, structuredContent: visible({ upload }) };
    },
  );

  server.registerTool(
    "start_card_upload",
    {
      title: "Start the upload",
      description: "Only the upload box uses this.",
      inputSchema: { filename: z.string().trim().min(1).max(255), size: z.number().int().positive() },
      annotations: WRITES,
      _meta: CARD_ONLY,
    },
    ({ filename, size }) =>
      forCard(async () => {
        const { id, part_size, part_count } = await call<Signed>(reedapt(), "POST", "/uploads", { filename, size });
        return { upload_id: id, part_size, part_count };
      }),
  );

  server.registerTool(
    "sign_card_upload",
    {
      title: "Continue the upload",
      description: "Only the upload box uses this.",
      inputSchema: { upload_id: uploadId, part_numbers: z.array(z.number().int().positive()).min(1).max(10) },
      annotations: WRITES,
      _meta: CARD_ONLY,
    },
    ({ upload_id, part_numbers }) =>
      forCard(async () => ({ parts: (await call<Signed>(reedapt(), "POST", `/uploads/${upload_id}/parts`, { part_numbers })).parts ?? [] })),
  );

  server.registerTool(
    "finish_card_upload",
    {
      title: "Finish the upload and start the dub",
      description: "Only the upload box uses this.",
      inputSchema: {
        upload_id: uploadId,
        parts: z.array(z.object({ part_number: z.number().int().positive(), etag: z.string().min(1).max(128) })).min(1).max(1000),
        box: boxId,
        options: z.object({ ...dubOptions, ...(subtitles && srtFields) }),
      },
      annotations: WRITES,
      _meta: CARD_ONLY,
    },
    ({ upload_id, parts, box, options }) =>
      forCard(async () => {
        // The same press sent twice starts one dub.
        const key = createHash("sha256").update(JSON.stringify([upload_id, options])).digest("hex");
        try {
          await call(reedapt(), "POST", `/uploads/${upload_id}/complete`, { parts });
          const made = await reedapt().dubs.create({ ...options, upload_id, metadata: { [BOX]: box } }, { idempotencyKey: `connector:${key}` });
          return { dubs: (made.dubs as Row[]).map(rowOf), refused: made.refused ?? [] };
        } catch (err) {
          // An earlier press got through and only its answer was lost.
          if (err instanceof APIError && (err.code === "UPLOAD_USED" || err.code === "ALREADY_STARTED")) {
            const dubs = await dubsOf(reedapt(), box);
            if (dubs.length) return { dubs, refused: [] };
          }
          throw err;
        }
      }),
  );

  server.registerTool(
    "find_card_dubs",
    {
      title: "Find this box's dubs",
      description: "Only the upload box uses this.",
      inputSchema: { box: boxId },
      annotations: READS,
      _meta: CARD_ONLY,
    },
    ({ box }) =>
      forCard(async () => ({ dubs: await dubsOf(reedapt(), box) })),
  );

  addCard(server, "upload", "Upload from this device", [UPLOAD_URI, ...OLD_UPLOAD_URIS], UPLOAD_CARD, origins, mediaOrigin);
}
