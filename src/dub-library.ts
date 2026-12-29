// Keeping dubs in order, for the online connector: their names and their folders.
import Reedapt from "reedapt";
import { z } from "zod";
import { type Register, type TwoStep, WRITTEN_BY_OTHERS, changes, confirmArg, fromPeople } from "./confirm.js";
import { call } from "./dub-editing.js";
import { READS, run } from "./tools.js";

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
      description: "The dubs in one of the person's own folders, newest first.",
      inputSchema: {
        folder_id: folderId,
        limit: z.number().int().min(1).max(100).default(20),
        offset: z.number().int().min(0).default(0),
      },
      annotations: READS,
    },
    ({ folder_id, limit, offset }) => run(() => call(reedapt(), "GET", `/folders/${folder_id}/dubs?limit=${limit}&offset=${offset}`)),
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
}
