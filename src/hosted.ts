// The online connector: the same tools over HTTPS, for people who connect Claude, ChatGPT or
// another AI tool to their Reedapt account. The local server (index.ts) can read files on the person's computer;
// this one runs on ours, so it must never accept a path.
import { createHash } from "node:crypto";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import Reedapt, { APIError } from "reedapt";
import { z } from "zod";
import { addBroadcastDubTool } from "./broadcast-dubbing.js";
import { type Register, type TwoStep, confirmArg, twoStepFor } from "./confirm.js";
import { addDubEditingTools } from "./dub-editing.js";
import { addDubLineTools } from "./dub-lines.js";
import { type DubExtra, addRequestTools, ownSubtitles, subtitleArgs } from "./dub-extras.js";
import { addBroadcastUploadTools } from "./broadcast-upload.js";
import { addCameraTools } from "./camera.js";
import { LiveApi } from "./live-api.js";
import { addStudioTools } from "./live-studio.js";
import { addMoreLiveTools, addPublishDubTools, addPublishVideoTool } from "./live-more.js";
import { attachedFile } from "./picture.js";
import { addAirDubTool, addGoLiveTools } from "./go-live.js";
import { type LiveExtra, addLiveTools, releasesFor } from "./live.js";
import { addDubLibraryTools } from "./dub-library.js";
import { instructionsFor, addSharedTools, dubOptions, makeServer, run, wordsOf } from "./tools.js";
import { FOLLOW, addProgressTool } from "./progress.js";
import { addUploadTools } from "./upload.js";
import { VERSION } from "./version.js";

export interface HostedConfig {
  /** The address people add, such as https://mcp.reedapt.com/mcp. */
  resource: string;
  /** Where people sign in: the OAuth issuer. */
  issuer: string;
  /** Answers 200 for a connection that works. */
  connectionUrl: string;
  apiUrl: string;
  /** Reedapt Live's API. Without it there are no Live tools. */
  liveUrl?: string;
  /** Offers the tools that change a finished dub. */
  dubEditing?: boolean;
  /** Dubbing features not switched on everywhere yet; their tools and fields are left out unless named here. */
  dubExtras?: readonly DubExtra[];
  /** Whose connections get them: account ids, or "all". Left out, nobody's. */
  dubExtraUsers?: readonly string[];
  /** Offers dubbing a finished Live broadcast, to connections with both permissions. */
  broadcastDubbing?: boolean;
  /** Live features not everyone has yet; their tools are left out unless named here. */
  liveExtras?: readonly LiveExtra[];
  /** Where finished dubs are downloaded from, such as https://files.example.com. With it, the progress card plays them. */
  mediaOrigin?: string;
  /** Reedapt can fetch shared Google Drive links. */
  driveLinks?: boolean;
  /** Where uploads are sent. With it, a card in the chat takes a video from the person's device. */
  uploadOrigins?: readonly string[];
  /** Writes what each request asks for to the log: names only, never what was sent with them. */
  logRequests?: boolean;
  /** OpenAI's proof that we own the domain, while a submission is under review. */
  openaiChallenge?: string;
  /** The page a person is sent to when they open the address in a browser. */
  page?: string;
  /** Milliseconds to wait for a download before handing back. */
  downloadWait?: number;
  /** Milliseconds a wait_for_dub call takes while the dub is running. */
  waitHold?: number;
  /** Milliseconds one request may spend before it answers with an error. */
  timeLimit?: number;
}

// Some agents drop a tool call after 30 seconds, ChatGPT after about a minute; this leaves room for the calls around the wait.
const MAX_WAIT_SECONDS = 20;
const DOWNLOAD_POLL = 3_000;
const WAIT_HOLD = 5_000;
// Under the 30 seconds some agents allow, and far under Lambda's limit.
const TIME_LIMIT = 25_000;
// A dub is only started with this much of the time limit left, so its answer isn't cut off.
const START_ROOM = 10_000;
const CONNECTION_TTL = 60_000;
const REFUSAL_TTL = 60_000;
const MAX_REMEMBERED = 5_000;
const MAX_BODY = 512 * 1024;
/** The AI tools people connect. A call that says it comes from any other website is refused. */
const TOOL_SITES = [
  "claude.ai",
  "claude.com",
  "chatgpt.com",
  "chat.openai.com",
  "gemini.google.com",
  "grok.com",
  "x.ai",
  "cursor.com", // Grok Build
  "perplexity.ai",
  "mistral.ai",
  "manus.im",
  "notion.so",
  "notion.com",
  "muse.ai",
  "meta.ai",
];

const EXTENSIONS: Record<string, string> = {
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/webm": "webm",
  "video/x-matroska": "mkv",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
};

function fileName(file: z.infer<typeof attachedFile>): string | undefined {
  if (file.file_name && /\.[a-z0-9]{2,4}$/i.test(file.file_name)) return file.file_name;
  const extension = EXTENSIONS[file.mime_type ?? ""];
  return extension ? `${file.file_name || "upload"}.${extension}` : file.file_name;
}

function fromTool(origin: string): boolean {
  if (!URL.canParse(origin)) return false;
  const { protocol, hostname } = new URL(origin);
  return protocol === "https:" && TOOL_SITES.some((site) => hostname === site || hostname.endsWith(`.${site}`));
}

/** Dubs that spend a lot at once wait for a yes: more languages than this in one call, or this many dubs in an hour. */
const MANY_LANGUAGES = 3;
const MANY_DUBS = 5;

async function manyLately(reedapt: Reedapt): Promise<boolean> {
  // Only a brake: if the list can't be read, the dub's own checks still apply.
  const recent = (await reedapt.dubs.list({ limit: MANY_DUBS }).catch(() => undefined))?.data ?? [];
  const oldest = recent[MANY_DUBS - 1]?.created_at;
  if (!oldest) return false;
  // The API's times are UTC and don't say so.
  const at = Date.parse(/(Z|[+-]\d\d:\d\d)$/.test(oldest) ? oldest : `${oldest}Z`);
  return Date.now() - at < 3_600_000;
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

type Scope = "dubbing" | "live";

function addDubTool(server: McpServer, reedapt: () => Reedapt, twoStep: TwoStep, downloadWait: number, startBy: number, drive = false, subtitles = false): void {
  server.registerTool(
    "dub_media",
    {
      title: "Dub a video or audio file",
      description:
        "Dubs a video or audio file into one or more languages: detects the language spoken and the speakers, transcribes, translates and voices it, keeping the timing, the music and the sound effects. Send all the languages in one call. Uses one minute of the person's plan per minute of video, per language, so tell them the languages and check get_usage before a long one. Returns one dub per language, and in `refused` any language that didn't start and why: tell the person. If the file is still being fetched it returns an `upload_id` instead: call this again with that upload_id and the same languages. More than three languages at once, or many dubs within an hour, take two steps: the first call starts nothing and returns what would happen and a `confirm` code. Ask the person, and call again with that code only if they say yes.",
      inputSchema: {
        media_url: z.string().url().optional().describe(`An https:// link that downloads the video or audio file itself (mp4, mov, mkv, webm, avi, m4v, mpeg, mp3, wav, m4a, aac, flac or ogg). A shared Dropbox${drive ? " or Google Drive" : ""} link to one file works. Links to YouTube, ${drive ? "" : "Google Drive, "}Vimeo or social media pages don't.`),
        filename: z
          .string()
          .trim()
          .min(1)
          .max(255)
          .optional()
          .describe("With media_url, only if the link doesn't end in the file's name: a name with the right ending, such as talk.mp4."),
        file: attachedFile
          .optional()
          .describe("A file the person already attached to the chat, which only some apps can pass. Never make up its fields. If nothing is attached, or you can't pass it, call upload_from_device if you have it; otherwise ask for a direct link or an upload at https://dub.reedapt.com/upload."),
        upload_id: z.string().optional().describe("From an earlier call that was still fetching the file."),
        ...dubOptions,
        ...(subtitles && subtitleArgs),
        has_permission: z
          .boolean()
          .describe("True only when the person has said they own this recording, or may dub it and the voices in it. Ask them if they haven't said."),
        confirm: confirmArg,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      _meta: { "openai/fileParams": ["file"] },
    },
    ({ media_url, filename, file, upload_id, has_permission, confirm, subtitles: own, subtitles_are, ...params }) =>
      run(async () => {
        if (!has_permission) {
          throw new Error("Ask the person to confirm they own this recording, or have permission to dub it and the voices in it.");
        }
        if ([media_url, file, upload_id].filter(Boolean).length !== 1) {
          throw new Error("Send one of media_url, file or upload_id.");
        }
        const url = media_url ?? file?.download_url;
        if (url && !/^https:\/\//i.test(url)) throw new Error("The link must start with https://.");
        const languages = [...new Set(params.target_languages)].sort();
        // Checked before anything is fetched.
        const srt = ownSubtitles(own, subtitles_are, languages);
        const asked = { ...params, ...srt };
        const would = (source: string) => ({ action: "Start these dubs", source, languages, cost: "One minute of the plan per minute of video, for each language" });
        // A file's link is signed again on every call; its id stays.
        const source = upload_id ?? media_url ?? file!.file_id;
        const many = languages.length > MANY_LANGUAGES || (await manyLately(reedapt()));
        if (many) {
          const agreed = await twoStep("dub_media", would(source), confirm, async () => undefined);
          if (agreed) return agreed;
        }
        let id = upload_id;
        if (!id && url) {
          const upload = await reedapt().uploads.fromUrl(url, {
            wait: false,
            filename: file ? fileName(file) : filename,
          });
          id = upload.id;
        }
        if (!id) throw new Error("Send one of media_url, file or upload_id.");
        // Already agreed to: the code for carrying on goes with the upload.
        const carryOn = many ? ((await twoStep("dub_media", would(id), undefined, async () => undefined)) as { confirm: string }).confirm : undefined;
        const notStarted = {
          status: "fetching_file",
          upload_id: id,
          ...(carryOn && { confirm: carryOn }),
          next: `The dub has not started. Call dub_media again with this upload_id${carryOn ? ", this confirm" : ""} and the same languages.`,
        };
        const deadline = Math.min(Date.now() + downloadWait, startBy);
        for (;;) {
          const upload = await reedapt().uploads.retrieve(id);
          if (upload.status === "uploaded") break;
          if (upload.status === "failed") throw new Error(`The file couldn't be fetched: ${upload.error ?? "no reason given"}`);
          if (upload.status === "used") throw new Error("This upload has already been used for a dub. Find it with list_dubs. If that dub failed, send the link or file again.");
          if (Date.now() + DOWNLOAD_POLL > deadline) return notStarted;
          await sleep(DOWNLOAD_POLL);
        }
        if (Date.now() > startBy) return notStarted;
        // The same call sent twice starts one dub.
        const key = createHash("sha256").update(JSON.stringify([id, asked])).digest("hex");
        try {
          const made = await reedapt().dubs.create({ ...asked, upload_id: id }, { idempotencyKey: `connector:${key}` });
          return { ...made, next: FOLLOW };
        } catch (err) {
          if (err instanceof APIError && err.status < 500) {
            if (err.code === "UPLOAD_USED") throw err;
            throw new Error(
              `${wordsOf(err)} No dub was started. The file is still here: once this is sorted out, call dub_media with upload_id "${id}" instead of the link or file.` +
                (err.code === "TOO_MANY_DUBS_RUNNING" ? " Send only as many languages as the plan can run now, and the rest when those finish (dub_more_languages, or the link again)." : ""),
            );
          }
          // Sending the link or file again would make a new upload, and so a second dub.
          throw new Error(
            `The dub may or may not have started (${wordsOf(err)}). Check list_dubs. To try again, call dub_media with upload_id "${id}" and the same languages, not the link or file.`,
          );
        }
      }),
  );
}

/** The names of the tools an add function registers. */
function namesOf(add: (server: Register) => void): string[] {
  const names: string[] = [];
  const collector = { registerTool: (name: string) => names.push(name), registerResource: () => undefined };
  add(collector as unknown as Register);
  return names;
}

/** What a request asks for (its method, and the tool or card it names), without using up its body. */
async function asked(request: Request): Promise<{ method: string; name: string }[]> {
  if (Number(request.headers.get("content-length")) > MAX_BODY) return [];
  try {
    const text = await request.clone().text();
    if (text.length > MAX_BODY) return [];
    return [JSON.parse(text)]
      .flat()
      .filter((message) => typeof message?.method === "string")
      .map(({ method, params }) => ({ method, name: String((method === "resources/read" ? params?.uri : params?.name) ?? "") }));
  } catch {
    // Not JSON: the transport answers that.
    return [];
  }
}

export type Handler = (request: Request) => Promise<Response>;

export function makeHandler(config: HostedConfig): Handler {
  const resource = new URL(config.resource);
  const metadataPath = "/.well-known/oauth-protected-resource";
  const metadataUrl = `${resource.origin}${metadataPath}${resource.pathname}`;
  // Which connections worked in the last minute and what each may do, by the token's hash.
  const working = new Map<string, { until: number; scopes: Scope[]; user: string }>();
  // The extras that reach the person behind each connection, kept as long.
  const reaching = new Map<string, { until: number; extras: Set<LiveExtra> }>();
  // And which were refused. A renewed connection has a new token, so this can't hold it back.
  const refused = new Map<string, number>();
  const remember = <T>(map: Map<string, T>, hash: string, value: T) => {
    if (map.size >= MAX_REMEMBERED) map.clear();
    map.set(hash, value);
  };

  // What this deployment can be asked to do, and which permission each tool needs.
  const offered: Scope[] = config.liveUrl ? ["dubbing", "live"] : ["dubbing"];
  const extras = new Set(config.liveExtras ?? []);
  const uploads = config.uploadOrigins?.length ? config.uploadOrigins : undefined;
  const never = () => undefined as never;
  const unasked: TwoStep = async () => undefined;
  const offersGoLive = extras.has("go-live");
  const dubExtras = new Set(config.dubExtras ?? []);
  const dubExtraUsers = new Set(config.dubExtraUsers ?? []);
  const subtitles = dubExtras.has("subtitles");
  const requests = Boolean(config.dubEditing) && dubExtras.has("requests");
  const lineEditing = Boolean(config.dubEditing) && dubExtras.has("line-editing");
  // The box, dubbing's upload and Live's schedule all have to be there.
  const broadcastUpload = uploads && config.liveUrl && offersGoLive && dubExtras.has("broadcast-upload") ? uploads : undefined;
  const needs = new Map<string, Scope[]>();
  const tools: Record<Scope, string[]> = {
    dubbing: namesOf((server) => {
      addDubTool(server as McpServer, never, unasked, 0, 0);
      addProgressTool(server as McpServer, never);
      if (uploads) addUploadTools(server as McpServer, never, uploads);
      addSharedTools(server as McpServer, never, { maxWait: MAX_WAIT_SECONDS, testKeys: false });
      if (config.dubEditing) {
        addDubEditingTools(server, never, unasked);
        addDubLibraryTools(server, never, unasked);
      }
      if (requests) addRequestTools(server, never, unasked);
      if (lineEditing) addDubLineTools(server, never, unasked);
    }),
    live: config.liveUrl ? namesOf((server) => {
      addLiveTools(server, never, unasked, extras);
      addStudioTools(server, never, unasked, extras);
      addMoreLiveTools(server, never, unasked, extras);
      if (offersGoLive && extras.has("videos")) addPublishVideoTool(server, never, unasked);
      if (offersGoLive) addGoLiveTools(server, never, unasked);
      if (offersGoLive && extras.has("camera")) addCameraTools(server as McpServer, never);
    }) : [],
  };
  for (const [scope, names] of Object.entries(tools)) {
    for (const name of names) needs.set(name, [scope as Scope]);
  }
  const broadcastDubbing = config.broadcastDubbing && config.liveUrl;
  if (broadcastDubbing) {
    for (const name of namesOf((server) => addBroadcastDubTool(server, never, never, unasked, { downloadWait: 0, startBy: 0, highlights: extras.has("highlights") }))) {
      needs.set(name, ["dubbing", "live"]);
    }
  }

  if (offersGoLive && extras.has("air-dub") && config.liveUrl) {
    for (const name of namesOf((server) => addAirDubTool(server, never, never, unasked))) needs.set(name, ["dubbing", "live"]);
  }

  if (offersGoLive && extras.has("publish-dubs") && config.liveUrl) {
    for (const name of namesOf((server) => addPublishDubTools(server, never, never, unasked))) needs.set(name, ["dubbing", "live"]);
  }

  if (broadcastUpload) {
    for (const name of namesOf((server) => addBroadcastUploadTools(server as McpServer, never, never, unasked, unasked, broadcastUpload))) needs.set(name, ["dubbing", "live"]);
  }

  const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
    });

  const signIn = (invalid: boolean) =>
    json(
      401,
      { error: invalid ? "invalid_token" : "unauthorized", error_description: "Connect your Reedapt account to use this." },
      {
        "www-authenticate": `Bearer ${invalid ? 'error="invalid_token", ' : ""}resource_metadata="${metadataUrl}", scope="${offered.join(" ")}"`,
      },
    );

  const moreAccess = (scopes: Scope[]) => {
    const scope = scopes.join(" ");
    return json(
      403,
      { error: "insufficient_scope", error_description: "Connect Reedapt again and allow this to use it." },
      { "www-authenticate": `Bearer error="insufficient_scope", scope="${scope}", resource_metadata="${metadataUrl}"` },
    );
  };

  /**
   * What the connection may do, or null if it has ended. Asked before the dubbing API sees the token: a pile
   * of bad tokens would get this server's address held off there.
   */
  async function connected(token: string): Promise<{ scopes: Scope[]; user: string } | null> {
    const hash = createHash("sha256").update(token).digest("hex");
    const known = working.get(hash);
    if (known && known.until > Date.now()) return known;
    working.delete(hash);
    if ((refused.get(hash) ?? 0) > Date.now()) return null;
    refused.delete(hash);
    const res = await fetch(config.connectionUrl, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 401) {
      remember(refused, hash, Date.now() + REFUSAL_TTL);
      return null;
    }
    if (!res.ok) throw new Error(`connection check answered ${res.status}`);
    const { scopes: named, user_id } = ((await res.json()) ?? {}) as { scopes?: unknown; user_id?: unknown };
    // An Auth that doesn't say yet only ever gave dubbing.
    const scopes = Array.isArray(named)
      ? (["dubbing", "live"] as const).filter((scope) => named.includes(scope))
      : (["dubbing"] as Scope[]);
    const found = { scopes, user: typeof user_id === "string" || typeof user_id === "number" ? `user:${user_id}` : token };
    remember(working, hash, { until: Date.now() + CONNECTION_TTL, ...found });
    return found;
  }

  /** The extras switched on here that this person has. Unsure means without the ones still being released. */
  async function extrasFor(token: string, api: LiveApi): Promise<Set<LiveExtra>> {
    const gated = [...extras].filter((extra) => releasesFor(extra).length);
    if (!gated.length) return extras;
    const hash = createHash("sha256").update(token).digest("hex");
    const known = reaching.get(hash);
    if (known && known.until > Date.now()) return known.extras;
    const out = await api.get<{ releases?: string[] }>("/me/releases").then((r) => r.releases ?? [], () => undefined);
    const has = new Set([...extras].filter((extra) => releasesFor(extra).every((release) => out?.includes(release))));
    if (out) remember(reaching, hash, { until: Date.now() + CONNECTION_TTL, extras: has });
    return has;
  }

  return async (request) => {
    const answerBy = Date.now() + (config.timeLimit ?? TIME_LIMIT);
    const { pathname } = new URL(request.url);
    if (request.method === "GET") {
      if (pathname === "/health") return json(200, { ok: true });
      if (pathname === metadataPath || pathname === metadataPath + resource.pathname) {
        return json(
          200,
          {
            resource: config.resource,
            authorization_servers: [config.issuer],
            scopes_supported: offered,
            bearer_methods_supported: ["header"],
            resource_name: "Reedapt",
          },
          { "cache-control": "public, max-age=300", "access-control-allow-origin": "*" },
        );
      }
      if (pathname === "/.well-known/openai-apps-challenge" && config.openaiChallenge) {
        return new Response(config.openaiChallenge, { headers: { "content-type": "text/plain" } });
      }
    }
    // Tools ask for JSON or an event stream, and have to be told to sign in instead.
    if (config.page && request.method === "GET" && (pathname === "/" || pathname === resource.pathname)
      && !request.headers.has("authorization") && /\btext\/html\b/.test(request.headers.get("accept") ?? "")) {
      return new Response(null, { status: 302, headers: { location: config.page, "cache-control": "no-store" } });
    }
    if (pathname !== resource.pathname) return json(404, { error: "not_found" });
    const origin = request.headers.get("origin");
    if (origin && !fromTool(origin)) {
      // A tool that can't connect because of this shows up here.
      console.error("refused origin:", JSON.stringify(origin.slice(0, 100)));
      return json(403, { error: "forbidden" });
    }

    const header = request.headers.get("authorization") ?? "";
    const token = /^bearer /i.test(header) ? header.slice(7).trim() : "";
    if (!token) return signIn(false);
    // Only a connection's own live key: never a test key, or anything else sent by mistake.
    if (!/^rk_live_[A-Za-z0-9_-]{16,100}$/.test(token)) return signIn(true);
    let scopes: Scope[];
    let user: string;
    try {
      const found = await connected(token);
      if (!found) return signIn(true);
      ({ scopes, user } = found);
    } catch (err) {
      console.error("connection check failed:", err instanceof Error ? err.message : err);
      return json(503, { error: "unavailable", error_description: "Reedapt can't be reached right now. Try again in a minute." }, { "retry-after": "30" });
    }
    // Nothing is pushed to clients and no session is kept, so there is no stream to open or close.
    if (request.method !== "POST") return json(405, { error: "method_not_allowed" }, { allow: "POST" });

    const wanted = await asked(request);
    // Whether an app ever fetched a card is the first thing to know when it doesn't show one.
    if (config.logRequests) console.log("asked:", JSON.stringify(wanted).slice(0, 300), (request.headers.get("user-agent") ?? "").slice(0, 60));
    const missing = wanted
      .filter(({ method }) => method === "tools/call")
      .flatMap(({ name }) => needs.get(name) ?? [])
      .filter((scope) => !scopes.includes(scope));
    if (missing.length) return moreAccess([...new Set(missing)]);

    // One clock for every API call this request makes.
    const late = new AbortController();
    const timer = setTimeout(
      () => late.abort(new Error("Reedapt took too long to answer. Try again in a minute.")),
      answerBy - Date.now(),
    );
    const client = new Reedapt({
      apiKey: token,
      baseURL: config.apiUrl,
      timeout: 15_000,
      // A retry can sleep for a minute on Retry-After; the AI tool can call again instead.
      maxRetries: 0,
      fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.any([init!.signal!, late.signal]) }),
      defaultHeaders: { "User-Agent": `reedapt-connector/${VERSION}` },
    });
    // Gemini never asks for a card's page, so an answer there mustn't send people looking for one.
    const cards = !/^Google\b/.test(request.headers.get("user-agent") ?? "");
    const api = config.liveUrl && scopes.includes("live") ? new LiveApi(config.liveUrl, token, late.signal, `reedapt-connector/${VERSION}`) : undefined;
    const theirs = api ? await extrasFor(token, api) : new Set<LiveExtra>();
    const goLive = theirs.has("go-live");
    const dubMore = dubExtraUsers.has("all") || dubExtraUsers.has(user.replace(/^user:/, ""));
    const ownSubtitles = subtitles && dubMore;
    const server = makeServer(instructionsFor({ drive: config.driveLinks, box: Boolean(uploads), cards, goLive, airDub: goLive && theirs.has("air-dub") && scopes.includes("dubbing"), subtitles: ownSubtitles, ownVideo: Boolean(broadcastUpload) && dubMore && goLive && cards && scopes.includes("dubbing") }));
    const twoStep = twoStepFor(token);
    if (scopes.includes("dubbing")) {
      addDubTool(server, () => client, twoStep, config.downloadWait ?? MAX_WAIT_SECONDS * 1000, answerBy - START_ROOM, config.driveLinks, ownSubtitles);
      addProgressTool(server, () => client, config.mediaOrigin);
      if (uploads) addUploadTools(server, () => client, uploads, config.mediaOrigin, cards, ownSubtitles);
      addSharedTools(server, () => client, {
        maxWait: MAX_WAIT_SECONDS,
        testKeys: false,
        hold: config.waitHold ?? WAIT_HOLD,
        finalFileTool: config.dubEditing,
        twoStep,
      });
      if (config.dubEditing) {
        addDubEditingTools(server, () => client, twoStep);
        addDubLibraryTools(server, () => client, twoStep);
      }
      if (requests && dubMore) addRequestTools(server, () => client, twoStep);
      if (lineEditing && dubMore) addDubLineTools(server, () => client, twoStep);
    }
    if (api) {
      addLiveTools(server, () => api, twoStep, theirs);
      addStudioTools(server, () => api, twoStep, theirs);
      addMoreLiveTools(server, () => api, twoStep, theirs);
      if (goLive) {
        // Where the app shows cards, the person can go live from one.
        const camera = theirs.has("camera") && cards;
        if (camera) addCameraTools(server, () => api);
        addGoLiveTools(server, () => api, twoStep, camera);
        if (theirs.has("videos")) addPublishVideoTool(server, () => api, twoStep);
        if (theirs.has("publish-dubs") && scopes.includes("dubbing")) addPublishDubTools(server, () => client, () => api, twoStep);
        if (theirs.has("air-dub") && scopes.includes("dubbing")) addAirDubTool(server, () => client, () => api, twoStep, theirs.has("repeats"));
        if (broadcastUpload && dubMore && cards && scopes.includes("dubbing")) addBroadcastUploadTools(server, () => client, () => api, twoStep, twoStepFor(user), broadcastUpload);
      }
      if (broadcastDubbing && scopes.includes("dubbing")) {
        addBroadcastDubTool(server, () => client, () => api, twoStep, {
          downloadWait: config.downloadWait ?? MAX_WAIT_SECONDS * 1000,
          startBy: answerBy - START_ROOM,
          highlights: extras.has("highlights"),
        });
      }
    }
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
      maxRequestBodySize: MAX_BODY,
    });
    await server.connect(transport);
    try {
      const response = await transport.handleRequest(request);
      // Read it all before closing the server that is writing it.
      const body = response.body ? await response.arrayBuffer() : null;
      return new Response(body, { status: response.status, headers: response.headers });
    } finally {
      clearTimeout(timer);
      await server.close();
    }
  };
}
