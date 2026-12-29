// A team-only trial: does the app showing a card let it use the camera? Nothing is recorded or sent. Remove it once answered.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { MIME } from "./progress.js";
import { READS } from "./tools.js";

export const CAMERA_URI = "ui://reedapt/camera-test-1.html";

export function addCameraTest(server: McpServer): void {
  server.registerTool(
    "test_camera",
    {
      title: "Test the camera here",
      description:
        "Shows a box in the chat with a Turn on camera button, to find out whether this app lets a box use the person's camera and microphone. It doesn't go live, and nothing is recorded or sent. Call it only when the person asks to test the camera.",
      inputSchema: {},
      annotations: READS,
      _meta: { ui: { resourceUri: CAMERA_URI }, "ui/resourceUri": CAMERA_URI, "openai/outputTemplate": CAMERA_URI },
    },
    async () => ({
      content: [{ type: "text", text: "The box is in the chat. Ask the person to press Turn on camera, and to tell you or show you what it says. If they see no box, this app didn't show it." }],
      structuredContent: { ready: true },
    }),
  );
  server.registerResource("camera-test", CAMERA_URI, { title: "Camera test", mimeType: MIME }, async () => ({
    contents: [{
      uri: CAMERA_URI,
      mimeType: MIME,
      text: CAMERA_CARD,
      _meta: { ui: { prefersBorder: true, csp: { connectDomains: [], resourceDomains: [] }, permissions: { camera: {}, microphone: {} } } },
    }],
  }));
}

export const CAMERA_CARD = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Camera test</title>
<style>
:root { --bg: #fff; --text: #0a0a0a; --soft: #5f6368; --line: #e6e6e6; --blue: #0466c8; --button: #0a0a0a; --on-button: #fff; color-scheme: light; }
:root[data-theme=dark] { --bg: transparent; --text: #f5f5f5; --soft: #a3a3a3; --line: #2e2e2e; --blue: #4a9eee; --button: #f5f5f5; --on-button: #0a0a0a; color-scheme: dark; }
* { box-sizing: border-box; margin: 0; }
body { background: var(--bg); color: var(--text); font: 14px/20px Geist, ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
.page { padding: 16px; }
h1 { font-size: 15px; font-weight: 600; }
p { color: var(--soft); font-size: 13px; }
#says { color: var(--text); font-size: 14px; margin-top: 12px; }
#says:empty { display: none; }
video { display: block; width: 100%; max-height: 360px; margin-top: 12px; border-radius: 8px; background: #000; transform: scaleX(-1); }
button { font: inherit; font-size: 13px; font-weight: 500; min-height: 36px; margin-top: 12px; border: 0; border-radius: 999px; padding: 0 16px; cursor: pointer; background: var(--button); color: var(--on-button); }
button:disabled { opacity: .6; cursor: default; }
button:focus-visible { outline: 2px solid var(--blue); outline-offset: 2px; }
dl { margin-top: 12px; font-size: 13px; }
dl div { display: flex; justify-content: space-between; gap: 12px; padding: 8px 0; border-top: 1px solid var(--line); }
dt { color: var(--soft); }
dd { text-align: end; }
[hidden] { display: none; }
</style>
<div class="page">
<h1>Camera test</h1>
<p>You won't go live. Nothing is recorded or sent.</p>
<video id="picture" autoplay playsinline muted hidden aria-label="Your camera"></video>
<p id="says" role="status"></p>
<button id="go">Turn on camera</button>
<dl id="facts" hidden></dl>
</div>
<script>
(() => {
  const el = (id) => document.getElementById(id), waiting = new Map();
  let next = 0, app = "Not said", stream, sound, meter;
  const post = (m) => parent.postMessage({ jsonrpc: "2.0", ...m }, "*");
  const request = (method, params) => new Promise((ok) => { const id = ++next; waiting.set(id, ok); post({ id, method, params }); });
  const facts = {};
  const fact = (name, value) => {
    facts[name] = value;
    el("facts").hidden = false;
    el("facts").replaceChildren(...Object.entries(facts).map(([k, v]) => {
      const row = document.createElement("div"), dt = document.createElement("dt"), dd = document.createElement("dd");
      dt.textContent = k; dd.textContent = v; row.append(dt, dd);
      return row;
    }));
  };

  // Whether the frames around this page pass the camera on; without that the browser never asks the person.
  const passed = (what) => {
    const policy = document.permissionsPolicy || document.featurePolicy;
    return policy && policy.allowsFeature ? (policy.allowsFeature(what) ? "Allowed" : "Blocked by this app") : "Not said";
  };

  const WHY = {
    NotFoundError: "No camera or microphone was found on this device.",
    NotReadableError: "Another program is using the camera, or your computer doesn't let this app use it.",
    SecurityError: "This app doesn't let the box use the camera.",
    late: "Nothing happened. If you were asked to allow the camera, allow it and press again.",
  };

  // Two ends in this page: going live needs this kind of connection.
  async function connects(from) {
    if (!window.RTCPeerConnection) return "Not available";
    const a = new RTCPeerConnection(), b = new RTCPeerConnection();
    try {
      a.onicecandidate = (e) => e.candidate && b.addIceCandidate(e.candidate).catch(() => {});
      b.onicecandidate = (e) => e.candidate && a.addIceCandidate(e.candidate).catch(() => {});
      from.getTracks().forEach((t) => a.addTrack(t, from));
      const joined = new Promise((ok) => { a.onconnectionstatechange = () => a.connectionState === "connected" && ok("Works in this box"); setTimeout(ok, 8000, "Didn't connect"); });
      await a.setLocalDescription(); await b.setRemoteDescription(a.localDescription);
      await b.setLocalDescription(); await a.setRemoteDescription(b.localDescription);
      return await joined;
    } catch (e) { return "Failed (" + e.name + ")"; } finally { a.close(); b.close(); }
  }

  function hear(from) {
    sound = new AudioContext();
    const listen = sound.createAnalyser(), levels = new Uint8Array(listen.fftSize);
    sound.createMediaStreamSource(from).connect(listen);
    fact("Microphone", "On. Say something");
    meter = setInterval(() => {
      listen.getByteTimeDomainData(levels);
      if (levels.some((v) => Math.abs(v - 128) > 12)) { clearInterval(meter); fact("Microphone", "Works, it heard you"); tell(); }
    }, 100);
  }

  function stop() {
    clearInterval(meter);
    if (sound) sound.close().catch(() => {});
    if (stream) stream.getTracks().forEach((t) => t.stop());
    stream = sound = undefined;
    el("picture").srcObject = null;
    el("picture").hidden = true;
    el("go").textContent = "Turn on camera";
  }

  const tell = () => request("ui/update-model-context", { content: [{ type: "text", text: "Camera test: " + el("says").textContent + " " + Object.entries(facts).map(([k, v]) => k + ": " + v).join("; ") }] });

  el("go").onclick = async () => {
    if (stream) { stop(); el("says").textContent = "The camera is off."; return; }
    el("go").disabled = true;
    el("says").textContent = "If you're asked, allow the camera and microphone.";
    fact("What the app says it allows", app);
    fact("Camera in this box", passed("camera"));
    fact("Microphone in this box", passed("microphone"));
    try {
      if (!navigator.mediaDevices) throw Object.assign(new Error(), { name: "SecurityError" });
      const asked = navigator.mediaDevices.getUserMedia({ video: { facingMode: "user" }, audio: true });
      let late = false;
      asked.then((s) => late && s.getTracks().forEach((t) => t.stop()), () => {});
      stream = await Promise.race([asked, new Promise((_, no) => setTimeout(() => { late = true; no({ name: "late" }); }, 45000))]);
      el("picture").srcObject = stream;
      el("picture").hidden = false;
      el("go").textContent = "Turn off camera";
      el("says").textContent = "The camera works here.";
      fact("Result", "Camera on");
      try { hear(stream); } catch { fact("Microphone", "Couldn't listen"); }
      fact("Live video connection", "Checking");
      fact("Live video connection", await connects(stream));
    } catch (e) {
      const blocked = passed("camera") === "Blocked by this app";
      el("says").textContent = WHY[e.name] || (blocked ? "This app doesn't let the box use the camera." : "The camera wasn't allowed. You, your browser or your computer may have said no.");
      fact("Result", e.name || "Error");
    }
    el("go").disabled = false;
    tell();
  };

  const theme = (name) => { if (name) document.documentElement.dataset.theme = name; };
  theme(matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
  addEventListener("message", (e) => {
    if (e.source !== parent || !e.data || e.data.jsonrpc !== "2.0") return;
    const m = e.data;
    if (!m.method) { const ok = waiting.get(m.id); waiting.delete(m.id); if (ok) ok(m.result); }
    else if (m.method === "ui/notifications/host-context-changed") theme(m.params && m.params.theme);
    else if (m.method === "ui/resource-teardown" || m.method === "ping") { if (m.method !== "ping") stop(); post({ id: m.id, result: {} }); }
  });
  addEventListener("pagehide", stop);

  // The app keeps the card hidden until this is answered, and may not be listening yet when the page loads.
  let met = false;
  const hello = (left) => {
    if (met || !left) return;
    request("ui/initialize", { protocolVersion: "2026-01-26", appInfo: { name: "reedapt-camera-test", version: "1.0.0" }, appCapabilities: {} }).then((host) => {
      if (met || !host) return;
      met = true;
      theme(host.hostContext && host.hostContext.theme);
      const box = host.hostCapabilities && host.hostCapabilities.sandbox;
      if (box) app = Object.keys(box.permissions || {}).join(", ") || "Nothing";
      post({ method: "ui/notifications/initialized" });
      new ResizeObserver(() => post({ method: "ui/notifications/size-changed", params: { height: Math.ceil(document.documentElement.getBoundingClientRect().height) } })).observe(document.body);
    });
    setTimeout(hello, 1000, left - 1);
  };
  hello(30);
})();
</script>
</html>`;
