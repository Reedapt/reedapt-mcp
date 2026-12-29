# Reedapt MCP server

Dub video and audio, and run your live broadcasts, from any AI tool that speaks the [Model Context Protocol](https://modelcontextprotocol.io). Each speaker keeps their own voice, and the background sound is kept.

There are two ways to use it:

| | Online connector | This package |
|---|---|---|
| For | Chat apps that take a connector address | Developer tools that run a local server, such as Claude Code and Grok Build (formerly Cursor) |
| Sign in with | Your Reedapt account | An API key |
| Can do | Dubbing, folders and sharing, and Reedapt Live | Dubbing, including files on your computer |

## Online connector

Add this address as a custom connector in your AI app, then sign in to Reedapt and choose what it may use: Dubbing, Live or both.

```
https://mcp.reedapt.com/mcp
```

Dubbing needs a paid plan. Live doesn't. Use only this address: it is the only online connector Reedapt runs. Before it makes something public, shares a dub, starts many dubs, or cancels a dub or a broadcast, Reedapt tells the app what would happen and has it ask you first. Your AI app passes on your answer, so keep its own approval prompts on. Only you can turn on your camera and press Go live.

What the app reads from Reedapt, such as a transcript or a title, goes to the company that makes the app. To stop an app, disconnect it in Reedapt under Settings, Connected apps. The connector can't delete your work, buy anything, or see your password.

### Dubbing

| Tool | What it does |
|---|---|
| `list_languages` | The languages your plan can dub into |
| `get_usage` | Your plan, minutes left, or a month's usage |
| `dub_media` | Dub a public link or a file attached in the chat, one dub per language |
| `upload_from_device` | Show a box in the chat, or give a link, for uploading a file from your device |
| `get_dub`, `wait_for_dub`, `show_dub_progress` | How a dub is going, checked once, waited for, or shown as a card |
| `list_dubs` | Your dubs, newest first, including those made on the website |
| `get_dub_files` | Download links for a finished dub |
| `get_transcript`, `get_subtitles` | The words, original and dubbed, or an SRT or WebVTT file |
| `get_quality` | Reedapt's check of a finished dub: lines fixed and lines left to review |
| `dub_more_languages` | Dub the same original into more languages, with no second upload |
| `retry_dub`, `cancel_dub` | Run a failed dub again, or stop one that hasn't finished |

### Changing and organising dubs

| Tool | What it does |
|---|---|
| `get_speakers`, `list_voices`, `change_speaker` | See who speaks, and change a speaker's name, gender or voice |
| `list_lines`, `edit_lines` | See the lines by number, and change their words or delivery. They are voiced again |
| `revoice_line` | Record one line again as it is |
| `make_final_file`, `get_final_file` | Build the file again with every change, and check when it is ready |
| `rename_dub` | Change the name a dub is listed under |
| `list_folders`, `list_folder_dubs`, `save_folder`, `move_dubs` | Find, make and rename folders, and move dubs between them |
| `share` | Invite someone by email to a dub or a folder |
| `download_folder` | One zip of a folder's finished dubs |

### Going live

| Tool | What it does |
|---|---|
| `get_live_plan` | Your Live plan, time left and how many languages it interprets into |
| `go_live` | Get a broadcast ready to start now, with its title and languages |
| `open_camera` | Show your camera in the chat, with a **Go live** button, in apps that allow it. Others get a link |
| `end_broadcast` | End the broadcast on air |
| `schedule_broadcast`, `change_scheduled_broadcast`, `cancel_scheduled_broadcast` | Announce a broadcast with its languages, move it, or call it off |
| `list_scheduled_broadcasts`, `get_scheduled_broadcast` | What is coming up |

### After a broadcast

| Tool | What it does |
|---|---|
| `list_broadcasts`, `edit_broadcast` | Find past broadcasts and change their details |
| `get_broadcast_transcript` | Read what was said |
| `make_clip`, `list_clips` | Cut a clip, and find the ones you have |
| `get_chapters`, `set_chapters` | Read or set chapters |
| `list_playlists`, `save_playlist` | See and arrange playlists |
| `get_analytics` | How broadcasts did |
| `get_chat_review` | Chat messages held for you to look at |

### Your Live page

| Tool | What it does |
|---|---|
| `get_profile`, `edit_profile` | Read or change your name, description and links |

## This package

Make an API key under **Developers** in [Reedapt](https://dub.reedapt.com/developers). Test keys are free and dub the first 60 seconds of a video with a watermark; live keys come with paid plans and use plan minutes.

**Claude Code**

```bash
claude mcp add reedapt --env REEDAPT_API_KEY=rk_test_... -- npx -y reedapt-mcp
```

**Claude Desktop, Grok Build and other clients** (the `mcpServers` section of the client's config file):

```json
{
  "mcpServers": {
    "reedapt": {
      "command": "npx",
      "args": ["-y", "reedapt-mcp"],
      "env": { "REEDAPT_API_KEY": "rk_test_..." }
    }
  }
}
```

Node.js 18 or later.

### Tools

| Tool | What it does |
|---|---|
| `list_languages` | The languages this key's plan can dub into |
| `get_usage` | The plan, minutes left, or a month's usage report |
| `dub_media` | Upload a local file or a public link and start one dub per language, with optional `instructions` (names to keep, tone) |
| `get_dub` | A dub's status, stage and progress |
| `wait_for_dub` | Wait up to 4 minutes for a dub to finish; call again to keep waiting |
| `list_dubs` | The account's dubs, newest first, including those made on the website |
| `get_dub_files` | Download links for a finished dub |
| `get_transcript` | The dub's lines, original and dubbed, 200 at a time |
| `get_subtitles` | SRT or WebVTT, in the dub's language or the original's |
| `get_quality` | Reedapt's check of a finished dub: lines fixed and lines left to review |
| `ask_reedapt` | Ask for a change in plain words; returns the run, which may wait for your answer (early access) |
| `answer_run` | Apply or decline the change a run proposed (early access) |
| `list_lines` | A dub's lines by number, 100 at a time (early access) |
| `edit_lines` | Change the words or delivery of up to 100 lines; they are voiced again (early access) |
| `cancel_dub` | Stop a dub that hasn't finished; its minutes are returned |

`ask_reedapt`, `answer_run`, `list_lines` and `edit_lines` are early access: they work on the accounts Reedapt has released them to and return `NOT_AVAILABLE` on the others. `ask_reedapt` asks before it changes anything unless you say otherwise.

## The Reedapt Skill

`skill/reedapt/SKILL.md` teaches an AI tool how to dub well with Reedapt: checking languages and minutes first, waiting, reading the quality report, asking for changes, handing over the files, and what to say when something fails. To use it in Claude Code, copy the `skill/reedapt` folder into `~/.claude/skills/`.

## Links

- [API reference](https://docs.reedapt.com)
- [Node.js library](https://www.npmjs.com/package/reedapt)
