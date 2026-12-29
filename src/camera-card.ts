/** The Go live box's page. It stands alone: no outside files, and it only talks to the app showing it. */
export const CAMERA_CARD = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Go live</title>
<style>
:root { --bg: #fff; --text: #0a0a0a; --soft: #5f6368; --track: #ececec; --blue: #0466c8; --bad: #b3261e; --button: #0a0a0a; --on-button: #fff; color-scheme: light; }
:root[data-theme=dark] { --bg: transparent; --text: #f5f5f5; --soft: #a3a3a3; --track: #2e2e2e; --blue: #4a9eee; --bad: #f2867f; --button: #f5f5f5; --on-button: #0a0a0a; color-scheme: dark; }
* { box-sizing: border-box; margin: 0; }
body { background: var(--bg); color: var(--text); font: 14px/20px Geist, ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
/* Not on the body: ChatGPT takes away its top and bottom padding. */
.page { padding: 16px; }
h1 { font-size: 15px; font-weight: 600; overflow-wrap: anywhere; }
.soft { color: var(--soft); font-size: 13px; }
.frame { position: relative; margin-top: 12px; }
video { display: block; width: 100%; max-height: 420px; border-radius: 8px; background: #000; transform: scaleX(-1); }
.live { position: absolute; top: 10px; inset-inline-start: 10px; padding: 2px 8px; border-radius: 4px; background: #c5221f; color: #fff; font-size: 12px; font-weight: 600; font-variant-numeric: tabular-nums; }
.level { height: 4px; margin-top: 8px; border-radius: 2px; background: var(--track); overflow: hidden; }
.level div { height: 100%; width: 100%; background: var(--blue); transform: scaleX(0); transform-origin: left; }
#says { margin-top: 12px; }
#says:empty { display: none; }
#says.bad { color: var(--bad); }
.actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
button { font: inherit; font-size: 13px; font-weight: 500; min-height: 36px; border: 0; border-radius: 999px; padding: 0 16px; cursor: pointer; background: var(--button); color: var(--on-button); }
button.quiet { background: none; color: var(--text); padding: 0 10px; }
button.quiet:hover { text-decoration: underline; }
@media (pointer: coarse) { button { min-height: 44px; } }
button:disabled { opacity: .6; cursor: default; }
button:focus-visible { outline: 2px solid var(--blue); outline-offset: 2px; }
[hidden] { display: none !important; }
</style>
<div class="page">
<h1 id="title">Go live</h1>
<p id="about" class="soft"></p>
<div id="frame" class="frame" hidden>
<video id="picture" autoplay playsinline muted aria-label="Your camera"></video>
<span id="live" class="live" hidden></span>
<div class="level" title="Your microphone"><div id="level"></div></div>
</div>
<p id="says" role="status"></p>
<div id="actions" class="actions"></div>
</div>
<script>
(() => {
  const el = (id) => document.getElementById(id), waiting = new Map(), wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
  const RETRIES = [1000, 2000, 4000, 8000, 15000, 15000, 15000, 15000];
  let next = 0, phase = "loading", stream, sound, meter, pc, link = 0, broadcast = null, since = 0, clock, watcher, awake, setup = null, muted = false;

  const post = (m) => parent.postMessage({ jsonrpc: "2.0", ...m }, "*");
  const request = (method, params) => new Promise((ok, fail) => {
    const id = ++next;
    waiting.set(id, { ok, fail });
    post({ id, method, params });
    setTimeout(() => { if (waiting.delete(id)) fail(new Error("Reedapt didn't answer. Try again.")); }, 30000);
  });
  const tool = async (name, args) => {
    const result = await request("tools/call", { name, arguments: args });
    if (result.isError) {
      const text = result.content && result.content[0] && result.content[0].text || "";
      throw new Error(text.replace(/^Error: /, "") || "Something went wrong. Try again.");
    }
    return result.structuredContent || {};
  };
  const open = (url) => window.openai && window.openai.openExternal ? window.openai.openExternal({ href: url }) : request("ui/open-link", { url }).catch(() => {});
  const inform = (text) => request("ui/update-model-context", { content: [{ type: "text", text }] }).catch(() => {});
  const say = (text, bad) => { el("says").textContent = text || ""; el("says").className = bad ? "bad" : ""; };
  const language = (code) => { try { return new Intl.DisplayNames(["en"], { type: "language" }).of(code); } catch { return code; } };

  function buttons(...list) {
    const had = el("actions").contains(document.activeElement);
    el("actions").replaceChildren(...list.map(([text, act, quiet]) => {
      const b = document.createElement("button");
      b.textContent = text;
      if (quiet) b.className = "quiet";
      if (act) b.onclick = act; else b.disabled = true;
      return b;
    }));
    // The button that was pressed is gone; its place in the page isn't lost.
    if (had) { const first = el("actions").querySelector("button:not(:disabled)"); if (first) first.focus(); }
  }

  function draw(to) {
    phase = to;
    el("frame").hidden = !stream;
    el("live").hidden = to !== "live" && to !== "again";
    const see = broadcast && broadcast.url ? [["Open your broadcast", () => open(broadcast.url), true]] : [];
    const mute = [muted ? "Unmute" : "Mute", () => { muted = !muted; stream.getAudioTracks().forEach((t) => (t.enabled = !muted)); draw(phase); }, true];
    if (to === "off") buttons(["Turn on camera", turnOn]);
    if (to === "asking") buttons(["Turn on camera"]);
    if (to === "ready") buttons(["Go live", goLive], mute, ["Turn off camera", () => { turnOff(); say(""); draw("off"); }, true]);
    if (to === "starting") buttons(["Going live…"]);
    if (to === "live" || to === "again") buttons(["End broadcast", () => draw("sure")], mute, ...see);
    if (to === "sure") { el("live").hidden = false; say("End it for everyone watching? It can't be started again."); buttons(["End it now", end], ["Keep going", keepGoing, true]); }
    if (to === "ending") buttons(["Ending…"]);
    if (to === "ended") buttons(...see);
    if (to === "elsewhere") buttons(["End broadcast", () => draw("sure")], ...see);
  }
  const LIVE = "You're live. Keep this chat open: closing or leaving it stops your picture.";

  // The connection may have dropped while they were being asked, or never have been this box's.
  function keepGoing() {
    if (!stream) { say(ELSEWHERE); draw("elsewhere"); return; }
    say(LIVE);
    draw("live");
    if (!pc || pc.connectionState !== "connected") again();
  }
  const ELSEWHERE = "You're already live, but not from this box.";

  // Camera
  const blocked = () => {
    const policy = document.permissionsPolicy || document.featurePolicy;
    return !navigator.mediaDevices || Boolean(policy && policy.allowsFeature && !policy.allowsFeature("camera"));
  };
  const PAGE = "Go live at reedapt.live/go-live instead. The title and languages are already set there.";
  async function turnOn() {
    if (blocked()) { say("This app doesn't let the box use your camera. " + PAGE, true); buttons(["Open the Go live page", () => open("https://reedapt.live/go-live")]); return; }
    draw("asking");
    say("If you're asked, allow the camera and microphone.");
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "user", width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30, max: 30 } },
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (e) {
      say(e.name === "NotFoundError" ? "No camera or microphone was found on this device."
        : e.name === "NotReadableError" ? "Another program is using your camera. Close it, then try again."
        : "The camera wasn't allowed. Allow the camera and microphone in your browser and device settings, then try again.", true);
      draw("off");
      return;
    }
    stream.getTracks().forEach((t) => (t.onended = () => { if (phase === "ready") { turnOff(); say("The camera was turned off.", true); draw("off"); } else if (phase === "live") say("Your " + (t.kind === "video" ? "camera" : "microphone") + " stopped. End the broadcast, or check the device.", true); }));
    muted = false;
    el("picture").srcObject = stream;
    hear();
    say("You're not live yet. Once you go live, anyone can watch.");
    draw("ready");
  }
  function hear() {
    try {
      sound = new AudioContext();
      const listen = sound.createAnalyser(), levels = new Uint8Array(listen.fftSize);
      sound.createMediaStreamSource(stream).connect(listen);
      meter = setInterval(() => {
        listen.getByteTimeDomainData(levels);
        const loud = levels.reduce((most, v) => Math.max(most, Math.abs(v - 128)), 0) / 128;
        el("level").style.transform = "scaleX(" + Math.min(1, loud * 1.6).toFixed(2) + ")";
      }, 100);
    } catch { /* The level is only a help. */ }
  }
  function turnOff() {
    clearInterval(meter);
    if (sound) sound.close().catch(() => {});
    if (stream) stream.getTracks().forEach((t) => { t.onended = null; t.stop(); });
    stream = sound = undefined;
    el("picture").srcObject = null;
  }

  // Sending
  const startFaster = (sdp) => {
    // Chrome begins at about 300 kbps, which looks blurry for the first 10 to 15 seconds.
    let video = false;
    return sdp.split(/\\r?\\n/).map((line) => {
      if (line.startsWith("m=")) video = line.startsWith("m=video");
      return video && line.startsWith("a=fmtp:") ? line + ";x-google-start-bitrate=1200" : line;
    }).join("\\r\\n");
  };
  const phone = /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent);
  function hangUp() { link++; if (pc) { pc.onconnectionstatechange = null; pc.close(); pc = undefined; } }

  // H.264 constrained baseline starts at once. The other H.264 kinds wake a Mac's hardware encoder, which freezes the camera for 6 to 7 seconds.
  const FORMATS = ["profile-level-id=42e01f", "video/vp8", "video/h264"];
  let format = 0;
  async function connect() {
    for (let left = FORMATS.length; left; left--) {
      const made = await reach();
      if (await sending(made)) return;
      if (made !== pc) throw new Error("replaced");
      format = (format + 1) % FORMATS.length;
      // Its sound may have started the broadcast already, and the next try has to join that one.
      if (!broadcast) broadcast = (await tool("check_camera", {}).catch(() => ({}))).broadcast || null;
    }
    throw new Error("Your camera's picture isn't getting out. Close other programs using the camera, then try again.");
  }
  // Connected isn't enough: a device can connect and still send no picture.
  async function sending(made) {
    for (let i = 0; i < 20 && made === pc; i++) {
      await wait(250);
      let frames = 0;
      (await made.getStats()).forEach((s) => { if (s.type === "outbound-rtp" && s.kind === "video") frames = s.framesEncoded || 0; });
      if (frames > 2) return made === pc;
    }
    return false;
  }

  async function reach() {
    hangUp();
    const mine = link, made = (pc = new RTCPeerConnection({ bundlePolicy: "max-bundle" }));
    const video = made.addTransceiver(stream.getVideoTracks()[0], { direction: "sendonly", sendEncodings: [{ maxBitrate: 2500000, maxFramerate: 30 }] });
    made.addTransceiver(stream.getAudioTracks()[0], { direction: "sendonly" });
    const can = RTCRtpSender.getCapabilities && RTCRtpSender.getCapabilities("video");
    if (can && video.setCodecPreferences) {
      const first = (c) => (c.mimeType + " " + (c.sdpFmtpLine || "")).toLowerCase().includes(FORMATS[format]);
      video.setCodecPreferences([...can.codecs.filter(first), ...can.codecs.filter((c) => !first(c))]);
    }
    await made.setLocalDescription(await made.createOffer());
    if (made.iceGatheringState !== "complete") {
      await Promise.race([new Promise((ok) => made.addEventListener("icegatheringstatechange", () => made.iceGatheringState === "complete" && ok())), wait(2000)]);
    }
    const { answer } = await tool("send_camera", { offer: made.localDescription.sdp, phone, ...(broadcast && { broadcast_id: broadcast.id }) });
    if (mine !== link) throw new Error("replaced");
    await made.setRemoteDescription({ type: "answer", sdp: startFaster(answer) });
    await new Promise((ok, fail) => {
      const late = setTimeout(() => fail(new Error("The connection didn't get through. A strict network can block it. " + PAGE)), 15000);
      const look = () => { if (made.connectionState === "connected") { clearTimeout(late); ok(); } else if (made.connectionState === "failed") { clearTimeout(late); fail(new Error("The connection didn't get through. Try again.")); } };
      made.onconnectionstatechange = look;
      look();
    });
    let gone;
    made.onconnectionstatechange = () => {
      if (mine !== link) return;
      clearTimeout(gone);
      if (made.connectionState === "failed") again();
      else if (made.connectionState === "disconnected") gone = setTimeout(() => { if (mine === link && made.connectionState === "disconnected") again(); }, 4000);
    };
    return made;
  }

  async function goLive() {
    broadcast = null;
    draw("starting");
    say("Connecting…");
    try {
      await connect();
      say("Starting your broadcast…");
      const from = Date.now();
      while (!broadcast) {
        if (Date.now() - from > 60000) throw new Error("Your picture reached Reedapt, but the broadcast didn't start. Try again.");
        await wait(2500);
        if (phase !== "starting") return;
        broadcast = (await tool("check_camera", {}).catch(() => ({}))).broadcast || null;
      }
    } catch (e) {
      hangUp();
      if (broadcast) { await tool("end_camera", { broadcast_id: broadcast.id }).catch(() => {}); broadcast = null; }
      say(e.message, true);
      draw("ready");
      return;
    }
    since = Date.now();
    tick();
    clock = setInterval(tick, 1000);
    watcher = setInterval(watch, 20000);
    try { awake = await navigator.wakeLock.request("screen"); } catch { /* Not every app allows it. */ }
    say(LIVE);
    draw("live");
    inform('The person is now live from the box with "' + broadcast.title + '" (broadcast_id ' + broadcast.id + "). Watch page: " + broadcast.url);
  }
  function tick() {
    const s = Math.floor((Date.now() - since) / 1000), two = (n) => String(n).padStart(2, "0");
    el("live").textContent = "LIVE " + (s >= 3600 ? Math.floor(s / 3600) + ":" + two(Math.floor(s / 60) % 60) : Math.floor(s / 60)) + ":" + two(s % 60);
  }
  // Ended from the chat, the website or a time limit.
  async function watch() {
    if (!broadcast || (phase !== "live" && phase !== "again")) return;
    const now = await tool("check_camera", { broadcast_id: broadcast.id }).catch(() => null);
    if (now && now.broadcast && now.broadcast.status === "ended" && phase !== "ended") over("Your broadcast has ended.");
  }
  async function again() {
    if (phase !== "live" && phase !== "sure") return;
    say("The connection dropped. Reconnecting…", true);
    draw("again");
    for (const pause of RETRIES) {
      await wait(pause);
      if (phase !== "again") return;
      try {
        await connect();
        if (phase === "again") { say(LIVE); draw("live"); }
        return;
      } catch (e) {
        if (/has ended/.test(e.message)) { if (phase === "again") over("Your broadcast ended while you were disconnected."); return; }
      }
    }
    if (phase === "again") over("The connection was lost and didn't come back, so the broadcast is ending.", true);
  }
  function over(text, bad) {
    clearInterval(clock);
    clearInterval(watcher);
    if (awake) awake.release().catch(() => {});
    awake = undefined;
    hangUp();
    turnOff();
    say(text, bad);
    draw("ended");
    inform("The person's broadcast from the box has ended.");
  }
  async function end() {
    draw("ending");
    say("");
    try { await tool("end_camera", { broadcast_id: broadcast.id }); over("Your broadcast has ended."); }
    catch { over("Your picture has stopped, but Reedapt didn't confirm the end. If it still shows as live, ask here to end it.", true); }
  }

  async function show(found) {
    if (setup || !found) return;
    setup = found;
    el("title").textContent = found.title || "Go live";
    const into = (found.languages || []).map(language);
    el("about").textContent = into.length ? "Interpreted live into " + new Intl.ListFormat("en").format(into) : "In the original language only";
    // An old chat shows its box again, perhaps while a broadcast is on.
    const now = await tool("check_camera", {}).catch(() => ({}));
    if (phase !== "loading") return;
    if (now.broadcast) {
      broadcast = now.broadcast;
      el("title").textContent = broadcast.title;
      say(ELSEWHERE);
      draw("elsewhere");
      el("live").textContent = "LIVE";
    } else draw("off");
  }

  const theme = (name) => { if (name) document.documentElement.dataset.theme = name; };
  theme(matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
  addEventListener("message", (e) => {
    if (e.source !== parent || !e.data || e.data.jsonrpc !== "2.0") return;
    const m = e.data;
    if (!m.method) {
      const w = waiting.get(m.id);
      waiting.delete(m.id);
      if (w) m.error ? w.fail(new Error(m.error.message)) : w.ok(m.result);
    } else if (m.method === "ui/notifications/tool-result") {
      const r = m.params || {};
      if (r.isError) say((r.content && r.content[0] && r.content[0].text || "Reedapt couldn't open the camera box.").replace(/^Error: /, ""), true);
      else show(r.structuredContent && r.structuredContent.camera);
    } else if (m.method === "ui/notifications/host-context-changed") {
      theme(m.params && m.params.theme);
    } else if (m.method === "ui/resource-teardown" || m.method === "ping") {
      if (m.method !== "ping") { hangUp(); turnOff(); }
      post({ id: m.id, result: {} });
    }
  });
  addEventListener("pagehide", () => { hangUp(); turnOff(); });

  // The app keeps the card hidden until this is answered, and may not be listening yet when the page loads.
  let met = false;
  const hello = (left) => {
    if (met || !left) return;
    request("ui/initialize", { protocolVersion: "2026-01-26", appInfo: { name: "reedapt-camera", version: "1.0.0" }, appCapabilities: {} })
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
