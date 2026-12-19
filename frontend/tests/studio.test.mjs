import assert from "node:assert/strict";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

const server = await createServer({
  root: fileURLToPath(new URL("../", import.meta.url)),
  configFile: false,
  optimizeDeps: { noDiscovery: true, include: [] },
  esbuild: { jsx: "automatic" },
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
});
after(() => server.close());

const { attachmentName, localPreviewUrl, lineRange, parseDiffLines, parseFileCitation } =
  await server.ssrLoadModule("/src/app/lib/studioText.ts");
const { ChatView } = await server.ssrLoadModule("/src/app/components/ChatView.tsx");

test("citations keep line numbers and normalize Windows separators", () => {
  for (const text of ["./src/a.ts:12:4", "src/a.ts#L12-L16", "src\\a.ts:12"]) {
    assert.deepEqual(parseFileCitation(text), {path: "src/a.ts", line: 12});
  }
  assert.deepEqual(parseFileCitation("README.md"), {path: "README.md"});
  for (const text of ["http://site/file.ts", "/file.ts", "../file.ts", "src/../file.ts", ".git/config.ts"]) {
    assert.equal(parseFileCitation(text), null);
  }
});

test("editor selects text using textarea offsets and clamps stale citations", () => {
  const source = "a\n😀\nlast";
  assert.deepEqual(lineRange(source, 2), {start: 2, end: 4, row: 2});
  assert.deepEqual(lineRange(source, 5000), {start: 5, end: 9, row: 3});
  assert.deepEqual(lineRange("", 1), {start: 0, end: 0, row: 1});
});

test("diff line numbers advance for ++ and -- content inside hunks", () => {
  const diff = "--- a/test\n+++ b/test\n@@ -4,2 +6,2 @@\n---i\n+++i\n rest\n\\ No newline at end of file\n";
  assert.deepEqual(parseDiffLines(diff).map(({ kind, oldNum, newNum }) => [kind, oldNum, newNum]), [
    ["meta", null, null], ["meta", null, null], ["hunk", null, null],
    ["del", 4, null], ["add", null, 6], ["ctx", 5, 7], ["meta", null, null],
  ]);
});

function renderMessage(message) {
  return renderToStaticMarkup(React.createElement(ChatView, {
    msgs: [{ id: "reply", role: "assistant", ts: "", ...message }],
    onOpenFile() {}, onRetryMessage() {}, onSuggest() {}, onOpenProcesses() {},
  }));
}

test("a final review repeated by the orchestrator appears exactly once", () => {
  const worker = {agent: "Codex", short: "codex", task: "Check", status: "done", execution_id: "one"};
  const html = renderMessage({
    content: "Finished successfully",
    divisions: [
      worker,
      {...worker, execution_id: "two", task_id: "leader-review", output: "Finished successfully\n"},
    ],
  });
  assert.equal(html.split("Finished successfully").length, 2);
});

test("failed responses offer retry and file references render alongside copyable code", () => {
  const html = renderMessage({
    content: "Check `src/main.ts:13`\n\n```ts\nconst a = 42\n```",
    error: true, retryPrompt: "try again",
  });
  assert.match(html, /Edit &amp; retry/);
  assert.match(html, /Open src\/main.ts in inline editor/);
  assert.match(html, /Copy code block/);
});

test("preview allows only valid local dev server URLs on another port", () => {
  assert.equal(localPreviewUrl("localhost:3000?test", 5173), "http://localhost:3000?test");
  assert.equal(localPreviewUrl("https://[::1]:4000", 5173), "https://[::1]:4000");
  for (const address of ["localhost:99999", "localhost:0", "127.0.0.1:5173", "https://example.com"]) {
    assert.equal(localPreviewUrl(address, 5173), null);
  }
});

test("attaching same-name files keeps both, including pasted screenshots", () => {
  const names = new Set(["image.png", "image (2).png", "notes.txt"]);
  assert.equal(attachmentName("image.png", names), "image (3).png");
  assert.equal(attachmentName("notes.txt", names), "notes (2).txt");
  assert.equal(attachmentName("source.ts", names), "source.ts");
});
