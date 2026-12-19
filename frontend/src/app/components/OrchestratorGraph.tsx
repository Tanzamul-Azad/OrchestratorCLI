import { useEffect, useMemo, useState } from "react";
import { motion, AnimatePresence } from "motion/react";
import { Activity, Info, Pause, Play, Send } from "lucide-react";
import { OrchestratorLogo } from "./OrchestratorLogo";
import { apiFetch } from "../lib/api";
import { parseApiError } from "../lib/apiErrors";
import { notifySessionsChanged } from "../lib/sessionsBus";
import { usePolling } from "../lib/usePolling";

type Route = {
  id: string;
  task: string;
  target: string;
  short: string;
  color: string;
  type: string;
};

type AgentNode = {
  id: string;
  short: string;
  name: string;
  status: string;
  parallelGroup: number;
  task: string;
  dependsOn: string[];
  ownsFiles: string[];
  readsFiles: string[];
  color: string;
};

type SessionRunRow = {
  execution_id?: string;
  agent?: string;
  status?: string;
  message_id?: number;
  output?: string | null;
  error?: string | null;
  model?: string | null;
  wait_reason?: string | null;
  task?: string | null;
  task_id?: string | null;
  parallel_group?: number;
  depends_on?: string[];
  owns_files?: string[];
  reads_files?: string[];
  attempts?: {
    agent?: string;
    model?: string;
    status?: string;
    reason?: string;
    file_check?: { changed_owned?: string[] };
  }[];
};

const AGENT_NAMES: Record<string, string> = {
  claude: "Claude Code",
  "claude-code": "Claude Code",
  gemini: "Antigravity CLI",
  "gemini-cli": "Antigravity CLI",
  codex: "Codex CLI",
  "codex-cli": "Codex CLI",
  copilot: "Copilot CLI",
  "copilot-cli": "Copilot CLI",
  deepseek: "DeepSeek",
  kimi: "Kimi Code",
  cline: "Cline CLI",
  grok: "Grok",
};

const AGENT_COLORS: Record<string, string> = {
  "claude": "#f59e0b",
  "claude-code": "#f59e0b",
  "gemini": "#6366f1",
  "gemini-cli": "#6366f1",
  "codex": "#10b981",
  "codex-cli": "#10b981",
  "copilot": "#71717a",
  "copilot-cli": "#71717a",
  "deepseek": "#a855f7",
  "cline": "#06b6d4",
  "grok": "#ef4444",
};

const ROUTE_COLORS = ["#6366f1", "#f59e0b", "#10b981", "#a855f7", "#64748b", "#ec4899"];

function mapApiRoute(row: Record<string, unknown>, index: number): Route {
  const provider = String(row.provider_name ?? "agent");
  const short = provider.split(/\s+/)[0] ?? provider;
  const reason = String(row.routing_reason ?? row.routing_strategy ?? "route");
  return {
    id: String(row.id ?? index),
    task: reason,
    target: provider,
    short,
    color: ROUTE_COLORS[index % ROUTE_COLORS.length],
    type: String(row.routing_strategy ?? "task").slice(0, 8),
  };
}

function afterColon(text: string): string {
  const idx = text.indexOf(":");
  return idx >= 0 ? text.slice(idx + 1).trim() : "";
}

export function parseDivisionsMd(text: string): AgentNode[] {
  const lines = text.split("\n");
  const agents: AgentNode[] = [];
  let current: Partial<AgentNode> | null = null;

  for (let line of lines) {
    line = line.trim();
    if (line.startsWith("## ")) {
      if (current && current.id) {
        agents.push(current as AgentNode);
      }
      const name = line.substring(3).trim();
      current = {
        name,
        short: name.substring(0, 3).toUpperCase(),
        dependsOn: [],
        ownsFiles: [],
        readsFiles: [],
        parallelGroup: 0,
        status: "queued",
        task: "",
        color: AGENT_COLORS[name.toLowerCase()] || "#6366f1",
      };
    } else if (current && line.startsWith("- ")) {
      const rest = line.substring(2).trim();
      if (rest.startsWith("**Agent ID**:")) {
        const m = rest.match(/`([^`]+)`/);
        if (m) {
          current.id = m[1];
          current.short = m[1].substring(0, 3).toUpperCase();
          current.color = AGENT_COLORS[m[1]] || current.color;
        }
      } else if (rest.startsWith("**Status**:")) {
        current.status = afterColon(rest);
      } else if (rest.startsWith("**Parallel group**:")) {
        current.parallelGroup = parseInt(afterColon(rest), 10) || 0;
      } else if (rest.startsWith("**Assignment**:")) {
        current.task = afterColon(rest);
      } else if (rest.startsWith("**Depends on**:")) {
        current.dependsOn = afterColon(rest)
          .split(",")
          .map((x) => x.trim())
          .filter(Boolean);
      } else if (rest.startsWith("**Owns files**:")) {
        const items = rest.match(/`([^`]+)`/g) || [];
        current.ownsFiles = items.map((x) => x.replace(/`/g, ""));
      } else if (rest.startsWith("**Reads files**:")) {
        const items = rest.match(/`([^`]+)`/g) || [];
        current.readsFiles = items.map((x) => x.replace(/`/g, ""));
      }
    }
  }
  if (current && current.id) {
    agents.push(current as AgentNode);
  }
  return agents;
}

export function mapRunsToAgentNodes(rows: SessionRunRow[]): AgentNode[] {
  // Task IDs and group numbers are local to a single plan. Prior messages
  // can reuse both, so display only the latest plan and resolve its edges.
  const latest = rows[rows.length - 1]?.message_id;
  const recent = rows.filter((row) => row.message_id === latest);
  const taskIds = new Map<string, string>();
  for (const row of recent) {
    const key = row.task_id || row.agent;
    if (key && row.execution_id) taskIds.set(key, row.execution_id);
  }
  return recent.map((row, idx) => {
    const slug = String(row.agent || "agent").toLowerCase();
    const id = String(row.execution_id || `${slug}-${idx}`);
    const group = typeof row.parallel_group === "number" ? row.parallel_group : 0;
    const lastAttempt = row.attempts?.[row.attempts.length - 1];
    const ownedFromAttempt = lastAttempt?.file_check?.changed_owned;
    const ownsFiles = Array.isArray(row.owns_files)
      ? row.owns_files
      : Array.isArray(ownedFromAttempt)
      ? ownedFromAttempt
      : [];
    const readsFiles = Array.isArray(row.reads_files) ? row.reads_files : [];
    const dependsOn = Array.isArray(row.depends_on)
      ? row.depends_on.map((key) => taskIds.get(key) ?? key)
      : [];
    const task =
      row.task ||
      row.wait_reason ||
      row.error ||
      (row.model ? `Model: ${row.model}` : "") ||
      (row.output ? row.output.replace(/\s+/g, " ").trim().slice(0, 140) : "Assigned task");

    return {
      id,
      short: slug.substring(0, 3).toUpperCase(),
      name: AGENT_NAMES[slug] || row.agent || "Agent",
      status: String(row.status || "queued"),
      parallelGroup: group,
      task,
      dependsOn,
      ownsFiles,
      readsFiles,
      color: AGENT_COLORS[slug] || "#6366f1",
    };
  });
}

export function OrchestratorGraph({ activeSessionId, onDispatched, dispatchDisabled }: {
  activeSessionId?: number | null;
  onDispatched?: (sessionId: number) => void;
  dispatchDisabled?: boolean;
}) {
  const [routes, setRoutes] = useState<Route[]>([]);
  const [active, setActive] = useState(0);
  const [running, setRunning] = useState(true);
  const [routeLogs, setRouteLogs] = useState<string[]>([]);
  const [dispatchLogs, setDispatchLogs] = useState<string[]>([]);
  const [runsNonce, setRunsNonce] = useState(0);
  const [dispatching, setDispatching] = useState(false);
  const [prompt, setPrompt] = useState("");

  const logs = useMemo(() => {
    const combined = [...dispatchLogs, ...routeLogs];
    return combined.slice(0, 30);
  }, [dispatchLogs, routeLogs]);

  // Actual plan state hydrated from session runs
  const [agents, setAgents] = useState<AgentNode[]>([]);
  const [hasPlan, setHasPlan] = useState(false);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const hoveredAgent = agents.find((agent) => agent.id === hoveredId);

  useEffect(() => {
    setHoveredId(null);
    setAgents([]);
    setHasPlan(false);
    setRoutes([]);
    setRouteLogs([]);
    setActive(0);
  }, [activeSessionId]);

  usePolling(
    async (signal) => {
      if (activeSessionId == null) return;
      try {
        const res = await apiFetch(
          `/orchestrator/sessions/${activeSessionId}/runs`,
          { cache: "no-store", signal },
        );
        if (!res.ok) {
          if (!signal.aborted) {
            setAgents([]);
            setHasPlan(false);
          }
          return;
        }
        const data = (await res.json()) as unknown;
        if (signal.aborted) return;
        const rows = Array.isArray(data) ? (data as SessionRunRow[]) : [];
        const mapped = mapRunsToAgentNodes(rows);
        if (mapped.length > 0) {
          setAgents(mapped);
          setHasPlan(true);
        } else {
          setAgents([]);
          setHasPlan(false);
        }
      } catch {
        if (!signal.aborted) {
          setHasPlan(false);
        }
      }
    },
    5000,
    activeSessionId != null,
    `${activeSessionId ?? "none"}-${runsNonce}`,
  );

  usePolling(async (signal) => {
    try {
      const res = await apiFetch(`/analytics/routes?limit=12&session_id=${activeSessionId}`, {
        cache: "no-store",
        signal,
      });
      if (!res.ok) return;
      const data = await res.json();
      const rows = Array.isArray(data.routes) ? data.routes : [];
      if (signal.aborted) return;
      setActive((index) => index < rows.length ? index : 0);
      if (rows.length === 0) {
        setRoutes([]);
        setRouteLogs([]);
        return;
      }
      setRoutes(rows.map((row: Record<string, unknown>, i: number) => mapApiRoute(row, i)));
      setRouteLogs(
        rows.slice(0, 8).map((row: Record<string, unknown>) => {
          const ts = String(row.created_at ?? "").slice(11, 19) || "00:00:00";
          return `[${ts}] route → ${row.provider_name} (${row.routing_strategy})`;
        }),
      );
    } catch {
      if (!signal.aborted) {
        setRoutes([]);
      }
    }
  }, 20000, activeSessionId != null, `${activeSessionId}-${runsNonce}`);

  // Cycle the highlighted route for visual context. Log lines only come from
  // real routing history above — the cycler no longer fabricates dispatch logs.
  useEffect(() => {
    if (!running || routes.length === 0) return;
    const id = setInterval(() => {
      if (document.hidden) return;
      setActive((a) => (a + 1) % routes.length);
    }, 3000);
    return () => clearInterval(id);
  }, [running, routes.length]);

  // Compute layout coordinates for actual plan graph
  let width = 420;
  let height = 320;
  const coords: Record<string, { x: number; y: number }> = {};
  
  if (hasPlan) {
    const groups: Record<number, AgentNode[]> = {};
    for (const a of agents) {
      if (!groups[a.parallelGroup]) groups[a.parallelGroup] = [];
      groups[a.parallelGroup].push(a);
    }
    
    const sortedGroups = Object.keys(groups).map(Number).sort((a, b) => a - b);
    const numGroups = sortedGroups.length;
    width = Math.max(width, Math.max(...Object.values(groups).map((group) => group.length)) * 100 + 20);
    height = Math.max(height, numGroups * 70 + 50);
    
    sortedGroups.forEach((groupVal, yIdx) => {
      const groupAgents = groups[groupVal];
      const n = groupAgents.length;
      const y = numGroups > 1 
        ? 60 + yIdx * ((height - 120) / (numGroups - 1)) 
        : height / 2;
        
      groupAgents.forEach((a, xIdx) => {
        const x = n > 1 
          ? 60 + xIdx * ((width - 120) / (n - 1)) 
          : width / 2;
        coords[a.id] = { x, y };
      });
    });
  }

  return (
    <div className="flex h-[640px] @3xl:h-[440px] flex-col overflow-hidden rounded-xl border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-[#111318]">
      <div className="flex items-center justify-between border-b border-zinc-200 px-4 py-2.5 dark:border-zinc-800">
        <div className="flex items-center gap-2">
          <OrchestratorLogo size={24} />
          <div className="leading-tight">
            <div className="text-ui font-medium text-fg">
              {hasPlan ? "Latest plan" : "Orchestrator routing"}
            </div>
            <div className="font-mono text-2xs text-fg-subtle">
              {hasPlan
                ? "task dependencies & parallel groups"
                : routes.length > 0
                ? "live · /api/analytics/routes"
                : "no routing history yet"}
            </div>
          </div>
          <span className="ml-2 inline-flex items-center gap-1 rounded border border-zinc-200 bg-zinc-50 px-1.5 py-0.5 font-mono text-2xs text-zinc-600 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300">
            <Activity className="h-2.5 w-2.5" />
            {hasPlan ? `${agents.length} tasks` : routes.length > 0 ? "History" : "Idle"}
          </span>
        </div>
        {!hasPlan && (
          <div className="flex items-center gap-1">
            <button
              onClick={() => setRunning((r) => !r)}
              className="flex items-center gap-1 rounded-md border border-zinc-200/70 bg-white px-2 py-1 text-2xs text-zinc-700 hover:bg-zinc-50 dark:border-white/[0.07] dark:bg-white/[0.02] dark:text-zinc-300 dark:hover:bg-white/[0.06]"
            >
              {running ? <Pause className="h-2.5 w-2.5" /> : <Play className="h-2.5 w-2.5" />}
              {running ? "Pause" : "Resume"}
            </button>
          </div>
        )}
      </div>

      <div className="grid min-h-0 flex-1 grid-rows-[340px_minmax(0,1fr)] gap-3 p-3 @3xl:grid-cols-[1.05fr_1fr] @3xl:grid-rows-1">
        <div className="flex min-h-[320px] min-w-0 flex-col rounded-lg border border-line bg-surface-sunken">
          <div className="min-h-0 flex-1 overflow-auto">
          <svg viewBox={`0 0 ${width} ${height}`} className="h-full w-full" style={{ minWidth: width * .78, minHeight: height * .78 }}>
            <defs>
              <marker 
                id="arrow" 
                viewBox="0 0 10 10" 
                refX="22" 
                refY="5" 
                markerWidth="6" 
                markerHeight="6" 
                orient="auto-start-reverse"
              >
                <path d="M 0 1.5 L 10 5 L 0 8.5 z" fill="#8b5cf6" />
              </marker>
            </defs>

            {hasPlan ? (
              <>
                {/* Connection lines (edges) */}
                {agents.map((a) =>
                  a.dependsOn.map((depId) => {
                    const start = coords[depId];
                    const end = coords[a.id];
                    if (!start || !end) return null;
                    return (
                      <line
                        key={`${depId}-${a.id}`}
                        x1={start.x}
                        y1={start.y}
                        x2={end.x}
                        y2={end.y}
                        stroke="#8b5cf6"
                        strokeWidth={1.8}
                        strokeDasharray="4 4"
                        markerEnd="url(#arrow)"
                        opacity={0.7}
                      />
                    );
                  })
                )}

                {/* Nodes */}
                {agents.map((a) => {
                  const pos = coords[a.id];
                  if (!pos) return null;
                  const isRunning = a.status === "running";
                  const isDone = a.status === "done";
                  const isFailed = a.status === "failed";
                  const isWaiting = a.status === "waiting";
                  const nodeFill = isDone
                    ? "#10b981"
                    : isFailed
                    ? "#ef4444"
                    : isWaiting
                    ? "#f59e0b"
                    : isRunning
                    ? a.color
                    : "#27272a";

                  return (
                    <g
                      key={a.id}
                      className="cursor-pointer"
                      tabIndex={0}
                      aria-label={`${a.name}, ${a.status}, ${a.task}`}
                      onFocus={() => setHoveredId(a.id)}
                      onBlur={() => setHoveredId(null)}
                      onMouseEnter={() => setHoveredId(a.id)}
                      onMouseLeave={() => setHoveredId(null)}
                    >
                      {isRunning && (
                        <circle
                          cx={pos.x}
                          cy={pos.y}
                          r={20}
                          fill="none"
                          stroke={a.color}
                          strokeWidth={1.5}
                          className="animate-ping"
                          style={{ transformBox: "fill-box", transformOrigin: "center" }}
                          opacity={0.4}
                        />
                      )}
                      <circle
                        cx={pos.x}
                        cy={pos.y}
                        r={14}
                        fill={nodeFill}
                        stroke={a.color}
                        strokeWidth={2}
                      />
                      <text
                        x={pos.x}
                        y={pos.y + 4}
                        textAnchor="middle"
                        fill="#ffffff"
                        fontSize="8.5"
                        fontWeight="700"
                        fontFamily="var(--font-mono)"
                      >
                        {a.short}
                      </text>
                      {/* Name Label */}
                      <text
                        x={pos.x}
                        y={pos.y - 20}
                        textAnchor="middle"
                        fontSize="9.5"
                        fontWeight="600"
                        fontFamily="var(--font-sans)"
                        className="fill-zinc-800 dark:fill-zinc-200"
                      >
                        {a.name}
                      </text>
                      {/* Status Label */}
                      <text
                        x={pos.x}
                        y={pos.y + 28}
                        textAnchor="middle"
                        fontSize="8"
                        fontFamily="var(--font-mono)"
                        className="fill-fg-subtle font-mono"
                      >
                        {a.status.toUpperCase()}
                      </text>
                    </g>
                  );
                })}
              </>
            ) : (
              <>
                {/* Routing history for the selected chat */}
                {routes.map((r, i) => {
                  const angle = (i / routes.length) * Math.PI * 2 - Math.PI / 2;
                  const x = 210 + Math.cos(angle) * 150;
                  const y = 160 + Math.sin(angle) * 110;
                  const isActive = i === active;
                  return (
                    <g key={r.id}>
                      <line
                        x1={210}
                        y1={160}
                        x2={x}
                        y2={y}
                        stroke={isActive ? r.color : "currentColor"}
                        strokeOpacity={isActive ? 0.9 : 0.15}
                        strokeWidth={isActive ? 1.8 : 1}
                        strokeDasharray={isActive ? "0" : "4 5"}
                        className="text-zinc-300 dark:text-zinc-700"
                      />
                      {isActive && (
                        <motion.circle
                          r={4}
                          fill={r.color}
                          initial={{ cx: 210, cy: 160 }}
                          animate={{ cx: x, cy: y }}
                          transition={{ duration: 1.6, ease: "easeOut" }}
                        />
                      )}
                      <circle
                        cx={x}
                        cy={y}
                        r={26}
                        fill="currentColor"
                        className="fill-white dark:fill-zinc-950"
                        stroke={isActive ? r.color : "currentColor"}
                        strokeOpacity={isActive ? 1 : 0.18}
                        strokeWidth={isActive ? 1.8 : 1.2}
                      />
                      <text
                        x={x}
                        y={y - 2}
                        textAnchor="middle"
                        dominantBaseline="middle"
                        fill={isActive ? r.color : "currentColor"}
                        fontSize="9"
                        fontFamily="var(--font-mono)"
                        fontWeight="600"
                        className={isActive ? "" : "fill-fg-subtle"}
                        style={{ textTransform: "uppercase", letterSpacing: "0.08em" }}
                      >
                        {r.type}
                      </text>
                      <text
                        x={x}
                        y={y + 9}
                        textAnchor="middle"
                        fill={isActive ? r.color : "currentColor"}
                        fillOpacity={isActive ? 0.8 : 0.55}
                        fontSize="7.5"
                        fontFamily="var(--font-mono)"
                        className={isActive ? "" : "fill-fg-subtle"}
                      >
                        {r.short}
                      </text>
                    </g>
                  );
                })}

                <circle
                  cx={210}
                  cy={160}
                  r={32}
                  className="fill-white stroke-violet-300 dark:fill-zinc-950 dark:stroke-violet-400/50"
                  strokeWidth={1.5}
                />
                <text
                  x={210}
                  y={154}
                  textAnchor="middle"
                  fontSize="10"
                  fontFamily="var(--font-sans)"
                  fontWeight="600"
                  className="fill-zinc-900 dark:fill-white"
                >
                  Orchestrator
                </text>
                <text
                  x={210}
                  y={167}
                  textAnchor="middle"
                  fontSize="8"
                  fontFamily="var(--font-mono)"
                  className="fill-violet-600 dark:fill-violet-300"
                >
                  router
                </text>
              </>
            )}
          </svg>
          </div>

          {/* Details tooltip panel */}
          <div className="mx-3 mb-2 rounded-md border border-line bg-surface-raised px-3 py-2">
            {hasPlan ? (
              <div className="font-mono text-2xs">
                {hoveredAgent ? (
                  <div className="space-y-1">
                    <div className="flex items-center gap-1.5 font-bold">
                      <span style={{ color: hoveredAgent.color }}>{hoveredAgent.name}</span>
                      <span className="text-2xs uppercase border px-1 rounded dark:border-white/10">{hoveredAgent.status}</span>
                      <span className="text-fg-subtle">Group {hoveredAgent.parallelGroup}</span>
                    </div>
                    <div className="text-fg-muted truncate">{hoveredAgent.task}</div>
                    {hoveredAgent.ownsFiles.length > 0 && (
                      <div className="text-2xs text-fg-subtle truncate">
                        Owns: {hoveredAgent.ownsFiles.join(", ")}
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="text-fg-subtle flex items-center gap-1">
                    <Info className="h-3 w-3 text-fg-subtle" />
                    Hover or focus an agent to see its task and files.
                  </div>
                )}
              </div>
            ) : routes.length > 0 ? (
              <AnimatePresence mode="wait">
                <motion.div
                  key={active}
                  initial={{ opacity: 0, y: 4 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -4 }}
                  className="flex items-center justify-between gap-2 font-mono text-2xs"
                >
                  <div className="flex min-w-0 items-center gap-1.5">
                    <Activity className="h-3 w-3 shrink-0 text-fg-subtle" />
                    <span className="truncate text-fg-muted">
                      {routes[active]?.task}
                    </span>
                    <span className="text-fg-subtle">→</span>
                    <span style={{ color: routes[active]?.color }} className="font-semibold">
                      {routes[active]?.target}
                    </span>
                  </div>
                  <span className="shrink-0 rounded border border-zinc-200 px-1.5 py-0.5 text-2xs text-fg-subtle dark:border-zinc-800">
                    route
                  </span>
                </motion.div>
              </AnimatePresence>
            ) : (
              <div className="font-mono text-2xs text-fg-subtle">
                No routing events yet. Send a prompt in Chat or dispatch a task below.
              </div>
            )}
          </div>
        </div>

        <div className="flex min-h-0 min-w-0 flex-col rounded-lg border border-zinc-200/70 bg-zinc-50/50 dark:border-white/[0.06] dark:bg-black/40">
          <div className="flex items-center justify-between border-b border-zinc-200/70 px-3 py-2 dark:border-white/[0.04]">
            <span className="font-medium text-2xs tracking-[0.2em] text-fg-subtle">
              orchestrator.log
            </span>
            <span className="font-mono text-2xs text-fg-subtle">{logs.length} events</span>
          </div>
          <div className="flex-1 overflow-y-auto px-3 py-2 font-mono text-2xs leading-[1.65]">
            {!logs.length && <div className="text-fg-subtle">Waiting for routing events…</div>}
            {logs.map((l, i) => (
              <div
                key={i}
                className={i === 0 ? "text-fg" : "text-fg-subtle"}
                style={{ opacity: Math.max(0.35, 1 - i * 0.045) }}
              >
                {l}
              </div>
            ))}
          </div>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const v = prompt.trim();
              if (!v || dispatching || dispatchDisabled) return;
              setDispatching(true);
              const ts = new Date().toISOString().slice(11, 19);
              setDispatchLogs((p) =>
                [`[${ts}] Sending task…`, ...p].slice(0, 22),
              );
              void apiFetch("/orchestrator/dispatch", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                timeoutMs: 120_000,
                body: JSON.stringify({
                  task: v,
                  session_id: activeSessionId ?? undefined,
                }),
              })
                .then(async (res) => {
                  if (!res.ok) throw new Error(await parseApiError(res));
                  const result = await res.json();
                  const ts2 = new Date().toISOString().slice(11, 19);
                  setDispatchLogs((p) =>
                    [
                      `[${ts2}] Task dispatched`,
                      ...p,
                    ].slice(0, 22),
                  );
                  setPrompt("");
                  notifySessionsChanged();
                  setRunsNonce((n) => n + 1);
                  if (typeof result.session_id === "number") onDispatched?.(result.session_id);
                })
                .catch((err) => {
                  const ts2 = new Date().toISOString().slice(11, 19);
                  const msg = err instanceof Error ? err.message : String(err);
                  setDispatchLogs((p) =>
                    [`[${ts2}] dispatch error: ${msg}`, ...p].slice(0, 22),
                  );
                })
                .finally(() => setDispatching(false));
            }}
            className="flex items-center gap-1.5 border-t border-zinc-200/70 bg-white/60 p-2 dark:border-white/[0.04] dark:bg-black/30"
          >
            <span className="font-mono text-xs text-violet-500">›</span>
            <input
              name="prompt"
              aria-label="Task to dispatch"
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              disabled={dispatching || dispatchDisabled}
              placeholder={dispatching ? "Dispatching…" : "Dispatch a task…"}
              className="min-w-0 flex-1 bg-transparent font-mono text-xs text-zinc-800 outline-none placeholder:text-fg-subtle dark:text-zinc-200"
            />
            <button aria-label="Dispatch task" disabled={!prompt.trim() || dispatching || dispatchDisabled} className="rounded-md bg-violet-600 p-1 text-white hover:bg-violet-700 disabled:opacity-50">
              <Send className="h-3 w-3" />
            </button>
          </form>
        </div>
      </div>
    </div>
  );
}
