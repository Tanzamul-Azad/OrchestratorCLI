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
  assert.match(html(), /Breakdown for reported stages only/);
  assert.ok(html().includes((81822).toLocaleString() + " cached input"));
  attempts[0] = {...attempt(40, 30, 5), agent: "claude"};
  assert.doesNotMatch(html(), /new input/);
});

test("Mixed CLI totals include Claude cache creation and count cache reads once", () => {
  const claude = {...attempt(81500,53732,372), agent:"claude"};
  claude.cli_usage.cache_creation_input_tokens = 27764;
  const gemini = {...attempt(15333,10157,766), agent:"gemini"};
  const message = {divisions:[{status:"done",attempts:[claude,gemini,attempt(29176,25600,100)]}]};
  const html = renderToStaticMarkup(React.createElement(RunLedger, {message}));
  for (const [n,label] of [[127247,"reported tokens"],[89489,"cached input"],[36520,"new input"],[1238,"output"],[27764,"cache write"]]) {
    assert.ok(html.includes(n.toLocaleString() + " " + label), label);
  }
});

test("An inconsistent Antigravity cache counter cannot increase the total", () => {
  const item = {...attempt(11068,27891,263),agent:"gemini"};
  const message = {divisions:[{status:"done",attempts:[item]}]};
  const html = renderToStaticMarkup(React.createElement(RunLedger, {message}));
  assert.ok(html.includes((11331).toLocaleString() + " reported tokens"));
  assert.match(html, /more cache reads/);
  assert.doesNotMatch(html, /new input/);
});

test("A rejected planning chain counts each CLI receipt once, including older sessions", () => {
  const message = {
    provider_id: "codex-cli", reported_tokens: 18337, plan_quality: "degraded", plan_quality_reason: "invalid plan",
    rejected_planners: [18282, 18337].map(reported_tokens => ({provider_id: "codex-cli", reported_tokens})),
  };
  const html = renderToStaticMarkup(React.createElement(RunLedger, {message}));
  assert.match(html, /Needs attention/);
  assert.ok(html.includes((36619).toLocaleString() + " reported tokens"));
});

test("budget counts cached reads at a tenth", async () => {
  const { budgetSpend } = await server.ssrLoadModule("/src/app/components/RunLedger.tsx");
  const usage = { input_tokens: 235264, cached_input_tokens: 200150, output_tokens: 2430, cache_creation_input_tokens: 35104 };
  assert.equal(budgetSpend([{ tokens: 237694, usage }]), 57559);
  assert.equal(budgetSpend([{ tokens: 1000 }, { tokens: null }]), 1000);
  const html = renderToStaticMarkup(React.createElement(RunLedger, { message: {
    divisions: [{ budget: 200000, estimate: 56661, status: "failed", short: "claude",
      attempts: [{ agent: "claude", status: "failed", reported_tokens: 237694, cli_usage: usage }] }],
  } }));
  assert.match(html, /used 57,559/);
  assert.match(html, /Cached input counts at a tenth/);
  assert.doesNotMatch(html, /more than its token budget/);
});
