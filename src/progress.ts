// A card in the chat that follows dubs by itself: the page asks this server again without the AI app.
import type Reedapt from "reedapt";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { CARD } from "./progress-card.js";
import { READS, run, visible } from "./tools.js";

// Apps keep a card's page by its address, so a changed page needs a new one.
export const CARD_URI = "ui://reedapt/dub-progress-4.html";
// Old chats, and apps that remember the tools, still ask for these: they get today's page.
const OLD_CARD_URIS = ["ui://reedapt/dub-progress-3.html", "ui://reedapt/dub-progress-2.html", "ui://reedapt/dub-progress-1.html"];
export const MIME = "text/html;profile=mcp-app";

/** Added to an answer that starts dubs. */
export const FOLLOW =
  "Call show_dub_progress once with these dub ids. Where the app can show it, the card updates by itself, so don't draw your own or keep checking. Reedapt also emails the person when a dub is ready, unless they turned that off.";

export interface Row {
  id: string;
  name?: string | null;
  target_language?: string | null;
  status: string;
  stage?: string | null;
  progress: number;
  error?: { message?: string } | null;
  url?: string | null;
}

/** The page, allowed to play finished dubs. */
export const playing = (page: string): string => page.replace("<html ", "<html data-plays ");

/** Only what a card shows of a dub. */
export const rowOf = (d: Row): Row => ({
  id: d.id,
  name: d.name ?? null,
  target_language: d.target_language ?? null,
  status: d.status,
  stage: d.stage ?? null,
  progress: d.progress,
  error: d.error?.message ? { message: d.error.message } : null,
  url: d.url ?? null,
});

/** Serves a card's page, at its address and the ones it had before. */
export function addCard(server: McpServer, name: string, title: string, [uri, ...old]: string[], text: string, connectDomains: readonly string[], mediaOrigin?: string): void {
  const _meta = { ui: { prefersBorder: true, csp: { connectDomains: [...connectDomains], resourceDomains: mediaOrigin ? [mediaOrigin] : [] } } };
  const page = mediaOrigin ? playing(text) : text;
  [uri!, ...old].forEach((address, n) =>
    server.registerResource(n ? `${name}-old-${n}` : name, address, { title, mimeType: MIME }, async () => ({
      contents: [{ uri: address, mimeType: MIME, text: page, _meta }],
    })),
  );
}

/** mediaOrigin is where finished dubs are downloaded from; with it the card can play them. */
export function addProgressTool(server: McpServer, reedapt: () => Reedapt, mediaOrigin?: string): void {
  const plays = mediaOrigin ? " and plays or downloads each one when it is done" : " and offers the download when each is done";
  server.registerTool(
    "show_dub_progress",
    {
      title: "Show dub progress",
      description:
        `Shows the progress of one or more dubs in a card that updates by itself${plays}. Call it once after starting dubs, with all their ids, and when the person asks how their dubs are going or wants to watch one. If the app can't show the card, tell the person the status it returns.`,
      inputSchema: { dub_ids: z.array(z.string().min(1).max(100)).min(1).max(30).describe("The dubs' ids, from the tool that started them or list_dubs.") },
      annotations: READS,
      _meta: {
        ui: { resourceUri: CARD_URI },
        "ui/resourceUri": CARD_URI, "openai/outputTemplate": CARD_URI,
        "openai/widgetAccessible": true,
      },
    },
    async ({ dub_ids }) => {
      let dubs: Row[] = [];
      const result = await run(async () => {
        // One read finds recent dubs, however many are followed; older ones are asked for by id.
        const recent = new Map(((await reedapt().dubs.list({ limit: 50 })).data as Row[]).map((d) => [d.id, d]));
        const rows = await Promise.all(
          [...new Set(dub_ids)].map(async (id) => recent.get(id) ?? ((await reedapt().dubs.retrieve(id)) as Row)),
        );
        dubs = rows.map(rowOf);
        return { dubs };
      });
      return result.isError ? result : { ...result, structuredContent: visible({ dubs }) };
    },
  );

  addCard(server, "dub-progress", "Dub progress", [CARD_URI, ...OLD_CARD_URIS], CARD, [], mediaOrigin);
}
