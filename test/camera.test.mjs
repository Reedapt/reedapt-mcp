// Going live from the camera box, against a fake Auth and Reedapt Live.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { ALL, connect, fake, make, names, seen, twoSteps, use, writes } from "./fake.mjs";

const soon = () => new Date(Date.now() + 60_000).toISOString();
const ready = () => ({ id: "s9", kind: "live", title: "Sunday", status: "scheduled", scheduled_at: soon(), interpretation: { from: "en", to: ["fr"] } });
const onAir = { id: "b1", title: "Sunday", status: "live", listed: true };
fake(() => ({ "GET /me/scheduled-content": { items: [ready()] }, "GET /me/sessions": { sessions: [] } }));

const gate = { status: 201, asked: [] };
let gateway;
before(async () => {
  gateway = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c)).on("end", () => {
      gate.asked.push({ url: req.url, auth: req.headers.authorization, type: req.headers["content-type"], body });
      res.writeHead(gate.status, { "content-type": "application/sdp" }).end("v=0 answer");
    });
  });
  await new Promise((r) => gateway.listen(0, "127.0.0.1", r));
});
after(() => gateway.close());

const on = () => make({ liveExtras: ["go-live", "camera"] });
const pass = () => (seen.answers["POST /me/browser-broadcast"] = [200, { whip_url: `http://127.0.0.1:${gateway.address().port}/b/x/whip`, token: "pass-secret" }]);
const call = async (name, args = {}) => (await connect(ALL, on())).callTool({ name, arguments: args });
const offer = "v=0 offer";

test("the box is offered only where it is switched on, and its own tools are kept from the app", async () => {
  assert.ok(!(await names(ALL, make({ liveExtras: ["go-live"] }))).includes("open_camera"));
  const c = await connect(ALL, on());
  const tools = Object.fromEntries((await c.listTools()).tools.map((t) => [t.name, t]));
  for (const name of ["send_camera", "check_camera", "end_camera"]) assert.deepEqual(tools[name]._meta.ui.visibility, ["app"], name);
  const page = (await c.readResource({ uri: tools.open_camera._meta.ui.resourceUri })).contents[0];
  const old = (await c.readResource({ uri: "ui://reedapt/camera-1.html" })).contents[0];
  assert.equal(old.text, page.text, "a chat opened before an update still gets the box");
  assert.deepEqual(page._meta.ui.permissions, { camera: {}, microphone: {} });
  const script = page.text.match(/<script>([\s\S]*)<\/script>/)[1];
  assert.doesNotThrow(() => new Function(script));
});

test("go live leads to the box, with the link as well", async () => {
  seen.data["GET /me/scheduled-content"] = { items: [] };
  seen.answers["POST /me/scheduled-live"] = [201, ready()];
  const { result } = await twoSteps(await connect(ALL, on()), "go_live", { title: "Sunday" });
  assert.match(result.next, /call open_camera.*https:\/\/reedapt\.live\/go-live/);
});

test("the box opens with the broadcast that is ready, and not without one", async () => {
  assert.deepEqual((await call("open_camera")).structuredContent.camera, { title: "Sunday", languages: ["fr"] });
  seen.data["GET /me/scheduled-content"] = { items: [{ ...ready(), scheduled_at: new Date(Date.now() + 86_400_000).toISOString() }] };
  assert.match((await call("open_camera")).content[0].text, /Use go_live first/);
});

test("the offer goes to the gateway, and the pass goes nowhere else", async () => {
  pass();
  gate.asked = [];
  const result = await call("send_camera", { offer });
  assert.deepEqual(result.structuredContent, { answer: "v=0 answer" });
  assert.deepEqual(gate.asked, [{ url: "/b/x/whip", auth: "Bearer pass-secret", type: "application/sdp", body: offer }]);
  assert.doesNotMatch(JSON.stringify(result), /pass-secret|whip/);
});

test("it doesn't start over another broadcast, or from an old box", async () => {
  pass();
  seen.data["GET /me/sessions"] = { sessions: [onAir] };
  assert.match((await call("send_camera", { offer })).content[0].text, /already live with "Sunday"/);
  assert.equal(writes().length, 0);
  assert.ok(!(await call("send_camera", { offer, broadcast_id: "b1" })).isError, "its own broadcast carries on");
  seen.data["GET /me/sessions"] = { sessions: [] };
  assert.match((await call("send_camera", { offer, broadcast_id: "b1" })).content[0].text, /has ended/);
  seen.data["GET /me/scheduled-content"] = { items: [] };
  assert.match((await call("send_camera", { offer })).content[0].text, /earlier broadcast/);
});

test("a gateway that refuses is told plainly", async () => {
  pass();
  gate.status = 401;
  const result = await call("send_camera", { offer });
  gate.status = 201;
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /couldn't take the picture/);
  assert.doesNotMatch(result.content[0].text, /127\.0\.0\.1|pass-secret|401/);
});

test("the box ends its broadcast once", async () => {
  seen.data["GET /me/sessions"] = { sessions: [onAir] };
  seen.answers["POST /me/sessions/b1/end"] = [200, { ...onAir, status: "ended" }];
  assert.equal((await call("end_camera", { broadcast_id: "b1" })).structuredContent.broadcast.status, "ended");
  seen.data["GET /me/sessions"] = { sessions: [{ ...onAir, status: "ended" }] };
  const sent = writes().length;
  assert.equal((await call("end_camera", { broadcast_id: "b1" })).structuredContent.broadcast.status, "ended");
  assert.equal(writes().length, sent);
});

test("someone the release doesn't reach isn't told of going live, nor when Live can't say", async () => {
  const hidden = ["go_live", "air_dub", "end_broadcast", "open_camera", "send_camera"];
  seen.data["GET /me/releases"] = { releases: ["connector-live"] };
  const c = await connect(ALL, on());
  assert.deepEqual((await c.listTools()).tools.map((t) => t.name).filter((n) => hidden.includes(n)), []);
  assert.doesNotMatch(c.getInstructions(), /go_live/);
  seen.answers["GET /me/releases"] = [503, {}];
  assert.ok(!(await names(ALL, on())).includes("go_live"));
  assert.ok((await names(ALL, on())).includes("schedule_broadcast"));
});
