// Going live with the person's camera from a card in the chat. The picture goes straight from their device to Reedapt;
// only the connection's description passes through here, so the card is never given a pass or a stream key.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { CAMERA_CARD } from "./camera-card.js";
import { broadcasts, broadcastId, showBroadcast } from "./live.js";
import type { LiveApi } from "./live-api.js";
import { MIME } from "./progress.js";
import { READS } from "./tools.js";
import { CARD_ONLY, WRITES, forCard } from "./upload.js";

// Apps keep a card's page by its address, so a changed page needs a new one.
export const CAMERA_URI = "ui://reedapt/camera-2.html";
/** Chats opened before an update still ask for these. */
const OLD_CAMERA_URIS = ["ui://reedapt/camera-1.html"];
/** When a broadcast that was got ready is taken by the next one the person starts. */
const EARLY = 30 * 60_000;
const LATE = 2 * 3_600_000;

const card = (s: any) => {
  const { id, title, status, url } = showBroadcast(s) as Record<string, unknown>;
  return { id, title, status, url };
};

/** The broadcast go_live got ready, which carries the title and the languages. */
async function ready(api: LiveApi) {
  const { items } = await api.get("/me/scheduled-content", { status: "upcoming", limit: 100 });
  const away = (s: any) => Date.parse(s.scheduled_at) - Date.now();
  return (items ?? [])
    .filter((s: any) => s.kind === "live" && s.status === "scheduled" && away(s) < EARLY && away(s) > -LATE)
    .sort((a: any, b: any) => Math.abs(away(a)) - Math.abs(away(b)))[0];
}

const onAir = async (api: LiveApi) => (await broadcasts(api)).find((s) => s.status === "live");

export function addCameraTools(server: McpServer, live: () => LiveApi): void {
  server.registerTool(
    "open_camera",
    {
      title: "Open the camera box",
      description:
        "Shows a box in the chat with the person's camera and a Go live button, for the broadcast that go_live has just got ready. Call it once, after go_live is confirmed. They turn the camera on and press Go live themselves; the box then shows that they are live and lets them end it.",
      inputSchema: {},
      annotations: READS,
      _meta: { ui: { resourceUri: CAMERA_URI }, "ui/resourceUri": CAMERA_URI, "openai/outputTemplate": CAMERA_URI, "openai/widgetAccessible": true },
    },
    async () => {
      let camera: Record<string, unknown> = {};
      const result = await forCard(async () => {
        const api = live();
        const [next, now] = await Promise.all([ready(api), onAir(api)]);
        if (now) throw new Error(`This account is already live with "${now.title}".`);
        if (!next) throw new Error("There is no broadcast ready to start. Use go_live first, to set its title and languages.");
        camera = { title: next.title, languages: next.interpretation?.to ?? [] };
        return {
          camera,
          next: "The box is in the chat and nothing is on air yet. In one short sentence, ask the person to turn on the camera there and press Go live, and to keep this chat open while they are live. Don't say they are live until the box or list_broadcasts says so.",
        };
      });
      return result;
    },
  );

  server.registerTool(
    "send_camera",
    {
      title: "Go live from the box",
      description: "Only the camera box uses this.",
      inputSchema: {
        offer: z.string().startsWith("v=0").max(64_000),
        broadcast_id: broadcastId.optional().describe("The box's own broadcast, when its connection dropped."),
        phone: z.boolean().default(false),
      },
      annotations: WRITES,
      _meta: CARD_ONLY,
    },
    ({ offer, broadcast_id, phone }) =>
      forCard(async () => {
        const api = live();
        const [next, now] = await Promise.all([broadcast_id ? undefined : ready(api), onAir(api)]);
        if (now && now.id !== broadcast_id) throw new Error(`You're already live with "${now.title}". End that first.`);
        if (broadcast_id && !now) throw new Error("That broadcast has ended.");
        // Without one it would go out with no title, in the wrong languages.
        if (!broadcast_id && !next) throw new Error("This box is from an earlier broadcast. Ask to go live again.");
        const { whip_url, token } = await api.send("POST", "/me/browser-broadcast", { phone });
        const sorry = "Reedapt couldn't take the picture just now. Try again.";
        const res = await fetch(whip_url, {
          method: "POST",
          headers: { "content-type": "application/sdp", authorization: `Bearer ${token}` },
          body: offer,
          redirect: "error",
          signal: AbortSignal.timeout(8_000),
        }).catch(() => undefined);
        if (!res?.ok) {
          console.error("camera: the gateway answered", res?.status ?? "nothing");
          throw new Error(sorry);
        }
        return { answer: await res.text() };
      }),
  );

  server.registerTool(
    "check_camera",
    {
      title: "Check the box's broadcast",
      description: "Only the camera box uses this.",
      inputSchema: { broadcast_id: broadcastId.optional() },
      annotations: READS,
      _meta: CARD_ONLY,
    },
    ({ broadcast_id }) =>
      forCard(async () => {
        const all = await broadcasts(live());
        const found = all.find((s) => (broadcast_id ? s.id === broadcast_id : s.status === "live"));
        return { broadcast: found ? card(found) : null };
      }),
  );

  server.registerTool(
    "end_camera",
    {
      title: "End the box's broadcast",
      description: "Only the camera box uses this.",
      inputSchema: { broadcast_id: broadcastId },
      annotations: WRITES,
      _meta: CARD_ONLY,
    },
    ({ broadcast_id }) =>
      forCard(async () => {
        const api = live();
        const found = (await broadcasts(api)).find((s) => s.id === broadcast_id);
        // Ended already, by itself or from somewhere else, is what was asked for.
        if (found && found.status !== "live") return { broadcast: card(found) };
        return { broadcast: card(await api.send("POST", `/me/sessions/${broadcast_id}/end`)) };
      }),
  );

  [CAMERA_URI, ...OLD_CAMERA_URIS].forEach((uri, n) =>
    server.registerResource(n ? `camera-old-${n}` : "camera", uri, { title: "Go live", mimeType: MIME }, async () => ({
      contents: [{
        uri,
        mimeType: MIME,
        text: CAMERA_CARD,
        _meta: { ui: { prefersBorder: true, csp: { connectDomains: [], resourceDomains: [] }, permissions: { camera: {}, microphone: {} } } },
      }],
    })),
  );
}
