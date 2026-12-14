import { RunLedger } from "./RunLedger";
import { OrchestratorLogo } from "./OrchestratorLogo";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { memo, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Columns2,
  FileText,
  GitBranch,
  Layers,
  ListChecks,
  Terminal,
  Wrench,
} from "lucide-react";

export type CliUsage = { input_tokens?: number; cached_input_tokens?: number; cache_creation_input_tokens?: number; output_tokens?: number };

function cliUsageText(usage?: CliUsage | null) {
  if (!usage) return "";
  const { input_tokens, cached_input_tokens, output_tokens } = usage;
  return [
    input_tokens != null ? `${input_tokens.toLocaleString()} input` : "",
    cached_input_tokens != null && input_tokens != null && cached_input_tokens <= input_tokens ? `${cached_input_tokens.toLocaleString()} cached input` : "",
    usage.cache_creation_input_tokens ? usage.cache_creation_input_tokens.toLocaleString() + " cache write" : "",
    output_tokens != null ? `${output_tokens.toLocaleString()} output` : "",
  ].filter(Boolean).join(" · ");
}

export type Division = {
  agent: string;
  short: string;
  color: string;
  task: string;
  status: "queued" | "waiting" | "running" | "done" | "failed";
  task_id?: string;
  role?: string;
  priority?: string;
  effort?: string;
  reported_tokens?: number | null;
  acceptance?: string[];
  independent_review?: boolean;
  assignment_reason?: string;
  active_agent?: string;
  wait_until?: number | null;
  wait_reason?: string | null;
  attempts?: {
    agent: string;
    account?: string | null;
    auth_source?: string | null;
    cli_usage?: CliUsage | null;
    started_at?: string;
    finished_at?: string;
    reported_tokens?: number | null;
    actions?: { command_count: number; read_commands: number; failed_commands: number; patch_count: number; checks: {command: string; exit_code: number | null}[] };
    prompt_chars?: number | null;
    routed_from?: string | null;
    file_check?: { changed_owned: string[]; other_metadata_changes: number };
    status: "running" | "done" | "failed" | "quota";
    model?: string;
    effort?: string;
    reason?: string;
    activity?: { label: string; timestamp: string }[] | null;
  }[];
  route?: {agent:string; model?:string; effort?:string};
  estimate?: number;
  budget?: number;
  isolated?: boolean;
  execution_id?: string;
  output?: string | null;
  error?: string | null;
  model?: string | null;
  parallel_group?: number;
  owns_files?: string[];
  reads_files?: string[];
  depends_on?: string[];
};

export type Msg = {
  id: string;
  role: "user" | "orchestrator";
  mode?: string;
  content: string;
  ts: string;
  thinking?: string[];
  divisions?: Division[];
  artifacts?: { name: string; kind: string }[];
  model?: string;
  provider_id?: string;
  reported_tokens?: number | null;
  effort?: string | null;
  rejected_planners?: { provider_id: string; reported_tokens?: number | null; cli_usage?: CliUsage | null }[];
  auto_decision?: {
    strategy: "single" | "team";
    method: "local" | "planner";
    reason: string;
    assignments: number;
    providers: string[];
  };
  plan_quality?: string;
  plan_quality_reason?: string;
  repo_url?: string;
  pending?: boolean;
  account?: string | null;
  auth_source?: string | null;
  cli_usage?: CliUsage | null;
};

export const INITIAL_MSGS: Msg[] = [];

const WORKER_NAMES: Record<string, string> = {
  claude: "Claude Code", codex: "Codex CLI", gemini: "Antigravity CLI",
};

const STARTERS = [
  {
    icon: Layers,
    title: "Plan a feature",
    prompt: "Draft an implementation plan with acceptance checks for the following feature. Do not edit files yet.\n\n",
  },
  {
    icon: Wrench,
    title: "Investigate a bug",
    prompt: "Investigate the current workspace errors, isolate root cause, and split the fix cleanly without file conflicts.",
  },
  {
    icon: Terminal,
    title: "Codebase audit",
    prompt: "Audit this repository for dead code, fragile error handling, and missing tests, and propose concrete improvements.",
  },
  {
    icon: GitBranch,
    title: "Review uncommitted diff",
    prompt: "Review our current git changes across the workspace, flag edge cases, and suggest improvements.",
  },
];

function StatusPill({ s }: { s: Division["status"] }) {
  const map: Record<Division["status"], string> = {
    queued: "border-zinc-200 bg-zinc-100 text-zinc-600 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-400",
    waiting: "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300",
    running: "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
    done: "border-zinc-300 bg-zinc-900 text-white dark:border-zinc-700 dark:bg-zinc-100 dark:text-zinc-900",
    failed: "border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300",
  };
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[9.5px] uppercase tracking-wider ${
        map[s] ?? map.queued
      }`}
    >
      {s === "done" && <CheckCircle2 className="h-2.5 w-2.5" />}
      {s}
    </span>
  );
}

function DivisionsPanel({
  divs,
  enabledAgentIds,
  onFocusAgent,
}: {
  divs: Division[];
  enabledAgentIds?: Set<string>;
  onFocusAgent?: (slug: string) => void;
}) {
  const [open, setOpen] = useState(true);
  return (
    <div className="overflow-hidden rounded-lg border border-zinc-200 bg-zinc-50/80 dark:border-zinc-800 dark:bg-[#111318]">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center justify-between px-3 py-2 text-left"
      >
        <div className="flex items-center gap-2">
          <Layers className="h-3.5 w-3.5 text-zinc-500" />
          <span className="text-[12px] font-medium text-zinc-900 dark:text-zinc-100">
            Team plan
          </span>
          <span className="font-mono text-[10px] text-zinc-500">
            {divs.some((d) => d.execution_id)
              ? divs.filter((d) => d.status === "done").length + "/" + divs.length + " complete"
              : "Preview"}
            {divs.some((d) => d.status === "failed") && (
              <span className="text-rose-600 dark:text-rose-400">
                {" · " + divs.filter((d) => d.status === "failed").length + " failed"}
              </span>
            )}
          </span>
        </div>
        <ChevronDown
          className={`h-3.5 w-3.5 text-zinc-400 transition ${open ? "rotate-180" : ""}`}
        />
      </button>
      {divs.some(d => d.execution_id) && <div className="mx-3 mb-2 flex gap-1" aria-hidden>
        {divs.map((d,i) => <span key={i} className={"h-1 flex-1 rounded-full " + ({
          done:"bg-teal-500", failed:"bg-rose-500", waiting:"bg-amber-500", running:"bg-violet-500 motion-safe:animate-pulse", queued:"bg-zinc-200 dark:bg-zinc-700",
        }[d.status])}/>)}
      </div>}
      {open && (
        <div className="space-y-1.5 border-t border-zinc-200 p-2.5 dark:border-zinc-800">
          {divs.map((d, i) => {
            const slug = d.active_agent ?? d.short.toLowerCase();
            const activeAttempt = d.attempts?.slice(-1)[0];
            const activity = activeAttempt?.activity?.slice(-3) ?? [];
            const disabled =
              enabledAgentIds != null &&
              enabledAgentIds.size > 0 &&
              !enabledAgentIds.has(slug) &&
              !Array.from(enabledAgentIds).some(
                (id) => slug.includes(id) || id.includes(slug),
              );
            return (
              <div
                key={d.execution_id ?? d.task_id ?? i}
                className={`flex items-start gap-2.5 rounded-md border px-2.5 py-2 transition ${
                  disabled
                    ? "border-zinc-200/60 bg-zinc-100/50 opacity-50 dark:border-zinc-800/50 dark:bg-zinc-900/30"
                    : "cursor-pointer border-zinc-200 bg-white hover:border-zinc-300 dark:border-zinc-800 dark:bg-[#161922] dark:hover:border-zinc-700"
                }`}
              >
                <span
                  className="mt-1.5 h-2 w-2 shrink-0 rounded-full"
                  style={{ background: d.color }}
                />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[12px] font-medium text-zinc-900 dark:text-zinc-100">
                      {WORKER_NAMES[slug] ?? d.agent}
                    </span>
                    {d.role && <span className="text-[10px] capitalize text-zinc-500">{d.task_id === "leader-review" ? "Final check" : d.role}</span>}
                    {d.priority === "critical" && (
                      <span className="rounded bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                        Critical
                      </span>
                    )}
                    {d.independent_review && <span className="text-[10px] text-zinc-500">Independent verification</span>}
                    {Boolean(d.depends_on?.length) && (
                      <span className="text-[10px] text-zinc-500">
                        After {d.depends_on?.join(", ")}
                      </span>
                    )}
                  </div>
                  <p className="mt-0.5 text-[11.5px] leading-snug text-zinc-600 dark:text-zinc-300">
                    {d.task_id === "leader-review" ? "Verify each result against the request and report any gaps." : d.task}
                  </p>
                  {d.task_id && (
                    <p className="mt-1 text-[10.5px] text-zinc-500">
                      {d.task_id}{d.effort ? " · " + d.effort : ""}
                      {d.assignment_reason ? " · " + d.assignment_reason : ""}
                    </p>
                  )}
                  {d.estimate && <p className="mt-1 break-words text-[11px] text-violet-700 dark:text-violet-300">
                    {d.route?.model && "Preferred "+d.route.model+" · "}~{d.estimate.toLocaleString()} tokens{d.isolated && " · Isolated copy"}
                  </p>}
                  {d.wait_reason && (
                    <p className="mt-1 text-[11.5px] text-amber-700 dark:text-amber-300">
                      {d.wait_reason}
                      {d.wait_until ? " Next check " + new Date(d.wait_until * 1000).toLocaleString() + "." : ""}
                    </p>
                  )}
                  {d.status === "running" && (
                    <div role="log" aria-label="Live agent activity" className="mt-2 space-y-1 border-l-2 border-emerald-500/50 pl-2 text-[11.5px] text-zinc-600 dark:text-zinc-300">
                      {activity.length ? activity.map((event) => (
                        <div key={event.timestamp}>
                          <time dateTime={event.timestamp} className="mr-2 tabular-nums text-zinc-500">
                            {new Date(event.timestamp).toLocaleTimeString()}
                          </time>
                          {event.label}
                        </div>
                      )) : <p>Preparing the worker</p>}
                    </div>
                  )}
                  {(Boolean(d.acceptance?.length) || Boolean(d.attempts?.length)) && (
                    <details className="mt-2 text-[11.5px] text-zinc-600 dark:text-zinc-300">
                      <summary className="cursor-pointer">Checks and attempts</summary>
                      {d.acceptance?.map((check) => <p key={check} className="mt-1">Check · {check}</p>)}
                      {d.attempts?.map((attempt, index) => (
                        <div key={index} className="mt-1">
                          <p>
                            {WORKER_NAMES[attempt.agent] ?? attempt.agent} · {attempt.model || "CLI default"} · {attempt.status === "quota" ? "quota reached" : attempt.status}
                            {attempt.routed_from && " · Routed from " + (WORKER_NAMES[attempt.routed_from] ?? attempt.routed_from)}
                            {attempt.prompt_chars ? " · " + attempt.prompt_chars.toLocaleString() + " prompt characters" : ""}
                            {attempt.effort ? " · Effort " + attempt.effort : ""}
                            {attempt.account && " · " + attempt.account}
                            {attempt.auth_source === "chatgpt" ? " · ChatGPT sign-in verified" : ""}
                            {cliUsageText(attempt.cli_usage) ? " · " + cliUsageText(attempt.cli_usage) : ""}
                            {attempt.reason ? " · " + attempt.reason : ""}
                          </p>
                          {attempt.actions && <div className="mt-1">
                            <p>{attempt.actions.command_count} commands · {attempt.actions.read_commands} simple reads · {attempt.actions.patch_count} file patches · {attempt.actions.failed_commands} command failures</p>
                            {attempt.actions.checks.map((check, i) => <p key={i} className="font-mono">{check.command} · exit {check.exit_code ?? "unknown"}</p>)}
                          </div>}
                          {attempt.file_check && <p>Changed files · {attempt.file_check.changed_owned.join(", ") || "None detected"} · {attempt.file_check.other_metadata_changes} other metadata changes</p>}
                          {attempt.status !== "running" && attempt.activity?.length ? (
                            <p className="mt-0.5 text-zinc-500">{attempt.activity.map((event) => event.label).join(" → ")}</p>
                          ) : null}
                        </div>
                      ))}
                    </details>
                  )}
                  {d.error && (
                    <p className="mt-1 whitespace-pre-wrap text-[11.5px] text-rose-600 dark:text-rose-300">
                      {d.error}
                    </p>
                  )}
                  {d.output && (
                    <details className="mt-2 text-[11.5px]" open={d.task_id === "leader-review" || d.status === "failed" || divs.length === 1}>
                      <summary className="cursor-pointer text-zinc-600 dark:text-zinc-300">
                        {d.task_id === "leader-review" ? (d.status === "done" ? "Final answer" : "Review blocked") : "Output"}{d.model ? " · " + d.model : ""}
                        {d.reported_tokens ? " · " + d.reported_tokens.toLocaleString() + " CLI tokens" : ""}
                      </summary>
                      <div className="mt-1 max-h-72 overflow-y-auto whitespace-pre-wrap break-words text-zinc-700 dark:text-zinc-300">
                        {d.output}
                      </div>
                    </details>
                  )}
                </div>
                {d.execution_id && <StatusPill s={d.status} />}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function ThinkingPanel({ items }: { items: string[] }) {
  const [open, setOpen] = useState(false);
  if (!items.length) return null;
  return (
    <div className="overflow-hidden rounded-lg border border-zinc-200 bg-white dark:border-zinc-800/80 dark:bg-[#0F1116]">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center justify-between px-3 py-1.5 text-left"
      >
        <span className="font-mono text-[10px] uppercase tracking-wider text-zinc-500">
          Planning details
        </span>
        <ChevronRight
          className={`h-3 w-3 text-zinc-400 transition ${open ? "rotate-90" : ""}`}
        />
      </button>
      {open && (
        <ol className="space-y-1 border-t border-zinc-200 px-3 py-2 font-mono text-[10.5px] text-zinc-500 dark:border-zinc-800 dark:text-zinc-400">
          {items.map((it, i) => (
            <li key={i} className="flex gap-2">
              <span className="tabular-nums text-zinc-400">
                {String(i + 1).padStart(2, "0")}
              </span>
              <span>{it}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

function ArtifactChip({ name }: { name: string }) {
  return (
    <span className="inline-flex items-center gap-1 rounded border border-zinc-200 bg-zinc-50 px-1.5 py-0.5 font-mono text-[10px] text-zinc-700 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300">
      <FileText className="h-2.5 w-2.5 text-zinc-400" />
      {name}
    </span>
  );
}

export function ChatView({
  msgs,
  loading = false,
  onSuggest,
  onOpenProcesses,
  onReviewOutputs,
  reviewing = false,
  enabledAgentIds,
  activeAgents = [],
  workspaceName,
  onFocusAgent,
}: {
  msgs: Msg[];
  loading?: boolean;
  onSuggest: (text: string) => void;
  onOpenProcesses: (divisions?: Division[]) => void;
  onReviewOutputs?: () => void;
  reviewing?: boolean;
  enabledAgentIds?: Set<string>;
  activeAgents?: { id: string; name: string }[];
  workspaceName?: string;
  onFocusAgent?: (slug: string) => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const followLatestRef = useRef(true);

  useEffect(() => {
    const el = scrollRef.current;
    if (el && followLatestRef.current) el.scrollTop = el.scrollHeight;
  }, [msgs]);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div
        ref={scrollRef}
        onScroll={(event) => {
          const el = event.currentTarget;
          followLatestRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 56;
        }}
        className="mx-auto w-full max-w-3xl flex-1 overflow-y-auto px-4 py-6 sm:px-6"
      >
        {loading ? (
          <p role="status" className="mt-4 text-sm text-zinc-500">Loading conversation…</p>
        ) : msgs.length === 0 ? (
          <div className="pt-[clamp(1rem,12vh,8rem)]">
            <div className="border-b border-zinc-200 pb-5 dark:border-zinc-800">
              <div className="mb-4 flex items-center gap-2 text-xs font-semibold text-violet-700 dark:text-violet-300"><OrchestratorLogo size={26} /> Project chat</div>
              <h1 className="break-words text-[clamp(1.55rem,3vw,2.35rem)] font-semibold tracking-tight text-zinc-950 dark:text-zinc-100">
                {workspaceName || "Workspace"}
              </h1>
              <p className="mt-2 max-w-lg text-sm leading-relaxed text-zinc-600 dark:text-zinc-400">
                Ask about this project, plan a change or give your team a task.
              </p>
              {activeAgents.length > 0 && (
                <p className="mt-3 text-xs text-violet-700 dark:text-violet-300">
                  {activeAgents.map((agent) => agent.name).join(" · ")}
                </p>
              )}
            </div>
            <div className="mt-5 flex flex-wrap gap-x-5 gap-y-2">
              {STARTERS.map((starter) => (
                <button key={starter.title} type="button"
                  onClick={() => onSuggest(starter.prompt)}
                  className="inline-flex items-center gap-1.5 py-1 text-xs font-medium text-zinc-600 hover:text-violet-800 focus-visible:outline-violet-500 dark:text-zinc-300 dark:hover:text-violet-200">
                  <starter.icon className="h-3.5 w-3.5" />
                  {starter.title}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="space-y-5">
            {msgs.map((m) => (
              <MessageBubble
                key={m.id}
                m={m}
                onOpenProcesses={onOpenProcesses}
                onReviewOutputs={onReviewOutputs}
                reviewing={reviewing}
                enabledAgentIds={enabledAgentIds}
                onFocusAgent={onFocusAgent}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

const MessageBubble = memo(function MessageBubble({
  m,
  onOpenProcesses,
  onReviewOutputs,
  reviewing,
  enabledAgentIds,
  onFocusAgent,
}: {
  m: Msg;
  onOpenProcesses: (divisions?: Division[]) => void;
  onReviewOutputs?: () => void;
  reviewing?: boolean;
  enabledAgentIds?: Set<string>;
  onFocusAgent?: (slug: string) => void;
}) {
  if (m.role === "user") {
    return (
      <div className="flex justify-end">
        <div className="max-w-[88%] rounded-xl border border-zinc-200 bg-zinc-900 px-3.5 py-2.5 text-[13.5px] leading-relaxed text-white dark:border-zinc-700 dark:bg-zinc-100 dark:text-zinc-900">
          <div className="whitespace-pre-wrap">{m.content}</div>
          <div className="mt-1 text-right font-mono text-[9.5px] opacity-60">{m.ts}</div>
        </div>
      </div>
    );
  }

  return (
    <div className="min-w-0 py-2 [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center justify-between gap-2 pb-0.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[12px] font-semibold text-zinc-900 dark:text-zinc-100">
            {m.mode==="plan" ? "Plan · No changes" : m.divisions?.length && m.provider_id ? "Team lead" : "Orchestrator"}
          </span>
          {m.pending && <span className="inline-flex items-center gap-1.5 text-[11px] text-indigo-600 dark:text-indigo-300">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-current" /> Working
          </span>}
          {m.provider_id && (
            <span className="rounded border border-zinc-200 bg-zinc-50 px-1.5 py-0.5 font-mono text-[9.5px] text-zinc-600 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-400">
              {({ "claude-cli": "Claude Code", "codex-cli": "Codex CLI", "gemini-cli": "Antigravity CLI" } as Record<string, string>)[m.provider_id] ?? m.provider_id}
              {m.model && m.model !== "CLI default" ? " · " + m.model : ""}
              {m.effort ? " · Effort " + m.effort : ""}
              {m.account && " · " + m.account}
              {m.reported_tokens ? " · " + m.reported_tokens.toLocaleString() + " CLI tokens" : ""}
            </span>
          )}
          {m.model === "local-reply" && <span className="text-[10px] text-zinc-500">Local reply</span>}
          {m.model === "direct-mention" && <span className="text-[10px] text-zinc-500">Direct assignment</span>}
          {m.auto_decision && (
            <span className="text-[11px] font-medium text-violet-700 dark:text-violet-300">
              Auto · {m.auto_decision.strategy === "single" ? "Single worker" : "Team"}
            </span>
          )}
          {!m.auto_decision && m.model === "local-dispatch" && <span className="text-[10px] text-zinc-500">Workspace routing</span>}
          {m.plan_quality === "degraded" && (
            <span className="inline-flex items-center gap-1 rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[9.5px] text-amber-700 dark:text-amber-300">
              <AlertTriangle className="h-2.5 w-2.5" />
              Fallback ({m.plan_quality_reason || "local router"})
            </span>
          )}
        </div>
        <span className="font-mono text-[10px] tabular-nums text-zinc-400">{m.ts}</span>
      </div>

      <div role={m.pending ? "status" : undefined} className="mt-2 text-[14px] leading-6 text-zinc-800 dark:text-zinc-200">
        {m.pending ? <span className="whitespace-pre-wrap">{m.content}</span> : <div className="space-y-3 [&_h1]:text-lg [&_h2]:text-base [&_h1]:font-semibold [&_h2]:font-semibold [&_h3]:font-semibold [&_ul]:list-disc [&_ol]:list-decimal [&_ul]:pl-5 [&_ol]:pl-5 [&_code]:rounded [&_code]:bg-zinc-500/10 [&_code]:px-1 [&_code]:text-[0.92em] [&_pre]:overflow-auto [&_pre]:rounded-lg [&_pre]:bg-zinc-950 [&_pre]:p-3 [&_pre]:text-zinc-100 [&_pre_code]:bg-transparent [&_blockquote]:border-l-2 [&_blockquote]:border-violet-400 [&_blockquote]:pl-3 [&_td]:border [&_td]:border-zinc-500/25 [&_td]:p-2 [&_th]:border [&_th]:border-zinc-500/25 [&_th]:p-2">
          <Markdown remarkPlugins={[remarkGfm]} components={{
            a:({href,children})=>href && /^https?:\/\//i.test(href) ? <a href={href} target="_blank" rel="noopener noreferrer" className="text-violet-700 underline dark:text-violet-300">{children}</a> : <span>{children}</span>,
            img:({alt})=><span>{alt}</span>,
            table:({children})=><div className="overflow-auto"><table>{children}</table></div>,
          }}>{m.content}</Markdown>
        </div>}
      </div>
      {m.auto_decision && (
        <details className="mt-2 text-xs text-zinc-600 dark:text-zinc-400">
          <summary className="cursor-pointer">Why this route?</summary>
          <p className="mt-1 leading-5">{m.auto_decision.reason}</p>
          <p className="mt-1">{m.auto_decision.method === "local" ? "Local decision · no planner call" : "Model-assisted decision"}</p>
        </details>
      )}
      {m.repo_url && /^https:\/\/github\.com\/[\w-]+\/[\w.-]+$/.test(m.repo_url) && (
        <a href={m.repo_url} target="_blank" rel="noopener noreferrer"
          className="mt-2 inline-flex text-[13px] font-medium text-blue-700 underline underline-offset-4 dark:text-blue-300">
          {m.repo_url.slice("https://".length)}
        </a>
      )}
      {m.auth_source === "chatgpt" && (
        <p className="mt-2 text-[11px] text-zinc-500 dark:text-zinc-400">
          ChatGPT sign-in verified{cliUsageText(m.cli_usage) ? " · " + cliUsageText(m.cli_usage) : ""}
        </p>
      )}

      <div className="mt-3 space-y-2.5">
        {m.thinking && m.thinking.length > 0 && m.plan_quality === "degraded" && <ThinkingPanel items={m.thinking} />}
        {(m.divisions?.some(d => d.execution_id) || !!m.rejected_planners?.length) && <RunLedger message={m}/>}
        {m.divisions && m.divisions.length > 0 && (
          <>
          <DivisionsPanel
            divs={m.divisions}
            enabledAgentIds={enabledAgentIds}
            onFocusAgent={onFocusAgent}
          />
          </>
        )}

        {m.artifacts && m.artifacts.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-mono text-[10px] text-zinc-500">Artifacts:</span>
            {m.artifacts.map((a) => (
              <ArtifactChip key={a.name} name={a.name} />
            ))}
          </div>
        )}

        {m.divisions && m.divisions.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 pt-1">
            <button
              type="button"
              onClick={() => onOpenProcesses(m.divisions)}
              className="inline-flex items-center gap-1.5 rounded-md border border-zinc-200 bg-zinc-50 px-2.5 py-1 text-[11px] font-medium text-zinc-700 transition hover:bg-zinc-100 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800"
            >
              <Columns2 className="h-3 w-3" />
              Focus Panels
            </button>
            {onReviewOutputs && !m.divisions.some(d => d.task_id === "leader-review") && m.divisions.some((d) => d.execution_id && (d.status === "done" || d.status === "failed")) && (
              <button
                type="button"
                onClick={onReviewOutputs}
                disabled={reviewing}
                className="inline-flex items-center gap-1.5 rounded-md border border-zinc-900 bg-zinc-900 px-2.5 py-1 text-[11px] font-medium text-white transition hover:bg-zinc-800 disabled:opacity-50 dark:border-zinc-100 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
              >
                <ListChecks className="h-3 w-3" />
                {reviewing ? "Reviewing…" : "Review & Synthesize"}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
});
