// The online connector's calls to Reedapt Live, with the person's own connection.
import { z } from "zod";

const TIMEOUT = 10_000;

/** Why Live said no, in words for the person. */
const REFUSALS: Record<string, string> = {
  not_allowed: "Connected apps can't do that.",
  insufficient_scope: "This connection doesn't have permission for that. Connect Reedapt again and allow it.",
  not_released: "This isn't available on your account yet.",
  invalid_key: "This connection has ended. Connect Reedapt again.",
  temporarily_unavailable: "Reedapt can't do that right now. Try again in a minute.",
  start_too_soon: "That start time is too soon. Choose a later one.",
  invalid_title: "The title must be 1 to 255 characters.",
  invalid_title_or_time: "Give a title of 1 to 255 characters and a start time in the future.",
  description_too_long: "That description is too long.",
  schedule_live: "That broadcast is live now. End it from Reedapt.",
  schedule_ended: "That broadcast has already ended.",
  schedule_not_editable: "That broadcast can't be changed any more.",
  interpretation_language: "Live interpretation doesn't support one of those languages.",
  interpretation_targets: "That is too many languages to interpret into. Choose fewer.",
  interpretation_closed: "Live interpretation isn't available on this account right now. Leave the languages out.",
  plan_languages: "That's more languages than this account's plan interprets into. Choose fewer.",
  source_unavailable: "Reedapt couldn't copy that file. Try again in a minute.",
  unsupported_content_type: "Only an MP4 video, or MP3 or M4A audio, can go on air.",
  invalid_file: "Reedapt couldn't use that file.",
  source_not_allowed: "Reedapt can't put that file on air.",
  scheduling_not_enabled: "Reedapt can't put videos on air right now. Try again later.",
  file_too_large: "That file is over 1 GB, the most that can go on air.",
  storage_quota_reached: "This account's space for videos that go on air is full. The person can remove some at https://reedapt.live/studio.",
  too_many_uploads: "Too many videos in the last hour. Try again later.",
  not_live: "That broadcast isn't on air.",
  too_many_requests: "Too many requests for now. Don't repeat the call: the person can try again in a few minutes, or within the hour.",
  too_many_scheduled: "This account already has 100 live broadcasts coming up, the most it can have. One has to be cancelled first.",
  creator_not_found: "This account has no profile on Reedapt Live yet. The person can set it up at https://reedapt.live/studio.",
  invalid_profile: "Reedapt Live couldn't take that profile. Check the name, the description and the links.",
  invalid_cursor: "That cursor isn't valid. Call again without one.",
  invalid_request: "Reedapt couldn't read that. Check the values, then try again.",
  // Replay trims.
  edit_in_progress: "An earlier trim of this video is still being made. Try again when it's done.",
  edit_limit: "This video has been edited as often as it can be today. Try again tomorrow.",
  invalid_ranges: "Those parts can't be kept. Each needs to be at least a second, inside the video, without overlapping.",
  too_long: "Videos over 6 hours can't be edited.",
  live_now: "That broadcast is still on air.",
  not_ready: "That video isn't ready to be edited yet.",
  private: "A private video can't be edited.",
  taken_down: "That video was taken down, so it can't be changed.",
  // Videos, reminders, redirects and repeats.
  not_prepared: "That file isn't ready to publish yet.",
  content_in_use: "That file is already published, or is set to air.",
  video_storage_full: "This account's space for videos is full.",
  invalid_language: "Give the language spoken in the video, such as en.",
  redirect_unavailable: "This broadcast can't send viewers on.",
  target_unavailable: "That broadcast can't be chosen right now.",
  invalid_reminder_line: "Keep the line short and plain, with no links.",
  reminder_already_sent: "The reminder has already gone out.",
  invalid_recurrence: "Give a time zone such as Africa/Lagos, and a number of weeks from 1 to 52.",
  invalid_recurrence_timezone: "That time zone isn't known. Use one such as Africa/Lagos.",
  invalid_recurrence_weekdays: "Give each day once.",
  scheduled_at_not_in_recurrence: "The first date must fall on one of the chosen days, in that time zone.",
  invalid_recurrence_end: "The end must leave time for at least one repeat.",
  // Collaborators.
  too_many: "A broadcast can have up to 4 collaborators.",
  self: "The person is already on their own broadcast: leave them out.",
};

export const NOT_RELEASED = REFUSALS.not_released;

const UNSURE = "The change may or may not have been made. Check before trying again.";

export type Query = Record<string, string | number | undefined>;

export class LiveApi {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    /** Aborted when the request this belongs to is out of time. */
    private readonly late: AbortSignal,
    private readonly userAgent: string,
  ) {}

  get<T = any>(path: string, query?: Query): Promise<T> {
    return this.send<T>("GET", path, undefined, query);
  }

  upload<T = any>(path: string, bytes: Uint8Array, type: "image/png" | "image/jpeg"): Promise<T> {
    const form = new FormData();
    form.set("file", new Blob([new Uint8Array(bytes)], { type }), type === "image/png" ? "picture.png" : "picture.jpg");
    return this.send<T>("POST", path, form);
  }

  send<T = any>(method: string, path: string, body?: unknown, query?: Query): Promise<T> {
    return this.call(method, path, body, query).catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      // Nothing that reaches the AI tool or a log may carry the key.
      throw new Error(message.split(this.token).join("[key]"));
    }) as Promise<T>;
  }

  private async call(method: string, path: string, body?: unknown, query?: Query): Promise<unknown> {
    const url = new URL(this.baseUrl.replace(/\/+$/, "") + path);
    for (const [name, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(name, String(value));
    }
    const reads = method === "GET";
    let status: number;
    let text: string;
    try {
      const res = await fetch(url, {
        method,
        headers: {
          authorization: `Bearer ${this.token}`,
          "user-agent": this.userAgent,
          // fetch sets a form's own content type.
          ...(body === undefined || body instanceof FormData ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body),
        // A redirect would carry the key somewhere else.
        redirect: "error",
        signal: AbortSignal.any([AbortSignal.timeout(TIMEOUT), this.late]),
      });
      status = res.status;
      text = await res.text();
    } catch {
      throw new Error(reads ? "Reedapt can't be reached right now. Try again in a minute." : `Reedapt didn't answer. ${UNSURE}`);
    }
    let answer: any;
    try {
      answer = text ? JSON.parse(text) : null;
    } catch {
      answer = undefined;
    }
    if (status >= 200 && status < 300 && answer !== undefined) return answer;
    const code = [answer?.error, answer?.code].find((c) => typeof c === "string") as string | undefined;
    if (code && Object.hasOwn(REFUSALS, code)) throw new Error(REFUSALS[code]);
    if (status >= 400 && status < 500) {
      const errors = Array.isArray(answer?.errors) ? answer.errors.map((e: any) => (typeof e === "string" ? e : (e?.message ?? JSON.stringify(e)))) : [];
      if (typeof answer?.detail === "string") throw new Error(answer.detail);
      if (errors.length) throw new Error(errors.join(" "));
      if (status === 404) throw new Error("That wasn't found on your account.");
      throw new Error(`Reedapt refused that${code ? ` (${code})` : ""}.`);
    }
    throw new Error(`Something went wrong at Reedapt. ${reads ? "Try again in a minute." : UNSURE}`);
  }
}

export function pick(from: any, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(keys.filter((key) => from?.[key] !== undefined).map((key) => [key, from[key]]));
}

export function page<T>(all: T[], offset: number, limit: number) {
  const items = all.slice(offset, offset + limit);
  return { items, total: all.length, next_offset: offset + items.length < all.length ? offset + items.length : null };
}

export const id = (what: string) =>
  z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/, "Not an id.")
    .describe(what);

export const when = z.iso
  .datetime({ offset: true })
  .describe("A date and time with its time zone, such as 2027-01-10T18:00:00+01:00. Ask the person their time zone if you don't know it.");

const DAY = new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

/** That time as a person would say it, with its weekday and zone, so that a wrong day or hour is noticed. */
export function spelled(time: string): string {
  const zone = time.slice(16).replace(/^[\d:.]*/, "");
  return `${DAY.format(new Date(`${time.slice(0, 10)}T00:00:00Z`))} at ${time.slice(11, 16)} (${zone === "Z" ? "UTC" : `UTC${zone}`})`;
}
