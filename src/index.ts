#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import Reedapt from "reedapt";
import { z } from "zod";
import { addEditingTools, addSharedTools, dubOptions, makeServer, run } from "./tools.js";
import { VERSION } from "./version.js";

// Clients give up on a tool call after a few minutes; waiting longer is the caller's loop.
const MAX_WAIT_SECONDS = 240;

let client: Reedapt | undefined;
function reedapt(): Reedapt {
  client ??= new Reedapt({ defaultHeaders: { "User-Agent": `reedapt-mcp/${VERSION}` } });
  return client;
}

const server = makeServer();
addSharedTools(server, reedapt, { maxWait: MAX_WAIT_SECONDS, testKeys: true });
addEditingTools(server, reedapt);

server.registerTool(
  "dub_media",
  {
    title: "Dub a video or audio file",
    description:
      "Uploads a local file (an absolute path) or a public https link, and starts one dub per target language. Returns as soon as the dubs have started; dubbing takes minutes. Then call wait_for_dub or get_dub. Languages the plan can't dub into come back under `refused` with a reason. Live keys use plan minutes, so confirm the languages with the person first. Test keys dub only video files, and only the first 60 seconds.",
    inputSchema: {
      source: z.string().min(1).describe("An absolute path to a local video or audio file, or a public https:// link to one."),
      ...dubOptions,
      metadata: z
        .record(z.string(), z.string())
        .optional()
        .describe("Your own labels, returned on the dub and in webhooks."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  ({ source, ...params }) =>
    run(async () => {
      const isLink = /^https?:\/\//i.test(source);
      if (!isLink && !source.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(source)) {
        throw new Error("`source` must be an absolute path or an https:// link.");
      }
      return reedapt().dub(source, params);
    }),
);

await server.connect(new StdioServerTransport());
