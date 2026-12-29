/** What another card adds to the page; its script runs inside the page's own, before the app is told it's ready. */
interface Extra {
  style?: string;
  body?: string;
  script?: string;
}

/** The progress card's page. It stands alone: no outside files, and it only talks to the app showing it. */
export const cardPage = ({ style = "", body = "", script = "" }: Extra = {}): string => `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Dub progress</title>
<style>
:root { --bg: #fff; --text: #0a0a0a; --soft: #5f6368; --line: #e6e6e6; --track: #ececec; --blue: #0466c8; --bad: #b3261e; --button: #0a0a0a; --on-button: #fff; color-scheme: light; }
:root[data-theme=dark] { --bg: transparent; --text: #f5f5f5; --soft: #a3a3a3; --line: #2e2e2e; --track: #2e2e2e; --blue: #4a9eee; --bad: #f2867f; --button: #f5f5f5; --on-button: #0a0a0a; color-scheme: dark; }
* { box-sizing: border-box; margin: 0; }
body { background: var(--bg); color: var(--text); font: 14px/20px Geist, ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
/* Not on the body: ChatGPT takes away its top and bottom padding. */
.page { padding: 16px; }
h1 { font-size: 15px; font-weight: 600; overflow-wrap: anywhere; }
li { list-style: none; padding: 12px 0; border-bottom: 1px solid var(--line); }
ul { padding: 0; }
li:last-child { border: 0; padding-bottom: 0; }
.row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px 12px; min-height: 32px; }
.name { min-width: 0; overflow-wrap: anywhere; }
.language { font-weight: 500; }
.file, .state, #note { color: var(--soft); font-size: 13px; }
.state { text-align: end; font-variant-numeric: tabular-nums; }
.bar { height: 4px; border-radius: 2px; background: var(--track); overflow: hidden; margin-top: 6px; }
.bar div { height: 100%; background: var(--blue); border-radius: 2px; transition: width .4s ease-out; }
.error { color: var(--bad); font-size: 13px; }
.actions { display: flex; gap: 4px; flex: none; margin-inline-start: auto; }
button { font: inherit; font-size: 13px; font-weight: 500; min-height: 32px; border: 0; border-radius: 999px; padding: 0 14px; cursor: pointer; background: var(--button); color: var(--on-button); }
button.quiet { background: none; color: var(--text); padding: 0 10px; }
button.quiet:hover { text-decoration: underline; }
button:disabled { opacity: .6; cursor: default; }
video, audio { display: block; width: 100%; margin-top: 10px; }
video { max-height: 400px; border-radius: 8px; background: #000; }
button:focus-visible { outline: 2px solid var(--blue); outline-offset: 2px; }
#note:empty { display: none; }
#note { padding-top: 12px; }
@media (prefers-reduced-motion: reduce) { .bar div { transition: none; } }
${style}</style>
<div class="page">
<h1 id="title">Your dubs</h1>
${body}<ul id="dubs"></ul>
<p id="note" role="status"></p>
</div>
<script>
(() => {
  const el = (id) => document.getElementById(id);
  const waiting = new Map();
  const EVERY = 15000, SLOWER = 30000, LATER = 600000, GIVE_UP = 14400000;
  let next = 0, ids = [], timer, asking = false, told = false, failed = 0, since = Date.now(), dubs = [];

  const post = (m) => parent.postMessage({ jsonrpc: "2.0", ...m }, "*");
  const request = (method, params) => new Promise((ok, fail) => {
    const id = ++next;
    waiting.set(id, { ok, fail });
    post({ id, method, params });
    setTimeout(() => { if (waiting.delete(id)) fail(new Error("no answer")); }, 40000);
  });
  const tool = async (name, args) => {
    const result = await request("tools/call", { name, arguments: args });
    if (result.isError) throw new Error("refused");
    return result;
  };
  const over = (d) => d.status === "completed" || d.status === "failed";

  const language = (code) => {
    try { return new Intl.DisplayNames(["en"], { type: "language" }).of(code); } catch { return code || "Dub"; }
  };
  const STAGES = [[/extract|analy/, "Listening"], [/transcri/, "Transcribing"], [/translat/, "Translating"], [/tts|voice/, "Voicing"], [/final|adjust|timing/, "Finishing"]];
  const state = (d) => {
    if (d.status === "queued") return "Waiting to start";
    if (d.status === "completed") return "Ready";
    if (d.status === "failed") return "Didn't finish";
    const found = STAGES.find(([match]) => match.test(d.stage || ""));
    return (found ? found[1] : "Working") + " · " + d.progress + "%";
  };
  const make = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  };
  const open = (url) => window.openai && window.openai.openExternal ? window.openai.openExternal({ href: url }) : request("ui/open-link", { url });

  // Links last an hour, so each press asks for a new one.
  const finished = async (d) => {
    const files = JSON.parse((await tool("get_dub_files", { dub_id: d.id })).content[0].text).files;
    return files.find((f) => f.kind === "dub") || files[0];
  };
  const link = async (d) => (await finished(d)).url;
  async function press(button, sorry, work) {
    button.disabled = true;
    el("note").textContent = "";
    try { await work(); } catch { el("note").textContent = sorry; }
    button.disabled = false;
  }
  const download = (d, button) => press(button, "The download didn't open. Try again, or open the dub in Reedapt.", async () => {
    const f = await finished(d);
    // The app shows the person this address first.
    return open(f.open_url || f.url);
  });

  const canPlay = document.documentElement.hasAttribute("data-plays");
  const isSound = (d) => /\\.(mp3|wav|m4a|aac|flac|ogg|opus)$/i.test(d.name || "");
  const watch = (d, button) => press(button, "It can't play here right now. Try again, or open the dub in Reedapt.", async () => {
    const url = await link(d), player = make(isSound(d) ? "audio" : "video");
    player.controls = true;
    player.playsInline = true;
    player.setAttribute("aria-label", language(d.target_language) + " dub");
    player.onplay = () => document.querySelectorAll("video, audio").forEach((p) => p !== player && p.pause());
    await new Promise((ok, fail) => {
      player.onloadedmetadata = ok;
      player.onerror = fail;
      player.src = url;
      el("d-" + d.id).append(player);
    }).catch((e) => { player.remove(); throw e; });
    button.hidden = true;
    // The link can run out while the person watches.
    player.onerror = async () => {
      const at = player.currentTime;
      player.onerror = () => { player.remove(); button.hidden = false; };
      try { player.src = await link(d); player.currentTime = at; await player.play(); } catch { player.onerror(); }
    };
    player.play().catch(() => {});
  });

  function draw() {
    const names = [...new Set(dubs.map((d) => d.name).filter(Boolean))];
    el("title").textContent = names.length === 1 ? names[0] : "Your dubs";
    // Rebuilding would drop the focus and the bar's movement, so rows are kept.
    dubs.forEach((d) => {
      let row = el("d-" + d.id);
      if (!row) {
        row = make("li");
        row.id = "d-" + d.id;
        el("dubs").append(row);
      }
      const shown = d.status + (names.length > 1);
      if (row.dataset.shown !== shown) {
        row.dataset.shown = shown;
        const line = make("div", "row"), name = make("div", "name");
        name.append(make("div", "language", language(d.target_language)));
        if (names.length > 1 && d.name) name.append(make("div", "file", d.name));
        line.append(name);
        row.replaceChildren(line);
        if (d.status === "completed") {
          const actions = make("div", "actions");
          if (d.url) {
            const see = make("button", "quiet", "Open");
            see.setAttribute("aria-label", "Open the " + language(d.target_language) + " dub in Reedapt");
            see.onclick = () => Promise.resolve(open(d.url)).catch(() => {});
            actions.append(see);
          }
          const get = make("button", canPlay ? "quiet" : "", "Download");
          get.setAttribute("aria-label", "Download the " + language(d.target_language) + " dub");
          get.onclick = () => download(d, get);
          actions.append(get);
          if (canPlay) {
            const verb = isSound(d) ? "Listen" : "Watch", play = make("button", "", verb);
            play.setAttribute("aria-label", verb + (isSound(d) ? " to the " : " the ") + language(d.target_language) + " dub");
            play.onclick = () => watch(d, play);
            actions.append(play);
          }
          line.append(actions);
        } else {
          line.append(make("div", "state"));
          if (d.status === "failed") {
            row.append(make("p", "error", d.error && d.error.message || "This dub didn't finish."));
          } else {
            const bar = make("div", "bar");
            bar.setAttribute("role", "progressbar");
            bar.setAttribute("aria-label", language(d.target_language));
            bar.setAttribute("aria-valuemin", 0);
            bar.setAttribute("aria-valuemax", 100);
            bar.append(make("div"));
            row.append(bar);
          }
        }
      }
      const label = row.querySelector(".state"), bar = row.querySelector(".bar");
      if (label) label.textContent = state(d);
      if (bar) {
        bar.setAttribute("aria-valuenow", d.progress);
        bar.firstChild.style.width = Math.max(d.progress, d.status === "queued" ? 0 : 3) + "%";
      }
    });
  }

  function show(result) {
    const found = result && result.structuredContent && result.structuredContent.dubs;
    if (!found) return false;
    dubs = found;
    ids = dubs.map((d) => d.id);
    draw();
    if (dubs.every(over)) {
      if (!told) {
        told = true;
        const lines = dubs.map((d) => language(d.target_language) + " (" + d.id + "): " + d.status);
        request("ui/update-model-context", { content: [{ type: "text", text: "These dubs have now ended. " + lines.join("; ") }] }).catch(() => {});
      }
    }
    return true;
  }

  function plan() {
    clearTimeout(timer);
    const spent = Date.now() - since;
    if (!ids.length || dubs.every(over) || document.hidden) return;
    if (spent > GIVE_UP) { el("note").textContent = "Ask for an update to keep following these dubs."; return; }
    timer = setTimeout(check, failed || spent > LATER ? SLOWER : EVERY);
  }

  async function check() {
    if (asking) return;
    asking = true;
    clearTimeout(timer);
    try {
      show(await tool("show_dub_progress", { dub_ids: ids }));
      failed = 0;
      el("note").textContent = "";
    } catch {
      if (++failed > 2) el("note").textContent = "Can't update right now. Trying again.";
    }
    asking = false;
    plan();
  }

  const theme = (name) => { if (name) document.documentElement.dataset.theme = name; };
  theme(matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
  document.addEventListener("visibilitychange", () => { if (!document.hidden && ids.length && !dubs.every(over)) check(); else plan(); });

  addEventListener("message", (e) => {
    if (e.source !== parent || !e.data || e.data.jsonrpc !== "2.0") return;
    const m = e.data;
    if (!m.method) {
      const w = waiting.get(m.id);
      waiting.delete(m.id);
      if (w) m.error ? w.fail(new Error(m.error.message)) : w.ok(m.result);
    } else if (m.method === "ui/notifications/tool-result") {
      // An old chat replays its first answer, so one still running is checked at once.
      if (show(m.params) && !dubs.every(over)) check();
      else if (m.params && m.params.isError) el("note").textContent = "Reedapt couldn't show these dubs.";
    } else if (m.method === "ui/notifications/host-context-changed") {
      theme(m.params && m.params.theme);
    } else if (m.method === "ui/resource-teardown" || m.method === "ping") {
      if (m.method !== "ping") clearTimeout(timer);
      post({ id: m.id, result: {} });
    }
  });

${script}  // The app keeps the card hidden until this is answered, and may not be listening yet when the page loads.
  let met = false;
  const hello = (left) => {
    if (met || !left) return;
    request("ui/initialize", { protocolVersion: "2026-01-26", appInfo: { name: "reedapt-dub-progress", version: "1.1.0" }, appCapabilities: {} })
      .then((host) => {
        if (met) return;
        met = true;
        theme(host && host.hostContext && host.hostContext.theme);
        post({ method: "ui/notifications/initialized" });
        const size = () => {
          const height = Math.ceil(document.documentElement.getBoundingClientRect().height);
          if (height) post({ method: "ui/notifications/size-changed", params: { height } });
        };
        new ResizeObserver(size).observe(document.body);
      })
      .catch(() => {});
    setTimeout(hello, 1000, left - 1);
  };
  hello(30);
})();
</script>
</html>`;

export const CARD = cardPage();
