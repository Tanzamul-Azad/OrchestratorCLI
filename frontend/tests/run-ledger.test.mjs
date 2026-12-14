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
  server: { middlewareMode: true, hmr: false, watch: null },
});
after(() => server.close());
const { RunLedger } = await server.ssrLoadModule("/src/app/components/RunLedger.tsx");

function attempt(input, cached, output) {
  return {
    agent: "codex", status: "done", reported_tokens: input + output,
    cli_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output },
  };
}

test("Codex counts cached input once and keeps retry totals separate", () => {
  const message = {
    provider_id: "codex-cli", ...attempt(12655, 9856, 167),
    divisions: [
      {status: "done", task_id: "edit", attempts: [attempt(52636, 49024, 190)]},
      {status: "done", task_id: "leader-review", attempts: [attempt(26302, 22912, 129)]},
    ],
  };
  const html = () => renderToStaticMarkup(React.createElement(RunLedger, {message}));
  for (const [n, label] of [[92079,"reported tokens"],[9801,"new input"],[81792,"cached input"],[486,"output"]]) {
    assert.ok(html().includes(n.toLocaleString() + " " + label), label);
  }
  assert.match(html(), /Final review/);
  const attempts = message.divisions[0].attempts;
  attempts.unshift({...attempt(50,30,8), status: "quota"});
  assert.ok(html().includes((92137).toLocaleString()));
  attempts.unshift({status: "quota", agent: "claude"});
  assert.match(html(), /Only stages/);
  assert.doesNotMatch(html(), /new input/);
  attempts[0] = {...attempt(40, 30, 5), agent: "claude"};
  assert.doesNotMatch(html(), /new input/);
});
