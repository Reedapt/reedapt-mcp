// A picture for a broadcast, from a chat attachment or a link, sent on to Reedapt Live.
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { z } from "zod";
import type { LiveApi } from "./live-api.js";

const MAX_BYTES = 5 * 1024 * 1024;

export const attachedFile = z.object({
  download_url: z.string(),
  file_id: z.string(),
  mime_type: z.string().optional(),
  file_name: z.string().optional(),
});

export const pictureArgs = {
  picture: attachedFile
    .optional()
    .describe("A PNG or JPEG the person attached to the chat, which only some apps can pass. Never make up its fields."),
  picture_url: z.string().url().max(2000).optional().describe("An https:// link that downloads the PNG or JPEG itself."),
};

export interface Picture {
  url: string;
  /** What stays the same between the two calls: a file's link is signed again each time. */
  source: string;
}

export function pictureFrom(picture: z.infer<typeof attachedFile> | undefined, picture_url: string | undefined): Picture | undefined {
  if (picture && picture_url) throw new Error("Send picture or picture_url, not both.");
  if (picture) return { url: picture.download_url, source: picture.file_id };
  return picture_url === undefined ? undefined : { url: picture_url, source: picture_url };
}

const inside = new BlockList();
for (const [address, prefix] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16], ["224.0.0.0", 3]] as const) {
  inside.addSubnet(address, prefix, "ipv4");
}
for (const [address, prefix] of [["::", 127], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8], ["64:ff9b::", 96]] as const) {
  inside.addSubnet(address, prefix, "ipv6");
}

const BAD_LINK = "Send an https:// link to a picture on a public website, or attach the picture.";

/** The link comes from a chat, so it must not reach anything that isn't on the public internet. */
async function publicLink(link: string): Promise<URL> {
  const url = URL.canParse(link) ? new URL(link) : undefined;
  if (!url || url.protocol !== "https:" || url.port || url.username || url.password) throw new Error(BAD_LINK);
  if (isIP(url.hostname) || url.hostname.startsWith("[") || !url.hostname.includes(".")) throw new Error(BAD_LINK);
  const found = await lookup(url.hostname, { all: true }).catch(() => []);
  if (!found.length || found.some(({ address, family }) => inside.check(address, family === 6 ? "ipv6" : "ipv4"))) throw new Error(BAD_LINK);
  return url;
}

function kind(bytes: Uint8Array): "image/png" | "image/jpeg" | undefined {
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  return undefined;
}

async function download(link: string): Promise<Uint8Array> {
  const url = await publicLink(link);
  const parts: Uint8Array[] = [];
  let size = 0;
  let tooBig = false;
  try {
    const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(8_000) });
    if (!res.ok || !res.body) throw new Error();
    for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
      size += part.length;
      if (size > MAX_BYTES) {
        tooBig = true;
        break;
      }
      parts.push(part);
    }
  } catch {
    throw new Error("That picture couldn't be downloaded. The link must give the file itself, without redirecting.");
  }
  if (tooBig) throw new Error("That picture is over 5 MB. Use a smaller one.");
  return Buffer.concat(parts);
}

/** Saves the picture to the person's account and returns its id. */
export async function savePicture(live: LiveApi, picture: Picture): Promise<string> {
  const bytes = await download(picture.url);
  const type = kind(bytes);
  if (!type) throw new Error("That isn't a PNG or JPEG picture.");
  return (await live.upload("/thumbnails", bytes, type)).thumbnail_id;
}
