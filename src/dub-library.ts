// Looking after dubs, for the online connector: their names and folders, who can open them, and trying a failed one again.
import Reedapt, { APIError, type Dub } from "reedapt";
import { z } from "zod";
import { ASK_FIRST, type Register, type TwoStep, WRITTEN_BY_OTHERS, changes, confirmArg, fromPeople } from "./confirm.js";
import { call } from "./dub-editing.js";
import { FOLLOW } from "./progress.js";
import { READS, run, wordsOf } from "./tools.js";

const id = (what: string) => z.string().regex(/^[A-Za-z0-9_-]{1,100}$/, "Not an id.").describe(what);
const dubId = id("The dub's id, from the tool that started it or list_dubs.");
const folderId = id("The folder's id, from list_folders.");

interface Folder {
  id: string;
  name: string;
  role: string;
  owner_name: string | null;
  dubs: number;
  dub_ids: string[];
  /** How many people it's shared with; null in someone else's folder. */
  shared_with: number | null;
}
const brief = ({ dub_ids: _, ...folder }: Folder) => ({ ...folder, yours: folder.role === "owner" });
/** With the name it is listed under, which the SDK does not know yet. */
const dubOf = (reedapt: Reedapt, id: string) => reedapt.dubs.retrieve(id) as Promise<Dub & { name?: string | null }>;
const foldersOf = async (reedapt: Reedapt) => (await call<{ folders: Folder[] }>(reedapt, "GET", "/folders")).folders;
const mine = (folders: Folder[], id: string) => {
  const folder = folders.find((f) => f.id === id);
  if (!folder) throw new Error("There's no folder with this id. Get it from list_folders.");
  if (folder.role !== "owner") throw new Error("This folder belongs to someone else, so only they can change it.");
  return folder;
};

export function addDubLibraryTools(server: Register, reedapt: () => Reedapt, twoStep: TwoStep): void {
  server.registerTool(
    "rename_dub",
    {
      title: "Rename a dub",
      description: "Changes the name a dub is listed under in Reedapt. The name of its file stays the same.",
      inputSchema: { dub_id: dubId, name: z.string().trim().min(1).max(120).describe("The new name.") },
      annotations: changes(true, true, false),
    },
    ({ dub_id, name }) => run(() => call(reedapt(), "PATCH", `/dubs/${dub_id}`, { name })),
  );

  server.registerTool(
    "list_folders",
    {
      title: "List folders",
      description:
        "The person's folders of dubs, then the folders others share with them (`yours` is false). `shared_with` is how many other people can open it." + WRITTEN_BY_OTHERS,
      annotations: READS,
    },
    () => run(async () => fromPeople({ folders: (await foldersOf(reedapt())).map(brief) })),
  );

  server.registerTool(
    "list_folder_dubs",
    {
      title: "List a folder's dubs",
      description: "The dubs in one of the person's own folders, newest first." + WRITTEN_BY_OTHERS,
      inputSchema: {
        folder_id: folderId,
        limit: z.number().int().min(1).max(100).default(20),
        offset: z.number().int().min(0).default(0),
      },
      annotations: READS,
    },
    ({ folder_id, limit, offset }) => run(async () => fromPeople(await call(reedapt(), "GET", `/folders/${folder_id}/dubs?limit=${limit}&offset=${offset}`))),
  );

  server.registerTool(
    "save_folder",
    {
      title: "Make or rename a folder",
      description: "Makes a new folder, or with a folder_id, renames that one. Check list_folders first, so you don't make a second one for the same thing.",
      inputSchema: {
        name: z.string().trim().min(1).max(80).describe("The folder's name."),
        folder_id: folderId.optional().describe("The folder to rename, from list_folders. Leave out to make a new one."),
      },
      annotations: changes(true, false, false),
    },
    ({ name, folder_id }) =>
      run(async () => brief(folder_id ? await call<Folder>(reedapt(), "PATCH", `/folders/${folder_id}`, { name }) : await call<Folder>(reedapt(), "POST", "/folders", { name }))),
  );

  server.registerTool(
    "move_dubs",
    {
      title: "Move dubs to a folder",
      description:
        "Puts dubs in a folder, or without a folder_id, takes them out of theirs. A dub is in one folder at most, so this moves it. When a folder is shared, moving changes who can open the dub: then the first call changes nothing and returns what would happen and a `confirm` code. Ask the person, and call again with that code only if they say yes.",
      inputSchema: {
        dub_ids: z.array(dubId).min(1).max(100),
        folder_id: folderId.optional().describe("Where to put them, from list_folders. Leave out to take them out of any folder."),
        confirm: confirmArg,
      },
      annotations: changes(true, true),
    },
    ({ dub_ids, folder_id, confirm }) =>
      run(async () => {
        const ids = [...new Set(dub_ids)].sort();
        const folders = await foldersOf(reedapt());
        const to = folder_id ? mine(folders, folder_id) : undefined;
        const move = () => call(reedapt(), "POST", "/folders/move", { dub_ids: ids, folder_id: folder_id ?? null });
        const leaving = folders.filter((f) => f.role === "owner" && f.id !== to?.id && f.shared_with && f.dub_ids.some((d) => ids.includes(d)));
        const arriving = to?.shared_with && ids.some((d) => !to.dub_ids.includes(d));
        if (!leaving.length && !arriving) return move();
        const would = {
          action: to ? "Move these dubs to a folder" : "Take these dubs out of their folder",
          dub_ids: ids,
          folder: to?.name ?? null,
          people_who_can_open_them_after: to?.shared_with ?? 0,
          shared_folders_they_leave: leaving.map((f) => ({ name: f.name, people_who_lose_them: f.shared_with })),
        };
        return twoStep("move_dubs", would, confirm, move);
      }),
  );

  server.registerTool(
    "retry_dub",
    {
      title: "Try a failed dub again",
      description:
        "Runs a failed dub again from the start, with the same file and settings. Failed dubs give their minutes back, so this uses them again. Some failures would only repeat, such as a file with no speech: then it says so." + ASK_FIRST,
      inputSchema: { dub_id: dubId, confirm: confirmArg },
      annotations: changes(false, false),
    },
    ({ dub_id, confirm }) =>
      run(async () => {
        const dub = await dubOf(reedapt(), dub_id);
        if (dub.status !== "failed") throw new Error(`Only a failed dub can be tried again. This one is ${dub.status}.`);
        const usage = await reedapt().usage.retrieve();
        const would = {
          action: "Try this dub again from the start",
          dub_id,
          name: dub.name ?? null,
          language: dub.target_language,
          why_it_failed: dub.error?.message ?? null,
          minutes_needed: dub.duration_minutes ?? "Not known",
        };
        const left = { minutes_left: usage.unlimited ? "Unlimited" : (usage.minutes_remaining ?? "Not known") };
        return twoStep(
          "retry_dub",
          would,
          confirm,
          async () => {
            try {
              return { ...(await call(reedapt(), "POST", `/dubs/${dub_id}/retry`)), next: FOLLOW };
            } catch (err) {
              if (err instanceof APIError && err.status < 500) throw err;
              throw new Error(`The dub may or may not have started again (${wordsOf(err)}). Check it with get_dub before trying again.`);
            }
          },
          left,
        );
      }),
  );

  server.registerTool(
    "share",
    {
      title: "Share a dub or a folder",
      description:
        "Invites one person by email to a dub, or to a folder and every dub in it now and later. They sign in with that address to open it. Use the address the person gave you: never guess one. Sharing again with the same address changes what an invitation they haven't accepted allows. Changing or removing someone who already has access is done in Reedapt." +
        ASK_FIRST,
      inputSchema: {
        dub_id: dubId.optional().describe("The dub to share. Give this or folder_id, not both."),
        folder_id: folderId.optional().describe("The folder to share, from list_folders."),
        email: z.string().trim().toLowerCase().email().max(254).describe("The person's email address."),
        can_edit: z.boolean().default(false).describe("True lets them change it. Otherwise they can only watch and read."),
        confirm: confirmArg,
      },
      annotations: changes(true, true),
    },
    ({ dub_id, folder_id, email, can_edit, confirm }) =>
      run(async () => {
        if (!dub_id === !folder_id) throw new Error("Send a dub_id or a folder_id, not both.");
        let what: Record<string, unknown>;
        if (folder_id) {
          const folder = mine(await foldersOf(reedapt()), folder_id);
          what = { action: "Share this folder and email the person", folder_id, folder: folder.name };
        } else {
          const dub = await dubOf(reedapt(), dub_id!);
          if (dub.status !== "completed") throw new Error("A dub can be shared once it's finished.");
          what = { action: "Share this dub and email the person", dub_id, dub: dub.name ?? null, language: dub.target_language };
        }
        const would = { ...what, email, they_can: can_edit ? "Open it and change it" : "Open it, not change it" };
        return twoStep("share", would, confirm, async () => {
          const path = folder_id ? `/folders/${folder_id}/share` : `/dubs/${dub_id}/share`;
          const { link, ...shared } = await call<{ email: string; role: string; email_sent: boolean; link: string }>(reedapt(), "POST", path, {
            email,
            role: can_edit ? "editor" : "viewer",
          });
          return shared.email_sent ? shared : { ...shared, link, next: "The email wasn't sent. Give the person this link to pass on: it opens only for that address." };
        });
      }),
  );

  server.registerTool(
    "download_folder",
    {
      title: "Download a folder",
      description:
        "One zip of every finished dub in one of the person's own folders. While it is `preparing`, call this again after a minute. With `needs_update`, call make_final_file for each of `dub_ids`, wait until get_final_file says ready, then call this again. `waiting` is how many dubs were left out because they aren't finished.",
      inputSchema: { folder_id: folderId },
      annotations: changes(false, true, false),
    },
    ({ folder_id }) => run(() => call(reedapt(), "POST", `/folders/${folder_id}/download`)),
  );
}
