import { forwardRef, useState } from "react";
import { motion, AnimatePresence } from "motion/react";
import { ChevronDown, Filter } from "lucide-react";
import { OrchestratorGraph } from "./OrchestratorGraph";
import { TerminalCard, type CliRuntime } from "./TerminalCard";
import { ContextDropzone, type CtxFile } from "./ContextDropzone";
import { AccountMonitor } from "./TaskActivity";
import { AgentsToolsPanel } from "./AgentsToolsPanel";
import { ArtifactsPanel } from "./ArtifactsPanel";
import { RuntimeLogPanel } from "./RuntimeLogPanel";
import { apiFetch } from "../lib/api";
import { QuotaBar, useQuota } from "./QuotaBar";

type Tab = "all" | "executing" | "idle" | "limited" | "permission";

export const ProcessesView = forwardRef<
  HTMLDivElement,
  {
    clis: CliRuntime[];
    parallelism?: number;
    highlightAgentId?: string | null;
    files?: CtxFile[];
    setFiles?: React.Dispatch<React.SetStateAction<CtxFile[]>>;
    onResyncShared?: () => void;
    onRuntime?: (providerId: number | undefined, runtimeId: number | undefined) => void;
    activeSessionId?: number | null;
    workspacePath?: string;
    onDispatched?: (sessionId: number) => void;
    dispatchDisabled?: boolean;
    onReviewOutputs?: (agentSlugs?: string[]) => void;
    reviewing?: boolean;
  }
>(function ProcessesView(
  { clis, parallelism = 4, highlightAgentId = null, files: filesProp, setFiles: setFilesProp, onResyncShared, onRuntime, activeSessionId = null, onReviewOutputs, onDispatched, dispatchDisabled, workspacePath },
  ref,
) {
  const [localFiles, setLocalFiles] = useState<CtxFile[]>([]);
  const files = filesProp ?? localFiles;
  const setFiles = setFilesProp ?? setLocalFiles;

  const [tab, setTab] = useState<Tab>("all");
  const [orchOpen, setOrchOpen] = useState(false);
  const [termsOpen, setTermsOpen] = useState(false);
  const [accountUsageOpen, setAccountUsageOpen] = useState(false);
  const [ctxOpen, setCtxOpen] = useState(false);
  const [agentsOpen, setAgentsOpen] = useState(false);
  const [artifactsOpen, setArtifactsOpen] = useState(false);
  const [logsOpen, setLogsOpen] = useState(false);

  // UI-5: per-agent quota bars — poll lightly (30 s); safe if endpoint is absent
  const quota = useQuota(30_000);

  const filtered = clis.filter((c) => (tab === "all" ? true : c.state === tab));
  const activeRuntimes = clis.filter((c) => c.runtimeId != null).length;

  const handleDeleteShared = async (file: CtxFile) => {
    if (!file.id || !workspacePath) return false;
    const query = new URLSearchParams({ path: file.id, workspace_path: workspacePath });
    const res = await apiFetch(`/workspace/shared?${query}`, {
      method: "DELETE",
    });
    if (!res.ok) return false;
    onResyncShared?.();
    return true;
  };

  return (
    <div ref={ref} className="h-full min-h-0 overflow-y-auto pb-10">
      <div className="mx-auto max-w-[1440px] space-y-3 p-3 sm:p-5">
        <header className="px-1 pb-2">
          <h2 className="text-base font-semibold">Project activity</h2>
          <p className="text-xs text-fg-subtle dark:text-zinc-400">Check task routing, account usage and terminal output while you stay in chat.</p>
        </header>

        <Section
          title="Execution timeline"
          sub="Assignments and handoffs in this chat"
          open={orchOpen}
          onToggle={() => setOrchOpen((o) => !o)}
        >
          <div className="@container min-h-[360px]">
            <OrchestratorGraph key={activeSessionId ?? "draft"} activeSessionId={activeSessionId}
              onDispatched={onDispatched} dispatchDisabled={dispatchDisabled} />
          </div>
        </Section>

        <Section
          title="Terminals"
          sub={`${clis.length} agents · ${activeRuntimes} shells open · up to ${parallelism} parallel tasks`}
          open={termsOpen}
          onToggle={() => setTermsOpen((o) => !o)}
          right={
            <div className="flex items-center gap-1">
              <Filter className="h-3 w-3 text-fg-subtle" />
              {(
                [
                  ["all", "All"],
                  ["executing", "Active"],
                  ["idle", "Idle"],
                  ["limited", "Limited"],
                  ["permission", "Approval"],
                ] as [Tab, string][]
              ).map(([k, l]) => (
                <button
                  key={k}
                  onClick={(e) => {
                    e.stopPropagation();
                    setTab(k);
                    setTermsOpen(true);
                  }}
                  className={`rounded-md px-2 py-0.5 font-mono text-2xs transition ${
                    tab === k
                      ? "bg-zinc-900 text-white dark:bg-white dark:text-zinc-900"
                      : "text-fg-subtle hover:bg-surface-hover"
                  }`}
                >
                  {l}
                </button>
              ))}
            </div>
          }
        >
          <div className="grid gap-3 md:grid-cols-2">
            {filtered.map((c) => {
              // Normalize provider id for quota lookup: try exact, then lowercase
              const qId = c.id in quota ? c.id : c.id.toLowerCase();
              const qs = quota[qId];
              const handedOff = qs?.status === "preempt" || qs?.status === "exhausted";
              return (
                <div key={c.id} className="flex flex-col gap-0">
                  <TerminalCard
                    cli={c}
                    onRuntime={onRuntime}
                    lazyConnect
                    sessionId={activeSessionId}
                    spawnAllowed={activeRuntimes < parallelism || c.runtimeId != null}
                    highlighted={highlightAgentId === c.id.toLowerCase()}
                    onReviewAgent={onReviewOutputs ? (slug) => onReviewOutputs([slug]) : undefined}
                  />
                  {Boolean(qs) && (
                    <div className="rounded-b-xl border-x border-b border-zinc-200/70 bg-white/60 px-3 py-2 dark:border-white/[0.06] dark:bg-zinc-950/40">
                      <QuotaBar
                        providerId={qId}
                        quota={quota}
                        showHandedOff={handedOff}
                      />
                    </div>
                  )}
                </div>
              );
            })}
            {filtered.length === 0 && (
              <div className="col-span-full rounded-xl border border-dashed border-zinc-300/70 bg-zinc-50/50 px-6 py-10 text-center text-xs text-fg-subtle dark:border-white/10 dark:bg-white/[0.02]">
                {clis.length === 0
                  ? "No agents enabled yet. Pick CLIs in onboarding or Settings."
                  : "No agents match this filter."}
              </div>
            )}
          </div>
        </Section>

        <details
          className="rounded-xl border border-zinc-200/70 p-3 dark:border-white/10"
          onToggle={(e) => setAccountUsageOpen(e.currentTarget.open)}
        >
          <summary className="cursor-pointer text-sm font-medium">Account usage</summary>
          {accountUsageOpen && <div className="pt-3"><AccountMonitor /></div>}
        </details>
        <details className="space-y-3 rounded-xl border border-zinc-200/70 p-3 dark:border-white/10">
          <summary className="cursor-pointer text-sm font-medium">Tools and diagnostics</summary>
          <Section
            title="Connected tools"
            sub="Available agents and tool connections"
            open={agentsOpen}
            onToggle={() => setAgentsOpen((o) => !o)}
          >
            <AgentsToolsPanel />
          </Section>

          <Section
            title="Session artifacts"
            sub="Files produced by this chat"
            open={artifactsOpen}
            onToggle={() => setArtifactsOpen((o) => !o)}
          >
            <ArtifactsPanel activeSessionId={activeSessionId} />
          </Section>

          <Section
            title="Runtime logs"
            sub="Recent output from an open CLI"
            open={logsOpen}
            onToggle={() => setLogsOpen((o) => !o)}
          >
            <RuntimeLogPanel workspacePath={workspacePath} runtimeId={clis.find((c) => c.runtimeId)?.runtimeId} />
          </Section>

          <Section
            title="Workspace Context"
            sub="Files shared with agents for this project"
            open={ctxOpen}
            onToggle={() => setCtxOpen((o) => !o)}
          >
            <div className="h-[480px]">
              <ContextDropzone
                files={files}
                setFiles={setFiles}
                agentCount={clis.length}
                onResync={onResyncShared}
                onDeleteFile={handleDeleteShared}
              />
            </div>
          </Section>
        </details>
      </div>
    </div>
  );
});

function Section({
  title,
  sub,
  open,
  onToggle,
  right,
  children,
}: {
  title: string;
  sub: string;
  open: boolean;
  onToggle: () => void;
  right?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className="overflow-hidden rounded-xl border border-line bg-surface-panel">
      <div className="flex w-full items-center gap-3 pr-4 sm:pr-5">
        <button
          type="button"
          aria-expanded={open}
          onClick={onToggle}
          className="flex min-w-0 flex-1 items-center justify-between gap-3 py-3 pl-4 text-left sm:pl-5"
        >
          <span className="min-w-0">
            <span className="block text-ui tracking-tight text-fg">{title}</span>
            <span className="block truncate font-mono text-2xs text-fg-subtle">{sub}</span>
          </span>
          <ChevronDown
            className={`h-3.5 w-3.5 text-fg-subtle transition ${open ? "rotate-180" : ""}`}
          />
        </button>
        {right}
      </div>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            className="overflow-hidden"
          >
            <div className="border-t border-zinc-200/70 p-3 dark:border-white/[0.05] sm:p-4">{children}</div>
          </motion.div>
        )}
      </AnimatePresence>
    </section>
  );
}
