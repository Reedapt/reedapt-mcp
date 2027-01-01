import { cardPage } from "./progress-card.js";

export const style = `[hidden] { display: none !important; }
#drop { display: block; position: relative; margin-top: 12px; padding: 28px 16px; border: 1px dashed var(--soft); border-radius: 12px; text-align: center; cursor: pointer; }
#drop:hover, #drop.over { border-color: var(--blue); }
#drop:focus-within { outline: 2px solid var(--blue); outline-offset: 2px; }
#file { position: absolute; width: 1px; height: 1px; opacity: 0; pointer-events: none; }
#drop strong { display: block; font-weight: 500; }
#into, #hint { color: var(--soft); font-size: 13px; }
#sending { margin-top: 12px; }
#sent { width: 0; transition: width .2s linear; }
#problem { color: var(--bad); font-size: 13px; padding-top: 12px; }
#problem:empty { display: none; }
#stay { padding-top: 6px; }
#dubs + .error { padding-top: 12px; }
#next { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 12px; }
@media (pointer: coarse) { #hint { display: none; } }
`;

export const body = `<section id="upload" hidden>
<p id="into"></p>
<label id="drop"><input id="file" type="file" accept="video/*,audio/*,.mkv,.m4a,.flac" aria-describedby="hint"><strong>Choose a video or audio file</strong><span id="hint">or drop it here</span></label>
<div id="sending" hidden>
<div class="row"><div id="filename" class="name"></div><div id="amount" class="state"></div></div>
<div class="bar" role="progressbar" aria-label="Upload" aria-valuemin="0" aria-valuemax="100"><div id="sent"></div></div>
<p id="stay" class="file">Keep this chat open until the upload finishes.</p>
</div>
<p id="problem" role="alert"></p>
<div id="next" hidden><button id="again">Try again</button><button id="page" class="quiet" hidden>Upload on Reedapt</button></div>
</section>
`;

export const script = `
  // The upload: the file goes straight from here to storage, in parts.
  const AT_ONCE = 4, TRIES = 5;
  let job = null, box = "", pageUrl = "", file = null, busy = false;
  const wait = (ms) => new Promise((done) => setTimeout(done, ms));
  const ask = async (name, args) => {
    const result = await request("tools/call", { name, arguments: args });
    if (!result.isError) return result.structuredContent;
    const text = result.content && result.content[0] && result.content[0].text || "";
    let known = { message: text.replace(/^Error: /, "") };
    try { known = JSON.parse(text); } catch {}
    throw Object.assign(new Error(known.message), { code: known.error, refused: !known.try_again, answered: true });
  };
  const steady = async (work) => {
    for (let n = 1; ; n++) {
      try { return await work(); } catch (e) {
        // A tool call that got no answer has already waited 40 seconds.
        if (e.refused || n === (e.lost || e.answered ? TRIES : 2)) throw e;
        await wait(1000 * 2 ** (n - 1));
      }
    }
  };
  const put = (url, part, moved) => new Promise((ok, fail) => {
    const x = new XMLHttpRequest();
    let quiet;
    const alive = () => { clearTimeout(quiet); quiet = setTimeout(() => x.abort(), 60000); };
    x.open("PUT", url);
    x.upload.onprogress = (e) => { alive(); moved(e.loaded); };
    x.onload = () => {
      const etag = x.getResponseHeader("ETag");
      x.status === 200 && etag ? ok(etag) : fail(Object.assign(new Error("part"), { lost: true }));
    };
    x.onerror = x.onabort = () => fail(Object.assign(new Error("part"), { lost: true }));
    x.onloadend = () => clearTimeout(quiet);
    alive();
    x.send(part);
  });
  const amount = (bytes) => bytes < 1e9 ? Math.max(1, Math.round(bytes / 1e6)) + " MB" : (bytes / 1e9).toFixed(1) + " GB";
  const progress = (bytes) => {
    const percent = Math.min(100, Math.floor(bytes / file.size * 100));
    el("sent").style.width = percent + "%";
    el("sent").parentNode.setAttribute("aria-valuenow", percent);
    el("amount").textContent = percent === 100 ? "Starting your dub" : percent + "% of " + amount(file.size);
  };

  async function send() {
    if (busy) return;
    busy = true;
    el("problem").textContent = "";
    el("next").hidden = true;
    el("drop").hidden = true;
    el("sending").hidden = el("stay").hidden = false;
    el("filename").textContent = file.name;
    try {
      // Kept between tries, so trying again sends only what is missing.
      if (!job) {
        job = { ...await steady(() => ask("start_card_upload", { filename: file.name, size: file.size })), etags: {}, links: {}, moving: {} };
      }
      const { upload_id, part_size, part_count } = job;
      const sizeOf = (n) => Math.min(part_size, file.size - (n - 1) * part_size);
      const count = () => progress(Object.keys(job.etags).reduce((sum, n) => sum + sizeOf(+n), 0) + Object.values(job.moving).reduce((a, b) => a + b, 0));
      const left = [];
      for (let n = 1; n <= part_count; n++) if (!job.etags[n]) left.push(n);
      count();
      let signing = Promise.resolve(), stopped = false;
      // Asked for one batch at a time; a link is dropped once used, so a retry gets a fresh one.
      const linkFor = (n) => (signing = signing.catch(() => {}).then(async () => {
        if (!job.links[n] || job.links[n].until < Date.now()) {
          const numbers = [n, ...left.filter((m) => m > n && !job.links[m]).slice(0, AT_ONCE - 1)];
          const { parts } = await ask("sign_card_upload", { upload_id, part_numbers: numbers });
          parts.forEach((p) => { job.links[p.part_number] = { url: p.url, until: Date.now() + 600000 }; });
        }
        const { url } = job.links[n];
        delete job.links[n];
        return url;
      }));
      const worker = async () => {
        while (left.length && !stopped) {
          const n = left.shift();
          const from = (n - 1) * part_size;
          try {
            job.etags[n] = await steady(async () => {
              if (stopped) throw Object.assign(new Error("stopped"), { refused: true });
              try {
                return await put(await linkFor(n), file.slice(from, from + part_size), (b) => { job.moving[n] = b; job.sent = job.sent || b > 0; count(); });
              } finally { delete job.moving[n]; }
            });
          } catch (e) { stopped = true; throw e; }
          count();
        }
      };
      const ended = await Promise.allSettled(Array.from({ length: AT_ONCE }, worker));
      const broke = ended.find((r) => r.status === "rejected" && r.reason.message !== "stopped") || ended.find((r) => r.status === "rejected");
      if (broke) throw broke.reason;
      job.stored = true;
      progress(file.size);
      const parts = Object.keys(job.etags).map((n) => ({ part_number: +n, etag: job.etags[n] }));
      began(await steady(() => ask("finish_card_upload", { upload_id, parts, box, options })));
    } catch (e) {
      // Once every part is stored the file is kept: only the dub is left to start.
      const kept = job && job.stored && !/UPLOAD_GONE|FILE_TOO_LARGE|UNSUPPORTED_FILE_TYPE/.test(e.code);
      // A file that was moved or renamed after it was chosen can't be read.
      const readable = await file.slice(0, 1).arrayBuffer().then(() => true, () => false);
      const reached = job && (Object.keys(job.etags).length || job.sent);
      const reason = !readable && !kept ? "This file can't be read any more. It may have been moved or renamed. Choose it again."
        : e.refused ? e.message
        : e.lost && !reached && navigator.onLine ? "This app didn't let the file through. Try again, or upload it on Reedapt."
        : e.lost ? "The upload stopped. Check your connection and try again."
        : e.answered ? /try again/i.test(e.message) ? e.message : e.message + " Try again in a minute."
        : "Reedapt didn't answer. Try again in a minute.";
      el("problem").textContent = reason;
      el("stay").hidden = true;
      const another = !kept && (e.refused || !readable);
      el("again").textContent = another ? "Choose another file" : "Try again";
      el("again").dataset.fresh = another ? "yes" : "";
      if (another) el("sending").hidden = true;
      if (kept) el("amount").textContent = "Uploaded";
      el("page").hidden = kept || !pageUrl;
      el("next").hidden = false;
      request("ui/update-model-context", { content: [{ type: "text", text: "The upload box answered: " + reason + (kept ? " The file is uploaded. Once this is sorted out, the person can press Try again in the box, or call dub_media with upload_id " + job.upload_id + "." : "") }] }).catch(() => {});
    }
    busy = false;
  }

  let options = null;
  function began(result) {
    if (!result.dubs || !result.dubs.length) {
      const why = (result.refused || []).map((r) => language(r.target_language) + ": " + r.message).join(" ");
      throw Object.assign(new Error(why || "No dub was started."), { refused: true });
    }
    el("upload").hidden = true;
    since = Date.now();
    showDubs({ structuredContent: result });
    if (result.refused && result.refused.length) {
      const refused = document.createElement("p");
      refused.className = "error";
      refused.textContent = result.refused.map((r) => language(r.target_language) + ": " + r.message).join(" ");
      el("dubs").after(refused);
    }
    const started = dubs.map((d) => language(d.target_language) + " (" + d.id + ")").join(", ");
    request("ui/update-model-context", { content: [{ type: "text", text: "The person uploaded " + (dubs[0].name || "their file") + " in the upload box and these dubs started: " + started + ". The box shows their progress, so don't start them again." }] }).catch(() => {});
    plan();
  }

  function choose(picked) {
    if (!picked || busy) return;
    if (!picked.size) { el("problem").textContent = "This file is empty. Choose another one."; return; }
    file = picked;
    job = null;
    send();
  }
  const fresh = () => {
    job = null;
    el("file").value = "";
    el("sending").hidden = el("next").hidden = true;
    el("problem").textContent = "";
    el("drop").hidden = false;
  };
  el("file").onchange = () => choose(el("file").files[0]);
  el("again").onclick = () => { if (el("again").dataset.fresh) fresh(); else send(); };
  el("page").onclick = () => Promise.resolve(open(pageUrl)).catch(() => { el("problem").textContent = "Open " + pageUrl.replace("https:" + "//", "") + " in your browser."; });
  for (const type of ["dragenter", "dragover", "dragleave", "drop"]) {
    addEventListener(type, (e) => {
      e.preventDefault();
      el("drop").classList.toggle("over", type === "dragenter" || type === "dragover");
      if (type === "drop" && !el("upload").hidden && !el("drop").hidden) choose(e.dataTransfer.files[0]);
    });
  }

  const showDubs = show;
  show = (result) => {
    const given = result && result.structuredContent && result.structuredContent.upload;
    if (!given) {
      const shown = showDubs(result);
      // The page's own words for this are about dubs; the answer says what is missing.
      if (!shown && result && result.isError) queueMicrotask(() => {
        el("title").textContent = "Upload a file to dub";
        el("note").textContent = "The upload box isn't ready yet. See the reply in the chat.";
      });
      return shown;
    }
    box = given.box;
    pageUrl = given.page || "";
    options = given.options;
    el("title").textContent = "Upload a file to dub";
    el("into").textContent = "Into " + options.target_languages.map(language).join(", ");
    // An old chat shows its first answer again: if this box was used, its dubs belong here instead.
    ask("find_card_dubs", { box }).then((found) => {
      if (busy || job) return;
      if (found.dubs.length) { showDubs({ structuredContent: found }); plan(); } else el("upload").hidden = false;
    }, () => { el("upload").hidden = false; });
    return false;
  };
`;

/** The upload box: takes a file from the person's device, then follows its dubs like the progress card. */
export const UPLOAD_CARD = cardPage({ style, body, script: script.slice(1) });
