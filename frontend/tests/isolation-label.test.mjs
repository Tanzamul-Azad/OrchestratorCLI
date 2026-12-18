import assert from "node:assert/strict";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const server = await createServer({
  root: fileURLToPath(new URL("../", import.meta.url)),
  configFile: false,
  optimizeDeps: { noDiscovery: true, include: [] },
  server: { middlewareMode: true, hmr: false, watch: null },
});
after(() => server.close());
const { isolationLabel } = await server.ssrLoadModule("/src/app/lib/isolation.ts");

const run = (labels) => ({ activity: labels.map((label) => ({ label, timestamp: "" })) });

test("A recorded isolation names the mode", () => {
  assert.equal(isolationLabel({ isolated: true, isolation: "worktree" }), "Own worktree");
  assert.equal(isolationLabel({ isolated: true, isolation: "copy" }), "Parallel copy");
  assert.equal(isolationLabel({ isolated: false, isolation: "worktree" }), "");
});

test("Runs saved before beta.17 read the mode from their activity", () => {
  const worktree = { isolated: true, attempts: [run(["Starting the provider CLI", "Working in a separate git worktree"])] };
  const copy = { isolated: true, isolation: null, attempts: [run(["Working in an isolated copy"])] };
  assert.equal(isolationLabel(worktree), "Own worktree");
  assert.equal(isolationLabel(copy), "Parallel copy");
});

test("An old run that cannot be told apart gets a neutral label", () => {
  assert.equal(isolationLabel({ isolated: true }), "Isolated");
  assert.equal(isolationLabel({ isolated: true, attempts: [run(["Model turn started"]), { activity: null }] }), "Isolated");
});
