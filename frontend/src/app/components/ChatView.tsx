import { toast } from "sonner";
import { parseFileCitation } from "../lib/studioText";
import { RunLedger } from "./RunLedger";
import { DocumentReadStatus, type DocumentRead } from "./DocumentReadStatus";
import { OrchestratorLogo } from "./OrchestratorLogo";
import { apiPath } from "../lib/api";
import { isolationLabel } from "../lib/isolation";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { isValidElement, memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Badge, type BadgeTone } from "./ui/badge";
import { Button, buttonClass } from "./ui/button";
import { fieldClass } from "./ui/field";
import { Spinner } from "./ui/surface";
import { Truncate } from "./ui/tooltip";
import { cn } from "./ui/utils";
import {
  AlertTriangle,
  ArrowDown,
  Check,
  CheckCircle2,
  ChevronDown,
  Circle,
  Copy,
  LoaderCircle,
  PauseCircle,
  RotateCw,
  SquareCheck,
  XCircle,
  ChevronRight,
  Columns2,
  FileText,
  GitBranch,
  Layers,
  ListChecks,
  MessageSquareText,
  Square,
  Terminal,
  Wrench,
} from "lucide-react";

const leadNames: Record<string,string> = {"claude-cli":"Claude Code","codex-cli":"Codex","gemini-cli":"Antigravity"};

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
    strategy: "ask" | "single" | "team" | "lead" | "run";
    method: "local" | "planner";
    reason: string;
    assignments: number;
    providers: string[];
  };
  plan_quality?: string;
  plan_quality_reason?: string;
  repo_url?: string;
  pending?: boolean;
  error?: boolean;
  retryPrompt?: string;
  resumed?: boolean;
  attachments?: { filename: string; is_image?: boolean; context_file_id?: number | null; document_read?: DocumentRead }[];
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
    hint: "Implementation plan with acceptance checks",
    prompt: "Draft an implementation plan with acceptance checks for the following feature. Do not edit files yet.\n\n",
  },
  {
    icon: Wrench,
    title: "Investigate a bug",
    hint: "Find the root cause, then split the fix",
    prompt: "Investigate the current workspace errors, isolate root cause, and split the fix cleanly without file conflicts.",
  },
  {
    icon: Terminal,
    title: "Codebase audit",
    hint: "Dead code, fragile error handling, missing tests",
    prompt: "Audit this repository for dead code, fragile error handling, and missing tests, and propose concrete improvements.",
  },
  {
    icon: GitBranch,
    title: "Review uncommitted diff",
    hint: "Edge cases and improvements in current changes",
    prompt: "Review our current git changes across the workspace, flag edge cases, and suggest improvements.",
  },
];

function StatusPill({ s }: { s: Division["status"] }) {
  const tone: Record<Division["status"], BadgeTone> = {
    queued: "neutral", waiting: "warning", running: "accent", done: "success", failed: "danger",
  };
  return (
    <Badge tone={tone[s] ?? "neutral"} className="capitalize">
      {s === "done" && <CheckCircle2 />}
      {s === "running" && <span className="size-1.5 rounded-full bg-current motion-safe:animate-pulse" />}
      {s}
    </Badge>
  );
}

function extractTextContent(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractTextContent).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractTextContent(node.props.children);
  }
  return "";
}

function CodeBlock({ children }: { children?: ReactNode }) {
  const [copied, setCopied] = useState(false);
  let lang = "";
  if (isValidElement<{ className?: string }>(children)) {
    const match = children.props.className?.match(/language-([\w#+.-]+)/i);
    if (match) lang = match[1];
  }
  const rawCode = extractTextContent(children).replace(/\n$/, "");

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(rawCode);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      toast.error("Could not copy the code. Check clipboard access.");
    }
  };

  return (
    <div className="my-2 overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950">
      <div className="flex items-center justify-between border-b border-zinc-800/90 bg-zinc-900/90 px-3 py-1.5 text-2xs text-zinc-400">
        <span className="font-mono uppercase tracking-wider text-zinc-400">
          {lang || "code"}
        </span>
        <button
          type="button"
          onClick={() => void handleCopy()}
          aria-label="Copy code block"
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-2xs font-medium text-zinc-300 transition hover:bg-zinc-800 hover:text-white"
        >
          {copied ? (
            <>
              <Check className="size-3 text-emerald-400" />
              Copied
            </>
          ) : (
            <>
              <Copy className="size-3" />
              Copy
            </>
          )}
        </button>
      </div>
      <pre className="overflow-auto p-3 text-xs leading-relaxed text-zinc-100">
        {children}
      </pre>
    </div>
  );
}

function MarkdownBody({
  text,
  onOpenFile,
}: {
  text: string;
  onOpenFile?: (relPath: string, line?: number) => void;
}) {
  return (
    <div className="space-y-3 [&_h1]:text-lg [&_h2]:text-base [&_h3]:text-sm [&_h1]:font-semibold [&_h2]:font-semibold [&_h3]:font-semibold [&_ul]:list-disc [&_ol]:list-decimal [&_ul]:pl-5 [&_ol]:pl-5 [&_li]:my-1 [&_li]:marker:text-fg-subtle [&_code]:rounded-xs [&_code]:bg-surface-sunken [&_code]:px-1 [&_code]:py-px [&_code]:text-[0.9em] [&_code]:ring-1 [&_code]:ring-line [&_pre_code]:bg-transparent [&_pre_code]:p-0 [&_pre_code]:ring-0 [&_blockquote]:border-l-2 [&_blockquote]:border-accent-line [&_blockquote]:pl-3 [&_blockquote]:text-fg-muted [&_table]:text-ui [&_td]:border [&_td]:border-line [&_td]:px-2.5 [&_td]:py-1.5 [&_th]:border [&_th]:border-line [&_th]:bg-surface-sunken [&_th]:px-2.5 [&_th]:py-1.5 [&_th]:text-left [&_hr]:border-line">
      <Markdown
        remarkPlugins={[remarkGfm]}
        components={{
          pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
          a: ({ href, children }) => {
            if (href && /^https?:\/\//i.test(href)) {
              return (
                <a
                  href={href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-accent-fg underline underline-offset-2 hover:decoration-2"
                >
                  {children}
                </a>
              );
            }
            if (href && onOpenFile) {
              const cleaned = href.replace(/^\.\//, "");
              const safePath = parseFileCitation(cleaned);
              if (safePath) {
                return (
                  <button
                    type="button"
                    onClick={() => onOpenFile(safePath.path, safePath.line)}
                    title={`Open ${safePath.path} in inline editor`}
                    className="inline text-accent-fg underline underline-offset-2 hover:decoration-2"
                  >
                    {children}
                  </button>
                );
              }
            }
            return <span>{children}</span>;
          },
          img: ({ alt }) => <span>{alt}</span>,
          table: ({ children }) => (
            <div className="overflow-auto">
              <table>{children}</table>
            </div>
          ),
          code: ({ node: _node, className, children, ...rest }) => {
            const rawStr = String(children ?? "");
            const trimmed = rawStr.trim();
            const isInline = !className && !rawStr.includes("\n");
            const filePath = isInline && onOpenFile ? parseFileCitation(trimmed) : null;
            if (filePath && onOpenFile) {
              return (
                <button
                  type="button"
                  onClick={() => onOpenFile(filePath.path, filePath.line)}
                  title={`Open ${filePath.path} in inline editor`}
                  className="inline rounded-xs bg-accent-soft px-1 py-px font-mono text-[0.9em] text-accent-fg underline decoration-accent-line underline-offset-2 hover:decoration-current"
                >
                  {trimmed}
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
    <div className="ml-8 mt-3 rounded-lg border border-accent-line bg-accent-soft p-3.5 text-ui">
      <div className="font-semibold text-fg">{question}</div>
      {summary && summary !== question && (
        <p className="mt-1 leading-relaxed text-fg-muted">{summary}</p>
      )}
      {options.length > 0 && (
        <div className="mt-2.5 flex flex-wrap gap-1.5">
          {options.map((opt, idx) => (
            <button
              key={`${idx}-${opt}`}
              type="button"
              disabled={sending}
              onClick={() => void sendAnswer(opt)}
              className={buttonClass("secondary", "sm")}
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
        className="mt-3 flex items-center gap-1.5"
      >
        <input
          value={reply}
          onChange={(e) => setReply(e.target.value)}
          disabled={sending}
          placeholder="Or type your answer to continue…"
          aria-label="Your answer"
          className={cn(fieldClass, "h-8 flex-1 py-0 text-xs")}
        />
        <button
          type="submit"
          disabled={!reply.trim() || sending}
          className={buttonClass("primary", "md")}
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
  promotedDivisionId = null,
}: {
  divs: Division[];
  enabledAgentIds?: Set<string>;
  onFocusAgent?: (slug: string) => void;
  onCancelRun?: (executionId: string) => void;
  onOpenFile?: (relPath: string, line?: number) => void;
  defaultOpen?: boolean;
  hidePrimaryOutput?: boolean;
  promotedDivisionId?: string | null;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="overflow-hidden rounded-lg border border-line bg-surface-raised">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center justify-between gap-2 rounded-t-lg px-3 py-2.5 text-left hover:bg-surface-hover"
      >
        <div className="flex items-center gap-2">
          <Layers className="h-3.5 w-3.5 text-fg-subtle" />
          <span className="text-ui font-semibold text-fg">
            {divs.length === 1 ? "Plan" : "Team plan"}
          </span>
          <span className="text-xs tabular-nums text-fg-subtle">
            {divs.some((d) => d.execution_id)
              ? divs.filter((d) => d.status === "done").length + "/" + divs.length + " complete"
              : "Preview"}
            {divs.some((d) => d.status === "failed") && (
              <span className="text-rose-700 dark:text-rose-300">
                {" · " + divs.filter((d) => d.status === "failed").length + " failed"}
              </span>
            )}
          </span>
        </div>
        <ChevronDown
          className={`size-4 text-fg-subtle transition-transform ${open ? "rotate-180" : ""}`}
        />
      </button>
      {divs.some(d => d.execution_id) && <div className="mx-3 mb-2 flex gap-1" aria-hidden>
        {divs.map((d,i) => <span key={i} className={"h-1 flex-1 rounded-full " + ({
          done:"bg-teal-500", failed:"bg-rose-500", waiting:"bg-amber-500", running:"bg-violet-500 motion-safe:animate-pulse", queued:"bg-line-strong",
        }[d.status])}/>)}
      </div>}
      {open && (
        <div className="space-y-1.5 border-t border-line bg-surface-sunken/50 p-2">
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
                    ? "border-line bg-surface-sunken opacity-60"
                    : "cursor-pointer border-line bg-surface-raised hover:border-line-strong"
                }`}
              >
                {d.execution_id ? <StepState status={d.status} className="mt-0.5 h-3.5 w-3.5"/> : <span
                  className="mt-1.5 h-2 w-2 shrink-0 rounded-full"
                  style={{ background: d.color }}
                />}
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {d.execution_id && <span aria-hidden className="h-1.5 w-1.5 rounded-full" style={{ background: d.color }}/>}
                    <span className="text-ui font-semibold text-fg">
                      {WORKER_NAMES[slug] ?? d.agent}
                    </span>
                    {d.role && <span className="text-2xs capitalize text-fg-subtle">{d.task_id === "leader-review" ? "Final check" : d.role}</span>}
                    {d.priority === "critical" && (
                      <span className="rounded bg-amber-500/10 px-1.5 py-0.5 text-2xs font-medium text-amber-700 dark:text-amber-300">
                        Critical
                      </span>
                    )}
                    {d.independent_review && <span className="text-2xs text-fg-subtle">Independent verification</span>}
                    {Boolean(d.depends_on?.length) && (
                      <span className="text-2xs text-fg-subtle">
                        After {d.depends_on?.join(", ")}
                      </span>
                    )}
                  </div>
                  <p className="mt-0.5 text-xs leading-relaxed text-fg-muted">
                    {d.task_id === "leader-review" ? "Verify each result against the request and report any gaps." : d.task}
                  </p>
                  {d.task_id && (
                    <p className="mt-1 text-2xs text-fg-subtle">
                      {d.task_id}{d.effort ? " · " + d.effort : ""}
                      {d.assignment_reason ? " · " + d.assignment_reason : ""}
                    </p>
                  )}
                  {d.estimate && <p className="mt-1 break-words text-xs text-accent-fg">
                    {d.route?.model && "Preferred "+d.route.model+" · "}~{d.estimate.toLocaleString()} tokens{d.isolated && " · " + isolationLabel(d)}
                  </p>}
                  {d.wait_reason && (
                    <p className="mt-1 text-xs text-amber-700 dark:text-amber-300">
                      {d.wait_reason}
                      {d.wait_until ? " Next check " + new Date(d.wait_until * 1000).toLocaleString() + "." : ""}
                    </p>
                  )}
                  {Boolean(activeAttempt?.steps?.length) && <WorkerSteps steps={activeAttempt!.steps!} status={d.status}/>}
                  {d.status === "running" && (
                    <div role="log" aria-label="Live agent activity" className="mt-2 space-y-1 text-xs text-fg-muted">
                      {activity.length ? activity.map((event, index) => {
                        const current = index === activity.length - 1;
                        return <div key={`${event.timestamp}-${index}`} className={"flex items-center gap-1.5 " + (current ? "text-fg" : "text-fg-subtle")}>
                          {current ? <LoaderCircle aria-hidden className="h-3 w-3 shrink-0 text-accent-fg motion-safe:animate-spin"/> : <span aria-hidden className="w-3 shrink-0 text-center">⎿</span>}
                          <span className="min-w-0 truncate">{event.label}</span>
                          <time dateTime={event.timestamp} className="ml-auto shrink-0 tabular-nums text-[11px] text-fg-subtle">
                            {new Date(event.timestamp).toLocaleTimeString()}
                          </time>
                        </div>;
                      }) : <p className="flex items-center gap-1.5"><LoaderCircle aria-hidden className="h-3 w-3 text-accent-fg motion-safe:animate-spin"/>Preparing the worker</p>}
                    </div>
                  )}
                  {(Boolean(d.acceptance?.length) || Boolean(d.attempts?.length)) && (
                    <details className="mt-2 text-xs text-fg-muted">
                      <summary className="w-fit rounded-xs font-medium text-fg-subtle hover:text-fg">Checks and attempts</summary>
                      {d.acceptance?.map((check, checkIdx) => <p key={`${checkIdx}-${check}`} className="mt-1">Check · {check}</p>)}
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
                            <p className="mt-0.5 text-fg-subtle">{attempt.activity.map((event) => event.label).join(" → ")}</p>
                          ) : null}
                        </div>
                      ))}
                    </details>
                  )}
                  {d.error && (
                    <p className="mt-1 whitespace-pre-wrap text-xs text-rose-600 dark:text-rose-300">
                      {d.error}
                    </p>
                  )}
                  {(() => {
                    const isPromoted = Boolean(
                      hidePrimaryOutput ||
                        (promotedDivisionId &&
                          (d.execution_id === promotedDivisionId || d.task_id === promotedDivisionId)),
                    );
                    if (isPromoted) return null;
                    return (
                      <>
                        {d.status === "running" && d.live_output && (
                          <div className="mt-2 rounded-md border border-line bg-surface-sunken p-2.5 text-ui leading-relaxed text-fg">
                            <MarkdownBody text={d.live_output} onOpenFile={onOpenFile} />
                          </div>
                        )}
                        {d.output && (
                          <details className="mt-2 text-xs" open={d.task_id === "leader-review" || d.status === "failed" || divs.length === 1}>
                            <summary className="w-fit rounded-xs font-medium text-fg-muted hover:text-fg">
                              {d.task_id === "leader-review" ? (d.status === "done" ? "Final answer" : "Review blocked") : "Output"}{d.model ? " · " + d.model : ""}
                              {d.reported_tokens ? " · " + d.reported_tokens.toLocaleString() + " CLI tokens" : ""}
                            </summary>
                            <div className="mt-2 max-h-[28rem] overflow-y-auto break-words text-ui leading-6 text-fg">
                              <MarkdownBody text={d.output} onOpenFile={onOpenFile} />
                            </div>
                          </details>
                        )}
                      </>
                    );
                  })()}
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
                      className={buttonClass("danger", "xs")}
                    >
                      <Square className="size-2.5 fill-current" />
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
  if (status === "running") return <LoaderCircle {...props} className={props.className + " text-accent-fg motion-safe:animate-spin"} />;
  if (status === "waiting") return <PauseCircle {...props} className={props.className + " text-amber-500"} />;
  if (status === "failed") return <XCircle {...props} className={props.className + " text-rose-500"} />;
  return <Circle {...props} className={props.className + " text-fg-subtle"} />;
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
              : index === current ? <LoaderCircle aria-label="In progress" className="mt-px h-3.5 w-3.5 shrink-0 text-accent-fg motion-safe:animate-spin" />
              : <Square aria-label="Not started" className="mt-px h-3.5 w-3.5 shrink-0 text-fg-subtle" />}
            <span className={done ? "text-fg-subtle line-through decoration-line-strong" : index === current ? "font-medium text-fg" : "text-fg-muted"}>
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
    <div className="overflow-hidden rounded-lg border border-line bg-surface-raised">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="flex w-full items-center justify-between px-3 py-2 text-left hover:bg-surface-hover"
      >
        <span className="text-xs font-medium text-fg-subtle">
          Planning details
        </span>
        <ChevronRight
          className={`h-3 w-3 text-fg-subtle transition ${open ? "rotate-90" : ""}`}
        />
      </button>
      {open && (
        <ol className="space-y-1 border-t border-line px-3 py-2 font-mono text-2xs text-fg-muted">
          {items.map((it, i) => (
            <li key={i} className="flex gap-2">
              <span className="tabular-nums text-fg-subtle">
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

function ArtifactChip({
  name,
  onOpenFile,
}: {
  name: string;
  onOpenFile?: (relPath: string, line?: number) => void;
}) {
  const cls =
    "inline-flex h-6 max-w-[16rem] items-center gap-1 rounded-sm border border-line bg-surface-sunken px-1.5 font-mono text-2xs text-fg-muted";
  if (onOpenFile) {
    return (
      <button
        type="button"
        onClick={() => onOpenFile(name)}
        title={`Open ${name} in inline editor`}
        className={cn(cls, "transition hover:border-accent-line hover:bg-accent-soft hover:text-accent-fg")}
      >
        <FileText className="size-3 shrink-0 text-fg-subtle" />
        <span className="truncate">{name}</span>
      </button>
    );
  }
  return (
    <span className={cls} title={name}>
      <FileText className="size-3 shrink-0 text-fg-subtle" />
      <span className="truncate">{name}</span>
    </span>
  );
}

export function ChatView({
  msgs,
  loading = false,
  loadError = null,
  onRetryLoad,
  onRetryMessage,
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
  loadError?: string | null;
  onRetryLoad?: () => void;
  onRetryMessage?: (prompt: string) => void;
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
  onOpenFile?: (relPath: string, line?: number) => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const followLatestRef = useRef(true);
  const lastUserMsgIdRef = useRef<string | null>(null);
  const [showJumpLatest, setShowJumpLatest] = useState(false);

  const lastUserMsgId = useMemo(() => {
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i].role === "user") return msgs[i].id;
    }
    return null;
  }, [msgs]);

  useEffect(() => {
    if (lastUserMsgId && lastUserMsgId !== lastUserMsgIdRef.current) {
      lastUserMsgIdRef.current = lastUserMsgId;
      followLatestRef.current = true;
      setShowJumpLatest(false);
    }
  }, [lastUserMsgId]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (msgs.length === 0) {
      setShowJumpLatest(false);
      return;
    }
    if (followLatestRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [msgs]);

  const handleMediaLoad = useCallback(() => {
    const el = scrollRef.current;
    if (el && followLatestRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, []);

  return (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
      <div
        ref={scrollRef}
        onScroll={(event) => {
          const el = event.currentTarget;
          const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 56;
          followLatestRef.current = atBottom;
          setShowJumpLatest(!atBottom && msgs.length > 0);
        }}
        className="mx-auto w-full max-w-3xl flex-1 overflow-y-auto px-4 py-6 [scrollbar-gutter:stable] sm:px-6"
      >
        {loading ? (
          <div role="status" aria-label="Loading conversation" className="space-y-6 pt-2">
            {[0, 1, 2].map((i) => (
              <div key={i} className={cn("space-y-2", i === 1 && "flex flex-col items-end")}>
                <div className="h-3 w-28 rounded-xs bg-surface-hover motion-safe:animate-pulse" />
                <div className={cn("h-3 rounded-xs bg-surface-hover motion-safe:animate-pulse", i === 1 ? "w-2/5" : "w-11/12")} />
                {i !== 1 && <div className="h-3 w-3/5 rounded-xs bg-surface-hover motion-safe:animate-pulse" />}
              </div>
            ))}
            <span className="sr-only">Loading conversation…</span>
          </div>
        ) : loadError && msgs.length === 0 ? (
          <div role="alert" className="flex min-h-full flex-col items-center justify-center py-10 text-center">
            <div className="flex max-w-md flex-col items-center rounded-xl border border-amber-500/30 bg-amber-500/10 p-6">
              <AlertTriangle className="size-6 text-amber-600 dark:text-amber-400" />
              <h2 className="mt-2.5 text-sm font-semibold text-fg">
                Could not load conversation
              </h2>
              <p className="mt-1 text-xs leading-relaxed text-fg-muted">
                {loadError}
              </p>
              {onRetryLoad && (
                <Button
                  size="md"
                  variant="primary"
                  onClick={onRetryLoad}
                  className="mt-4"
                >
                  <RotateCw className="size-3.5" />
                  Retry
                </Button>
              )}
            </div>
          </div>
        ) : msgs.length === 0 ? (
          <div className="flex min-h-full flex-col justify-center py-6">
            <div className="flex items-center gap-2 text-xs font-semibold text-accent-fg">
              <OrchestratorLogo size={22} /> New chat
            </div>
            <h1 className="mt-3 break-words text-[clamp(1.5rem,2.6vw,2rem)] font-semibold tracking-tight text-fg">
              {workspaceName || "Workspace"}
            </h1>
            <p className="mt-1.5 max-w-lg text-sm leading-relaxed text-fg-muted">
              Ask about this project, plan a change or give your team a task.
            </p>
            {activeAgents.length > 0 && (
              <div className="mt-3 flex flex-wrap items-center gap-1.5" aria-label="Connected agents">
                {activeAgents.map((agent) => (
                  <Badge key={agent.id} tone="neutral" className="h-6 px-2 text-xs">
                    <span className="size-1.5 rounded-full bg-emerald-500" />
                    {agent.name}
                  </Badge>
                ))}
              </div>
            )}
            <p className="mt-7 text-2xs font-semibold uppercase tracking-wider text-fg-subtle">Suggested first tasks</p>
            <div className="mt-2 grid gap-2 sm:grid-cols-2">
              {STARTERS.map((starter) => (
                <button key={starter.title} type="button"
                  onClick={() => onSuggest(starter.prompt)}
                  className="group flex items-start gap-3 rounded-lg border border-line bg-surface-raised p-3 text-left transition-colors hover:border-accent-line hover:bg-accent-soft">
                  <span className="mt-0.5 inline-flex size-7 shrink-0 items-center justify-center rounded-md border border-line bg-surface-sunken text-fg-subtle group-hover:border-accent-line group-hover:text-accent-fg">
                    <starter.icon className="size-3.5" />
                  </span>
                  <span className="min-w-0">
                    <span className="block text-ui font-semibold text-fg">{starter.title}</span>
                    <span className="mt-0.5 block text-xs leading-snug text-fg-subtle">{starter.hint}</span>
                  </span>
                </button>
              ))}
            </div>
            <p className="mt-4 flex items-center gap-1.5 text-xs text-fg-subtle">
              <MessageSquareText className="size-3.5" /> A suggestion fills the message box below so you can edit it before sending.
            </p>
          </div>
        ) : (
          <div className="space-y-6">
            {loadError && (
              <div role="alert" className="flex items-center justify-between gap-3 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-900 dark:text-amber-200">
                <span className="flex items-center gap-2">
                  <AlertTriangle className="size-3.5 shrink-0" />
                  {loadError}
                </span>
                {onRetryLoad && (
                  <Button size="xs" variant="secondary" onClick={onRetryLoad}>
                    <RotateCw className="size-3" /> Retry
                  </Button>
                )}
              </div>
            )}
            {msgs.map((m, idx) => {
              let prevUserPrompt: string | undefined;
              if (m.role === "orchestrator") {
                for (let j = idx - 1; j >= 0; j--) {
                  if (msgs[j].role === "user") {
                    prevUserPrompt = msgs[j].content;
                    break;
                  }
                }
              }
              return (
                <MessageBubble
                  key={m.id}
                  m={m}
                  prevUserPrompt={prevUserPrompt}
                  onOpenProcesses={onOpenProcesses}
                  onReviewOutputs={onReviewOutputs}
                  reviewing={reviewing}
                  enabledAgentIds={enabledAgentIds}
                  onFocusAgent={onFocusAgent}
                  onCancelRun={onCancelRun}
                  onAnswerRun={onAnswerRun}
                  onOpenFile={onOpenFile}
                  onRetryMessage={onRetryMessage}
                  onMediaLoad={handleMediaLoad}
                />
              );
            })}
          </div>
        )}
      </div>

      {showJumpLatest && (
        <div className="pointer-events-none absolute inset-x-0 bottom-3 z-10 flex justify-center">
          <button
            type="button"
            onClick={() => {
              const el = scrollRef.current;
              if (el) {
                followLatestRef.current = true;
                setShowJumpLatest(false);
                el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
              }
            }}
            className="pointer-events-auto inline-flex items-center gap-1.5 rounded-full border border-line-strong bg-surface-raised/95 px-3 py-1.5 text-xs font-medium text-fg shadow-md backdrop-blur-xs transition hover:bg-surface-hover"
          >
            <ArrowDown className="size-3.5" />
            Jump to latest
          </button>
        </div>
      )}
    </div>
  );
}

const MessageBubble = memo(function MessageBubble({
  m,
  prevUserPrompt,
  onOpenProcesses,
  onReviewOutputs,
  reviewing,
  enabledAgentIds,
  onFocusAgent,
  onCancelRun,
  onAnswerRun,
  onOpenFile,
  onRetryMessage,
  onMediaLoad,
}: {
  m: Msg;
  prevUserPrompt?: string;
  onOpenProcesses: (divisions?: Division[]) => void;
  onReviewOutputs?: () => void;
  reviewing?: boolean;
  enabledAgentIds?: Set<string>;
  onFocusAgent?: (slug: string) => void;
  onCancelRun?: (executionId: string) => void;
  onAnswerRun?: (executionId: string, answer: string) => Promise<void>;
  onOpenFile?: (relPath: string, line?: number) => void;
  onRetryMessage?: (prompt: string) => void;
  onMediaLoad?: () => void;
}) {
  const [elapsedSec, setElapsedSec] = useState(0);
  const [copiedMsg, setCopiedMsg] = useState(false);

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
    const fileAttachments = (m.attachments ?? []).filter((a) => !(a.is_image && a.context_file_id));
    return (
      <div className="flex justify-end">
        <div className="max-w-[85%] rounded-xl rounded-br-sm border border-line bg-surface-sunken px-3.5 py-2.5 text-sm leading-relaxed text-fg dark:bg-surface-raised">
          {imgAttachments.length > 0 && (
            <div className="mb-2 flex flex-wrap gap-2">
              {imgAttachments.map((att) => (
                <a
                  key={att.context_file_id}
                  href={apiPath(`/workspace/context/${att.context_file_id}/content`)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="block overflow-hidden rounded-md border border-line"
                >
                  <img
                    src={apiPath(`/workspace/context/${att.context_file_id}/content`)}
                    alt={att.filename}
                    onLoad={onMediaLoad}
                    className="max-h-36 max-w-[220px] object-cover"
                  />
                </a>
              ))}
            </div>
          )}
          {fileAttachments.length > 0 && (
            <div className="mb-2 flex flex-wrap gap-1.5">
              {fileAttachments.map((att, idx) => (
                <span
                  key={`${att.context_file_id ?? idx}-${att.filename}`}
                  title={att.filename}
                  className="inline-flex h-6 max-w-full items-center gap-1 rounded-sm border border-line bg-surface-panel px-1.5 font-mono text-2xs text-fg-muted"
                >
                  <FileText className="size-3 shrink-0 text-fg-subtle" />
                  <span className="max-w-[14rem] truncate">{att.filename}</span>
                  <DocumentReadStatus status={att.document_read} />
                </span>
              ))}
            </div>
          )}
          <div className="whitespace-pre-wrap">{m.content}</div>
          <div className="mt-1 text-right text-2xs tabular-nums text-fg-subtle">{m.ts}</div>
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
  const promotedDivisionId =
    promotedText && primaryDivision
      ? (primaryDivision.execution_id ?? primaryDivision.task_id ?? null)
      : null;
  const hidePrimaryInPanel = Boolean(
    primaryDivision && m.divisions?.length === 1 && promotedText,
  );
  const isErrored = Boolean(m.error || m.id.startsWith("err-"));
  const retryText = m.retryPrompt ?? prevUserPrompt;
  const copyPayload = (promotedText || m.content || "").trim();

  const handleCopyMessage = async () => {
    if (!copyPayload) return;
    try {
      await navigator.clipboard.writeText(copyPayload);
      setCopiedMsg(true);
      window.setTimeout(() => setCopiedMsg(false), 1800);
    } catch {
      toast.error("Could not copy the message. Check clipboard access.");
    }
  };

  return (
    <div className="group/msg min-w-0 [overflow-wrap:anywhere]">
      <div className="flex items-center gap-2">
        <span aria-hidden className="inline-flex size-6 shrink-0 items-center justify-center rounded-md border border-line bg-surface-raised">
          <OrchestratorLogo size={15} />
        </span>
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-ui font-semibold text-fg">
            {m.mode==="plan" ? "Plan · No changes" : m.mode==="lead" && m.provider_id ? (leadNames[m.provider_id] ?? "Lead agent") + " · lead" : m.divisions?.length && m.provider_id ? "Team lead" : "Orchestrator"}
          </span>
          {m.pending && <span className="inline-flex items-center gap-1.5 text-xs tabular-nums text-accent-fg">
            <span className="size-1.5 rounded-full bg-current motion-safe:animate-pulse" /> Working{elapsedSec > 0 ? ` · ${elapsedSec}s` : ""}
          </span>}
          {m.auto_decision && (
            <Badge tone="accent">
              Auto · {m.auto_decision.strategy === "lead" ? "Lead agent" : m.auto_decision.strategy === "ask" ? "Direct read" : m.auto_decision.strategy === "single" ? "Single worker" : "Team"}
            </Badge>
          )}
          {m.resumed && (
            <Badge tone="success" title="Resumed native CLI session with full prior context">
              Session resumed
            </Badge>
          )}
          {m.model === "local-reply" && <Badge>Local reply</Badge>}
          {m.model === "direct-mention" && <Badge>Direct assignment</Badge>}
          {!m.auto_decision && m.model === "local-dispatch" && <Badge>Workspace routing</Badge>}
          {m.plan_quality === "degraded" && (
            <Badge tone="warning" title={m.plan_quality_reason || "local router"}>
              <AlertTriangle />
              Fallback ({m.plan_quality_reason || "local router"})
            </Badge>
          )}
        </div>
        {!m.pending && copyPayload && (
          <button
            type="button"
            onClick={() => void handleCopyMessage()}
            title="Copy response"
            aria-label="Copy response"
            className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-2xs text-fg-subtle opacity-0 transition hover:bg-surface-hover hover:text-fg focus-visible:opacity-100 group-hover/msg:opacity-100"
          >
            {copiedMsg ? (
              <>
                <Check className="size-3 text-emerald-500" />
                Copied
              </>
            ) : (
              <>
                <Copy className="size-3" />
                Copy
              </>
            )}
          </button>
        )}
        {m.ts && <time className="shrink-0 text-2xs tabular-nums text-fg-subtle">{m.ts}</time>}
      </div>
      {m.provider_id && (() => {
        const meta = [
          ({ "claude-cli": "Claude Code", "codex-cli": "Codex CLI", "gemini-cli": "Antigravity CLI" } as Record<string, string>)[m.provider_id] ?? m.provider_id,
          m.model && m.model !== "CLI default" ? m.model : "",
          m.effort ? "Effort " + m.effort : "",
          m.account || "",
          m.reported_tokens ? m.reported_tokens.toLocaleString() + " CLI tokens" : "",
        ].filter(Boolean).join(" · ");
        return (
          <div className="mt-1 flex min-w-0 pl-8">
            <Truncate className="text-xs text-fg-subtle" title={meta}>{meta}</Truncate>
          </div>
        );
      })()}

      <div role={m.pending ? "status" : undefined} className={cn("mt-2 pl-8 text-sm leading-6 text-fg", m.pending && "text-fg-muted")}>
        {m.pending ? (
          <span className="whitespace-pre-wrap">{m.content}</span>
        ) : (
          <MarkdownBody text={m.content} onOpenFile={onOpenFile} />
        )}
      </div>
      {isErrored && !m.pending && onRetryMessage && retryText && (
        <div className="ml-8 mt-2">
          <button
            type="button"
            onClick={() => onRetryMessage(retryText)}
            className={buttonClass("secondary", "sm")}
          >
            <RotateCw className="size-3" />
            Edit &amp; retry
          </button>
        </div>
      )}
      {promotedText && primaryDivision && promotedText.trim() !== m.content.trim() && (
        <div className="ml-8 mt-3 border-l-2 border-accent-line pl-3.5 text-sm leading-6 text-fg">
          <div className="mb-1 flex min-w-0 items-center gap-2 text-xs font-medium text-fg-subtle">
            <span>{WORKER_NAMES[primaryDivision.active_agent ?? primaryDivision.short.toLowerCase()] ?? primaryDivision.agent}</span>
            {primaryDivision.model && primaryDivision.model !== "CLI default" && <span>· {primaryDivision.model}</span>}
            {primaryDivision.status === "running" && (
              <span className="inline-flex items-center gap-1 text-accent-fg">
                <span className="size-1.5 rounded-full bg-current motion-safe:animate-pulse" /> Streaming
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
        <details className="ml-8 mt-2 text-xs text-fg-muted">
          <summary className="w-fit rounded-xs font-medium text-fg-subtle hover:text-fg">Why this route?</summary>
          <p className="mt-1 leading-5">{m.auto_decision.reason}</p>
          <p className="mt-1">{m.auto_decision.method === "local" ? "Local decision · no planner call" : "Model-assisted decision"}</p>
        </details>
      )}
      {m.repo_url && /^https:\/\/github\.com\/[\w-]+\/[\w.-]+$/.test(m.repo_url) && (
        <a href={m.repo_url} target="_blank" rel="noopener noreferrer"
          className="ml-8 mt-2 inline-flex text-ui font-medium text-accent-fg underline underline-offset-4">
          {m.repo_url.slice("https://".length)}
        </a>
      )}
      {m.auth_source === "chatgpt" && (
        <p className="ml-8 mt-2 text-xs text-fg-subtle">
          ChatGPT sign-in verified{cliUsageText(m.cli_usage) ? " · " + cliUsageText(m.cli_usage) : ""}
        </p>
      )}

      <div className="ml-8 mt-3 space-y-2.5 empty:hidden">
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
            promotedDivisionId={promotedDivisionId}
          />
          </>
        )}

        {m.artifacts && m.artifacts.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs font-medium text-fg-subtle">Artifacts</span>
            {m.artifacts.map((a, idx) => (
              <ArtifactChip key={`${idx}-${a.name}`} name={a.name} onOpenFile={onOpenFile} />
            ))}
          </div>
        )}

        {m.divisions && m.divisions.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 pt-1">
            <button
              type="button"
              onClick={() => onOpenProcesses(m.divisions)}
              className={buttonClass("secondary", "sm")}
            >
              <Columns2 className="size-3.5" />
              Focus Panels
            </button>
            {onReviewOutputs && !m.divisions.some(d => d.task_id === "leader-review") && m.divisions.some((d) => d.execution_id && (d.status === "done" || d.status === "failed")) && (
              <button
                type="button"
                onClick={onReviewOutputs}
                disabled={reviewing}
                className={buttonClass("inverse", "sm")}
              >
                <ListChecks className="size-3.5" />
                {reviewing ? "Reviewing…" : "Review & Synthesize"}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
});
