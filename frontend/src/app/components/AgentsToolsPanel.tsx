import { useState } from "react";
import { apiFetch } from "../lib/api";
import { parseApiError } from "../lib/apiErrors";
import { usePolling } from "../lib/usePolling";

type AgentRow = {
  agent_id: string;
  display_name: string;
  status: string;
  runtime_id?: number | null;
};

type ToolRow = {
  name: string;
  description?: string;
};

export function AgentsToolsPanel() {
  const [agents, setAgents] = useState<AgentRow[]>([]);
  const [tools, setTools] = useState<ToolRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);

  usePolling(async (signal) => {
    try {
      const [aRes, tRes] = await Promise.all([
        apiFetch("/agents?limit=20", { signal }),
        apiFetch("/tools/mcp", { signal }),
      ]);
      if (signal.aborted) return;

      const errors: string[] = [];
      if (aRes.ok) {
        const data = await aRes.json();
        setAgents(Array.isArray(data) ? data : []);
      } else {
        errors.push(`Agents: ${await parseApiError(aRes)}`);
      }
      if (tRes.ok) {
        const data = await tRes.json();
        setTools(Array.isArray(data) ? data : []);
      } else {
        errors.push(`Tools: ${await parseApiError(tRes)}`);
      }
      if (!signal.aborted) {
        setErr(errors.length > 0 ? errors.join(" · ") : null);
        setLoading(false);
      }
    } catch (e) {
      if (!signal.aborted) {
        setErr(e instanceof Error ? e.message : String(e));
        setLoading(false);
      }
    }
  }, 20000);

  return (
    <div className="grid gap-3 md:grid-cols-2">
      <div className="rounded-xl border border-zinc-200/70 bg-white/60 p-3 dark:border-white/[0.07] dark:bg-zinc-950/40">
        <div className="font-medium text-2xs tracking-[0.2em] text-fg-subtle">
          A2A agents
        </div>
        <ul className="mt-2 space-y-1.5">
          {agents.map((a) => (
            <li
              key={a.agent_id}
              className="flex items-center justify-between rounded-md border border-zinc-200/60 px-2 py-1.5 text-xs dark:border-white/[0.06]"
            >
              <span>{a.display_name}</span>
              <span className="font-mono text-2xs text-fg-subtle">{a.status}</span>
            </li>
          ))}
          {agents.length === 0 && (
            <li className="text-xs text-fg-subtle">
              {loading ? "Loading agents…" : err ? "Could not load agents." : "No agents registered."}
            </li>
          )}
        </ul>
      </div>
      <div className="rounded-xl border border-zinc-200/70 bg-white/60 p-3 dark:border-white/[0.07] dark:bg-zinc-950/40">
        <div className="font-medium text-2xs tracking-[0.2em] text-fg-subtle">
          MCP tools
        </div>
        <ul className="mt-2 space-y-1.5">
          {tools.map((t) => (
            <li
              key={t.name}
              className="rounded-md border border-zinc-200/60 px-2 py-1.5 text-xs dark:border-white/[0.06]"
            >
              <div className="font-mono text-fg">{t.name}</div>
              {t.description && (
                <div className="mt-0.5 text-2xs text-fg-subtle">{t.description}</div>
              )}
            </li>
          ))}
          {tools.length === 0 && (
            <li className="text-xs text-fg-subtle">
              {loading ? "Loading MCP tools…" : err ? "Could not load MCP tools." : "No MCP tools exposed."}
            </li>
          )}
        </ul>
      </div>
      {err && (
        <p role="alert" className="col-span-full text-xs text-rose-600 dark:text-rose-300">
          {err}
        </p>
      )}
    </div>
  );
}
