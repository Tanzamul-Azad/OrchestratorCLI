import assert from "node:assert/strict";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const server = await createServer({
  root: fileURLToPath(new URL("../", import.meta.url)),
  configFile: false,
  optimizeDeps: { noDiscovery: true, include: [] },
  esbuild: { jsx: "automatic" },
  server: { middlewareMode: true, hmr: false, watch: null },
});
after(() => server.close());
const load = (path) => server.ssrLoadModule("/src/app/" + path);
const { readSseJsonStream } = await load("lib/api.ts");
const { createSharedPoller } = await load("lib/sharedPoller.ts");
const { fetchSessionEntries } = await load("lib/loadSessions.ts");
const { writeSettings } = await load("lib/settingsWrites.ts");
const { mapRunsToAgentNodes } = await load("components/OrchestratorGraph.tsx");

test("SSE handles split Unicode, CRLF, multiline data, comments and missing final delimiter", async () => {
  const input = ': ping\r\ndata: {"text":\r\ndata: "試 🌍"}\r\n\r\n' +
    'data: bad\r\rdata: {"type":"done"}';
  const response = new Response(new ReadableStream({
    start(controller) {
      for (const byte of new TextEncoder().encode(input)) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  }));
  const received = [];
  await readSseJsonStream(response, (event) => received.push(event));
  assert.deepEqual(received, [{ text: "試 🌍" }, { type: "done" }]);
  assert.equal(response.body.locked, false);
});

test("SSE releases the reader and surfaces errors in a consumer", async () => {
  const response = new Response('data: {"type":"token"}\n\n');
  await assert.rejects(readSseJsonStream(response, () => { throw new Error("render"); }), /render/);
  assert.equal(response.body.locked, false);
});

test("graph resolves task dependencies within the latest plan only", () => {
  const rows = [
    { message_id: 1, execution_id: "old", task_id: "build" },
    { message_id: 2, execution_id: "a", task_id: "build", agent: "codex", task: "Build", parallel_group: 1 },
    { message_id: 2, execution_id: "b", task_id: "test", agent: "codex", depends_on: ["build"], parallel_group: 2 },
    { message_id: 2, execution_id: "c", agent: "gemini", depends_on: ["test"], parallel_group: 3 },
    { message_id: 2, execution_id: "d", agent: "claude", depends_on: ["gemini"], parallel_group: 4 },
  ];
  const nodes = mapRunsToAgentNodes(rows);
  assert.deepEqual(nodes.map((node) => node.id), ["a", "b", "c", "d"]);
  assert.deepEqual(nodes.map((node) => node.dependsOn), [[], ["a"], ["b"], ["c"]]);
  assert.deepEqual(nodes.map((node) => node.parallelGroup), [1, 2, 3, 4]);
  assert.equal(nodes[0].task, "Build");
});

test("session history survives an analytics outage, but surfaces session errors", async (t) => {
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url.includes("analytics")) throw new Error("Offline");
    if (url.includes("limit=1")) return new Response(null, { status: 503 });
    return Response.json({ sessions: [{ id: 5, title: "Chat", status: "archived",
      metadata: JSON.stringify({ delegated_agents: ["codex", null], artifacts: [null, { name: "a.txt" }] }),
    }] });
  });
  const [entry] = await fetchSessionEntries();
  assert.equal(entry.status, "archived");
  assert.deepEqual(entry.agents, ["codex"]);
  assert.deepEqual(entry.artifacts, ["a.txt"]);
  await assert.rejects(fetchSessionEntries(1), /unavailable/);
});

test("settings writes and resets stay ordered even when a request fails", async (t) => {
  const calls = [];
  let rejectFirst;
  t.mock.method(globalThis, "fetch", async (url) => {
    calls.push(url);
    if (calls.length === 1) return new Promise((_, reject) => { rejectFirst = reject; });
    return Response.json({});
  });
  const first = writeSettings("/settings", { method: "PUT" });
  const reset = writeSettings("/settings/reset", { method: "POST" });
  await Promise.resolve();
  assert.deepEqual(calls, ["/api/settings"]);
  rejectFirst(new Error("Timeout"));
  await assert.rejects(first, /Timeout/);
  assert.ok((await reset).ok);
  assert.deepEqual(calls, ["/api/settings", "/api/settings/reset"]);
});

test("shared polls coalesce refreshes, discard stale data and pause without visible subscribers", async (t) => {
  globalThis.window = { setInterval: () => 42, clearInterval: () => {} };
  globalThis.document = Object.assign(new EventTarget(), { hidden: true });
  t.after(() => { delete globalThis.window; delete globalThis.document; });
  const requests = [];
  const poller = createSharedPoller(() => new Promise((resolve) => requests.push(resolve)), 60000, 0);
  const seen = [];
  const stop = poller.subscribe((value) => seen.push(value));
  poller.refresh();
  assert.equal(requests.length, 0);
  document.hidden = false;
  document.dispatchEvent(new Event("visibilitychange"));
  const stopSecond = poller.subscribe(() => {});
  poller.refresh();
  poller.refresh();
  assert.equal(requests.length, 1);
  requests[0](1);
  await Promise.resolve();
  assert.equal(requests.length, 2);
  requests[1](2);
  await Promise.resolve();
  assert.deepEqual(seen, [0, 2]);
  stop();
  stopSecond();
  poller.refresh();
  assert.equal(requests.length, 2);
});
