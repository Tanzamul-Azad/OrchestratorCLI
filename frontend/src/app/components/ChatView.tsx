import { RunLedger } from "./RunLedger";
import { OrchestratorLogo } from "./OrchestratorLogo";
import { apiPath } from "../lib/api";
import { isolationLabel } from "../lib/isolation";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { memo, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  Circle,
  LoaderCircle,
  PauseCircle,
  SquareCheck,
  XCircle,
  ChevronRight,
  Columns2,
  FileText,
  GitBranch,
  Layers,
  ListChecks,
  Square,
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
    file_check?: { changed_owned: string[]; other_metadata_changes?: number };
    status: "running" | "done" | "failed" | "quota";
    model?: string;
    effort?: string;
    reason?: string;
    activity?: { label: string; timestamp: string }[] | null;
    steps?: { text: string; status: string }[] | null;
  }[];
  route?: {agent:string; model?:string; effort?:string};
  estimate?: number;
  budget?: number;
  isolated?: boolean;
  isolation?: string | null;
  execution_id?: string;
  output?: string | null;
  live_output?: string | null;
  pending_question?: {
    question: string;
    options?: string[];
    summary?: string;
  } | null;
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
    strategy: "ask" | "single" | "team";
    method: "local" | "planner";
    reason: string;
    assignments: number;
    providers: string[];
  };
  plan_quality?: string;
  plan_quality_reason?: string;
  repo_url?: string;
  pending?: boolean;
  resumed?: boolean;
  attachments?: { filename: string; is_image?: boolean; context_file_id?: number | null }[];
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

const FILE_CODE_RE = /^(?:(?!\.{1,2}\/|\.git\/)[\w.-]+\/)+(?:[\w.-]+\.[a-zA-Z0-9]{1,8})$|^(?:Dockerfile|[\w.-]+\.(?:py|[cm]?[jt]sx?|html|css|md|json|toml|ya?ml|txt|rs|go|mod|java|vue|svelte|cpp|c))$/i;

function MarkdownBody({
  text,
  onOpenFile,
}: {
  text: string;
  onOpenFile?: (relPath: string) => void;
}) {
  return (
    <div className="space-y-3 [&_h1]:text-lg [&_h2]:text-base [&_h1]:font-semibold [&_h2]:font-semibold [&_h3]:font-semibold [&_ul]:list-disc [&_ol]:list-decimal [&_ul]:pl-5 [&_ol]:pl-5 [&_code]:rounded [&_code]:bg-zinc-500/10 [&_code]:px-1 [&_code]:text-[0.92em] [&_pre]:overflow-auto [&_pre]:rounded-lg [&_pre]:bg-zinc-950 [&_pre]:p-3 [&_pre]:text-zinc-100 [&_pre_code]:bg-transparent [&_blockquote]:border-l-2 [&_blockquote]:border-violet-400 [&_blockquote]:pl-3 [&_td]:border [&_td]:border-zinc-500/25 [&_td]:p-2 [&_th]:border [&_th]:border-zinc-500/25 [&_th]:p-2">
      <Markdown
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ href, children }) =>
            href && /^https?:\/\//i.test(href) ? (
              <a
                href={href}
                target="_blank"
                rel="noopener noreferrer"
                className="text-violet-700 underline dark:text-violet-300"
              >
                {children}
              </a>
            ) : (
              <span>{children}</span>
            ),
          img: ({ alt }) => <span>{alt}</span>,
          table: ({ children }) => (
            <div className="overflow-auto">
              <table>{children}</table>
            </div>
          ),
          code: ({ className, children, ...rest }) => {
            const raw = String(children ?? "").trim();
            const isInline = !className && !raw.includes("\n");
            if (isInline && onOpenFile && FILE_CODE_RE.test(raw)) {
              return (
                <button
                  type="button"
                  onClick={() => onOpenFile(raw)}
                  title={`Open ${raw} in inline editor`}
                  className="inline rounded bg-violet-500/10 px-1 font-mono text-[0.92em] text-violet-700 underline decoration-violet-400/50 underline-offset-2 hover:bg-violet-500/20 dark:text-violet-300"
                >
                  {raw}
                </button>
              );
            }
            return (
              <code className={className} {...rest}>
                {children}
              </code>
            );
          },
        }}
      >
        {text}
      </Markdown>
    </div>
  );
}

function QuestionPromptCard({
  question,
  options = [],
  summary,
  onSubmit,
}: {
  question: string;
  options?: string[];
  summary?: string;
  onSubmit: (answer: string) => Promise<void>;
}) {
  const [reply, setReply] = useState("");
  const [sending, setSending] = useState(false);

  const sendAnswer = async (text: string) => {
    const cleaned = text.trim();
    if (!cleaned || sending) return;
    setSending(true);
    try {
      await onSubmit(cleaned);
      setReply("");
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="mt-3 rounded-lg border border-violet-500/35 bg-violet-50/70 p-3 text-xs dark:border-violet-500/30 dark:bg-violet-950/30">
      <div className="font-semibold text-violet-900 dark:text-violet-200">{question}</div>
      {summary && summary !== question && (
        <p className="mt-1 leading-relaxed text-zinc-600 dark:text-zinc-300">{summary}</p>
      )}
      {options.length > 0 && (
        <div className="mt-2.5 flex flex-wrap gap-1.5">
          {options.map((opt) => (
            <button
              key={opt}
              type="button"
              disabled={sending}
              onClick={() => void sendAnswer(opt)}
              className="rounded-md border border-violet-500/30 bg-white px-2.5 py-1.5 text-[11.5px] font-medium text-violet-900 transition hover:bg-violet-100 disabled:opacity-50 dark:bg-zinc-900 dark:text-violet-200 dark:hover:bg-violet-900/50"
            >
              {opt}
            </button>
          ))}
        </div>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void sendAnswer(reply);
        }}
        className="mt-2.5 flex items-center gap-1.5"
      >
        <input
          value={reply}
          onChange={(e) => setReply(e.target.value)}
          disabled={sending}
          placeholder="Or type your answer to continue…"
          className="min-w-0 flex-1 rounded-md border border-zinc-200 bg-white px-2.5 py-1.5 text-[12px] text-zinc-900 outline-none focus:border-violet-500 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
        />
        <button
          type="submit"
          disabled={!reply.trim() || sending}
          className="rounded-md bg-violet-700 px-3 py-1.5 text-[11.5px] font-medium text-white hover:bg-violet-600 disabled:opacity-40"
        >
          {sending ? "Resuming…" : "Continue"}
        </button>
      </form>
    </div>
  );
}

function DivisionsPanel({
  divs,
  enabledAgentIds,
  onFocusAgent,
  onCancelRun,
  onOpenFile,
  defaultOpen = true,
  hidePrimaryOutput = false,
}: {
  divs: Division[];
  enabledAgentIds?: Set<string>;
  onFocusAgent?: (slug: string) => void;
  onCancelRun?: (executionId: string) => void;
  onOpenFile?: (relPath: string) => void;
  defaultOpen?: boolean;
  hidePrimaryOutput?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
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
            {divs.length === 1 ? "Plan" : "Team plan"}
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
                onClick={(event) => {
                  if (disabled || !onFocusAgent) return;
                  const target = event.target as HTMLElement | null;
                  if (target?.closest("button, a, summary, details")) return;
                  onFocusAgent(slug);
                }}
                className={`flex items-start gap-2.5 rounded-md border px-2.5 py-2 transition ${
                  disabled
                    ? "border-zinc-200/60 bg-zinc-100/50 opacity-50 dark:border-zinc-800/50 dark:bg-zinc-900/30"
                    : "cursor-pointer border-zinc-200 bg-white hover:border-zinc-300 dark:border-zinc-800 dark:bg-[#161922] dark:hover:border-zinc-700"
                }`}
              >
                {d.execution_id ? <StepState status={d.status} className="mt-0.5 h-3.5 w-3.5"/> : <span
                  className="mt-1.5 h-2 w-2 shrink-0 rounded-full"
                  style={{ background: d.color }}
                />}
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {d.execution_id && <span aria-hidden className="h-1.5 w-1.5 rounded-full" style={{ background: d.color }}/>}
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
                    {d.route?.model && "Preferred "+d.route.model+" · "}~{d.estimate.toLocaleString()} tokens{d.isolated && " · " + isolationLabel(d)}
                  </p>}
                  {d.wait_reason && (
                    <p className="mt-1 text-[11.5px] text-amber-700 dark:text-amber-300">
                      {d.wait_reason}
                      {d.wait_until ? " Next check " + new Date(d.wait_until * 1000).toLocaleString() + "." : ""}
                    </p>
                  )}
                  {Boolean(activeAttempt?.steps?.length) && <WorkerSteps steps={activeAttempt!.steps!} status={d.status}/>}
                  {d.status === "running" && (
                    <div role="log" aria-label="Live agent activity" className="mt-2 space-y-1 text-[11.5px] text-zinc-600 dark:text-zinc-300">
                      {activity.length ? activity.map((event, index) => {
                        const current = index === activity.length - 1;
                        return <div key={event.timestamp} className={"flex items-center gap-1.5 " + (current ? "text-zinc-800 dark:text-zinc-100" : "text-zinc-500")}>
                          {current ? <LoaderCircle aria-hidden className="h-3 w-3 shrink-0 text-violet-500 motion-safe:animate-spin"/> : <span aria-hidden className="w-3 shrink-0 text-center">⎿</span>}
                          <span className="min-w-0 truncate">{event.label}</span>
                          <time dateTime={event.timestamp} className="ml-auto shrink-0 tabular-nums text-[10px] text-zinc-400">
                            {new Date(event.timestamp).toLocaleTimeString()}
                          </time>
                        </div>;
                      }) : <p className="flex items-center gap-1.5"><LoaderCircle aria-hidden className="h-3 w-3 text-violet-500 motion-safe:animate-spin"/>Preparing the worker</p>}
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
                          {attempt.file_check && <p>Verified edits · {attempt.file_check.changed_owned.join(", ") || "No matching edits verified"}
                            {!!attempt.file_check.other_metadata_changes && ` · ${attempt.file_check.other_metadata_changes} other changes detected`}
                          </p>}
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
                  {d.status === "running" && d.live_output && !hidePrimaryOutput && (
                    <div className="mt-2 rounded-md border border-zinc-200/80 bg-zinc-50/70 p-2.5 text-[12.5px] leading-relaxed text-zinc-800 dark:border-zinc-800 dark:bg-zinc-900/50 dark:text-zinc-200">
                      <MarkdownBody text={d.live_output} onOpenFile={onOpenFile} />
                    </div>
                  )}
                  {d.output && !hidePrimaryOutput && (
                    <details className="mt-2 text-[12px]" open={d.task_id === "leader-review" || d.status === "failed" || divs.length === 1}>
                      <summary className="cursor-pointer text-zinc-600 dark:text-zinc-300">
                        {d.task_id === "leader-review" ? (d.status === "done" ? "Final answer" : "Review blocked") : "Output"}{d.model ? " · " + d.model : ""}
                        {d.reported_tokens ? " · " + d.reported_tokens.toLocaleString() + " CLI tokens" : ""}
                      </summary>
                      <div className="mt-2 max-h-[28rem] overflow-y-auto break-words text-[13px] leading-6 text-zinc-800 dark:text-zinc-200">
                        <MarkdownBody text={d.output} onOpenFile={onOpenFile} />
                      </div>
                    </details>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {d.execution_id && onCancelRun && (d.status === "running" || d.status === "queued" || d.status === "waiting") && (
                    <button
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation();
                        onCancelRun(d.execution_id!);
                      }}
                      title="Stop this worker task"
                      className="inline-flex items-center gap-1 rounded border border-rose-500/30 bg-rose-500/10 px-1.5 py-0.5 text-[10px] font-medium text-rose-700 transition hover:bg-rose-500/20 dark:text-rose-300"
                    >
                      <Square className="h-2.5 w-2.5 fill-current" />
                      Stop
                    </button>
                  )}
                  {d.execution_id && <StatusPill s={d.status} />}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function StepState({ status, className = "" }: { status: Division["status"]; className?: string }) {
  const label = { done: "Done", running: "In progress", queued: "Queued", waiting: "Waiting", failed: "Failed" }[status];
  const props = { role: "img", "aria-label": label, className: "shrink-0 " + className };
  if (status === "done") return <CheckCircle2 {...props} className={props.className + " text-teal-500"} />;
  if (status === "running") return <LoaderCircle {...props} className={props.className + " text-violet-500 motion-safe:animate-spin"} />;
  if (status === "waiting") return <PauseCircle {...props} className={props.className + " text-amber-500"} />;
  if (status === "failed") return <XCircle {...props} className={props.className + " text-rose-500"} />;
  return <Circle {...props} className={props.className + " text-zinc-400"} />;
}

/** The worker's own checklist, shown the way Claude Code and Codex show their to-do lists. */
function WorkerSteps({ steps, status }: { steps: { text: string; status: string }[]; status: Division["status"] }) {
  const finished = status === "done";
  const current = status === "running" ? steps.findIndex((step) => step.status !== "done") : -1;
  return (
    <ol aria-label="Worker steps" className="mt-2 space-y-1 text-[11.5px]">
      {steps.map((step, index) => {
        // A step the worker reported as not finished stays open after the run ends.
        const skipped = step.status === "skipped";
        const done = step.status === "done" || (finished && !skipped);
        return (
          <li key={index} className="flex items-start gap-1.5">
            {done ? <SquareCheck aria-label="Done" className="mt-px h-3.5 w-3.5 shrink-0 text-teal-500" />
              : skipped ? <Square aria-label="Not done" className="mt-px h-3.5 w-3.5 shrink-0 text-amber-500" />
              : index === current ? <LoaderCircle aria-label="In progress" className="mt-px h-3.5 w-3.5 shrink-0 text-violet-500 motion-safe:animate-spin" />
              : <Square aria-label="Not started" className="mt-px h-3.5 w-3.5 shrink-0 text-zinc-400" />}
            <span className={done ? "text-zinc-500 line-through decoration-zinc-400/60" : index === current ? "font-medium text-zinc-900 dark:text-zinc-100" : "text-zinc-600 dark:text-zinc-300"}>
              {step.text.replace(/^\[[ xX]?\]\s*/, "")}
            </span>
          </li>
        );
      })}
    </ol>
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
  onCancelRun,
  onAnswerRun,
  onOpenFile,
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
  onCancelRun?: (executionId: string) => void;
  onAnswerRun?: (executionId: string, answer: string) => Promise<void>;
  onOpenFile?: (relPath: string) => void;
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
                onCancelRun={onCancelRun}
                onAnswerRun={onAnswerRun}
                onOpenFile={onOpenFile}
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
  onCancelRun,
  onAnswerRun,
  onOpenFile,
}: {
  m: Msg;
  onOpenProcesses: (divisions?: Division[]) => void;
  onReviewOutputs?: () => void;
  reviewing?: boolean;
  enabledAgentIds?: Set<string>;
  onFocusAgent?: (slug: string) => void;
  onCancelRun?: (executionId: string) => void;
  onAnswerRun?: (executionId: string, answer: string) => Promise<void>;
  onOpenFile?: (relPath: string) => void;
}) {
  const [elapsedSec, setElapsedSec] = useState(0);
  useEffect(() => {
    if (!m.pending) {
      setElapsedSec(0);
      return;
    }
    const started = Date.now();
    const id = window.setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - started) / 1000));
    }, 1000);
    return () => window.clearInterval(id);
  }, [m.pending, m.id]);

  if (m.role === "user") {
    const imgAttachments = (m.attachments ?? []).filter((a) => a.is_image && a.context_file_id);
    return (
      <div className="flex justify-end">
        <div className="max-w-[88%] rounded-xl border border-zinc-200 bg-zinc-900 px-3.5 py-2.5 text-[13.5px] leading-relaxed text-white dark:border-zinc-700 dark:bg-zinc-100 dark:text-zinc-900">
          {imgAttachments.length > 0 && (
            <div className="mb-2 flex flex-wrap gap-2">
              {imgAttachments.map((att) => (
                <a
                  key={att.context_file_id}
                  href={apiPath(`/workspace/context/${att.context_file_id}/content`)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="block overflow-hidden rounded-lg border border-white/20 dark:border-zinc-300"
                >
                  <img
                    src={apiPath(`/workspace/context/${att.context_file_id}/content`)}
                    alt={att.filename}
                    className="max-h-36 max-w-[220px] object-cover"
                  />
                </a>
              ))}
            </div>
          )}
          <div className="whitespace-pre-wrap">{m.content}</div>
          <div className="mt-1 text-right font-mono text-[9.5px] opacity-60">{m.ts}</div>
        </div>
      </div>
    );
  }

  // Promote single-worker or final leader-review Markdown output directly into the chat flow
  // so talking to Orchestrator feels fluid and conversational instead of trapped in nested boxes.
  const primaryDivision =
    m.divisions && m.divisions.length === 1 && m.divisions[0].execution_id
      ? m.divisions[0]
      : m.divisions?.find((d) => d.task_id === "leader-review" && d.execution_id && (d.output || d.live_output)) ?? null;
  const promotedText = primaryDivision
    ? primaryDivision.output || (primaryDivision.status === "running" ? primaryDivision.live_output : null)
    : null;
  const hidePrimaryInPanel = Boolean(
    primaryDivision && m.divisions?.length === 1 && promotedText,
  );

  return (
    <div className="min-w-0 py-2 [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center justify-between gap-2 pb-0.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[12px] font-semibold text-zinc-900 dark:text-zinc-100">
            {m.mode==="plan" ? "Plan · No changes" : m.divisions?.length && m.provider_id ? "Team lead" : "Orchestrator"}
          </span>
          {m.pending && <span className="inline-flex items-center gap-1.5 text-[11px] tabular-nums text-indigo-600 dark:text-indigo-300">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-current" /> Working{elapsedSec > 0 ? ` · ${elapsedSec}s` : ""}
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
          {m.resumed && (
            <span
              title="Resumed native CLI session with full prior context"
              className="rounded border border-emerald-500/25 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[9.5px] text-emerald-700 dark:text-emerald-300"
            >
              Session resumed
            </span>
          )}
          {m.model === "local-reply" && <span className="text-[10px] text-zinc-500">Local reply</span>}
          {m.model === "direct-mention" && <span className="text-[10px] text-zinc-500">Direct assignment</span>}
          {m.auto_decision && (
            <span className="text-[11px] font-medium text-violet-700 dark:text-violet-300">
              Auto · {m.auto_decision.strategy === "ask" ? "Direct read" : m.auto_decision.strategy === "single" ? "Single worker" : "Team"}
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
        {m.pending ? (
          <span className="whitespace-pre-wrap">{m.content}</span>
        ) : (
          <MarkdownBody text={m.content} onOpenFile={onOpenFile} />
        )}
      </div>
      {promotedText && primaryDivision && (
        <div className="mt-3 border-l-2 border-violet-500/40 pl-3.5 text-[14px] leading-6 text-zinc-800 dark:text-zinc-200">
          <div className="mb-1 flex items-center gap-2 text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
            <span>{WORKER_NAMES[primaryDivision.active_agent ?? primaryDivision.short.toLowerCase()] ?? primaryDivision.agent}</span>
            {primaryDivision.model && primaryDivision.model !== "CLI default" && <span>· {primaryDivision.model}</span>}
            {primaryDivision.status === "running" && (
              <span className="inline-flex items-center gap-1 text-violet-600 dark:text-violet-300">
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-current" /> Streaming
              </span>
            )}
          </div>
          <MarkdownBody text={promotedText} onOpenFile={onOpenFile} />
        </div>
      )}
      {onAnswerRun && (m.divisions ?? []).map((d) =>
        d.execution_id && d.pending_question ? (
          <QuestionPromptCard
            key={`q-${d.execution_id}`}
            question={d.pending_question.question}
            options={d.pending_question.options}
            summary={d.pending_question.summary}
            onSubmit={(answer) => onAnswerRun(d.execution_id!, answer)}
          />
        ) : null,
      )}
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
            onCancelRun={onCancelRun}
            onOpenFile={onOpenFile}
            defaultOpen={!hidePrimaryInPanel}
            hidePrimaryOutput={hidePrimaryInPanel}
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
