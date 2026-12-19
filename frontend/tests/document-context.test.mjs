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

const { ChatView } = await server.ssrLoadModule("/src/app/components/ChatView.tsx");
const { GlobalChatBar } = await server.ssrLoadModule("/src/app/components/GlobalChatBar.tsx");
const files = [
  { filename: "paper.pdf", document_read: { partial: false, characters: 124 } },
  { filename: "report.docx", document_read: { partial: true, characters: 808 } },
  { filename: "old.txt" },
];

function checkLabels(html) {
  assert.match(html, /paper\.pdf.*Extracted · 124 chars/);
  assert.match(html, /report\.docx.*Partial · 808 chars/);
  assert.match(html, /old\.txt/);
  assert.equal(html.match(/ chars</g).length, 2);
}

test("document read status is visible before sending", () => {
  checkLabels(renderToStaticMarkup(React.createElement(GlobalChatBar, {
    value: "Summarize", onChange() {}, onSubmit() {}, onVoice() {},
    mode: "auto", onModeChange() {}, modelGroups: [], modelChoice: "auto", onModelChange() {},
    effort: "default", effortOptions: [], onEffortChange() {}, selectedSkills: [], onSkillsChange() {},
    attachedFiles: files.map((file) => file.filename),
    attachedMeta: Object.fromEntries(files.map((file) => [file.filename, file])),
  })));
});

test("restored user messages distinguish partial document reads from legacy attachments", () => {
  checkLabels(renderToStaticMarkup(React.createElement(ChatView, {
    msgs: [{ id: "1", role: "user", content: "Summarize", ts: "", attachments: files }],
    onOpenFile() {}, onRetryMessage() {}, onSuggest() {}, onOpenProcesses() {},
  })));
});
