import { useState } from "react";
import {
  FolderOpen,
  LayoutGrid,
  ListChecks,
  Maximize,
  Play,
  Plus,
  Terminal as TerminalIcon,
} from "lucide-react";
import { TerminalCard, type CliRuntime } from "./TerminalCard";
import { ContextDropzone, type CtxFile } from "./ContextDropzone";
import { QuotaBar, useQuota } from "./QuotaBar";
import { apiFetch } from "../lib/api";

export function AgentPanelsPane({
  clis,
  workingAgents,
  parallelism = 4,
  activeSessionId = null,
  focusedAgentId,
  onSelectAgent,
  onRuntime,
  onReviewOutputs,
  reviewing = false,
  files = [],
  setFiles,
  onResyncShared,
  onOpenSettings,
}: {
  clis: CliRuntime[];
  workingAgents: ReadonlySet<string>;
  parallelism?: number;
  activeSessionId?: number | null;
  focusedAgentId?: string | null;
  onSelectAgent?: (id: string) => void;
  onRuntime?: (providerId: number | undefined, runtimeId: number | undefined) => void;
  onReviewOutputs?: (agentSlugs?: string[]) => void;
  reviewing?: boolean;
  files?: CtxFile[];
  setFiles?: React.Dispatch<React.SetStateAction<CtxFile[]>>;
  onResyncShared?: () => void;
  onOpenSettings?: () => void;
}) {
  const [layout, setLayout] = useState<"tabs" | "grid">("tabs");
  const [showContext, setShowContext] = useState(false);
  const [signals, setSignals] = useState<Record<string, number>>({});
  const quota = useQuota(30_000);

  const activeRuntimes = clis.filter((c) => c.runtimeId != null).length;
  const effectiveFocus =
    (focusedAgentId && clis.find((c) => c.id.toLowerCase() === focusedAgentId.toLowerCase())?.id) ||
    clis[0]?.id ||
    null;

  const slots = Math.max(0, parallelism - activeRuntimes);
  const startShells = () => {
    const pending = clis.filter(c => c.runtimeId == null).slice(0, slots);
    setSignals(previous => {
      const next = { ...previous };
      for (const cli of pending) next[cli.id] = (previous[cli.id] || 0) + 1;
      return next;
    });
  };

  const handleDeleteShared = async (file: CtxFile) => {
    if (!file.id) return false;
    const res = await apiFetch(`/workspace/shared?path=${encodeURIComponent(file.id)}`, {
      method: "DELETE",
    });
    if (!res.ok) return false;
    onResyncShared?.();
    return true;
  };

  return (
    <div className="console-pane flex h-full min-h-0 flex-col">
      <div className="console-tools">
        <div className="console-count">
          <TerminalIcon size={16} aria-hidden="true" />
          <strong>Terminals</strong>
          <span>{activeRuntimes} open</span>
        </div>
        <div className="console-actions">
          {clis.length > 1 && activeRuntimes < clis.length && slots > 0 && (
            <button type="button" onClick={startShells} title="Open local shells up to your parallel limit">
              <Play size={13} /> Open {slots >= clis.length - activeRuntimes ? "all" : slots}
            </button>
          )}
          {onReviewOutputs && (
            <button type="button" onClick={() => onReviewOutputs()} disabled={reviewing || activeSessionId == null}
              title="Review agent output and the Git diff in chat">
              <ListChecks size={15} /> {reviewing ? "Reviewing…" : "Review"}
            </button>
          )}
          <button type="button" onClick={() => setShowContext(s => !s)} aria-expanded={showContext} title="Shared project files">
            <FolderOpen size={14} /> Context{files.length > 0 && " (" + files.length + ")"}
          </button>
          {clis.length > 1 && (
            <button type="button" aria-pressed={layout === "grid"}
              aria-label="Show multiple terminals" title={layout === "grid" ? "Focus one terminal" : "Show multiple terminals"}
              onClick={() => setLayout(layout === "grid" ? "tabs" : "grid")}>
              {layout === "grid" ? <Maximize size={15} /> : <LayoutGrid size={15} />}
            </button>
          )}
        </div>
      </div>
      {clis.length > 0 && (
        <div className="console-tabs" role="group" aria-label="Agent terminals">
          {clis.map((c, index) => {
            const busy = workingAgents.has(c.id);
            const open = c.runtimeId != null;
            const selected = layout === "tabs" && effectiveFocus === c.id;
            const state = busy ? "Agent working" : open ? "Shell open" : "Shell closed";
            return (
              <button key={c.id} type="button" aria-pressed={selected}
                aria-label={c.name + " · " + state} title={state}
                onKeyDown={event => {
                  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                  event.preventDefault();
                  const offset = event.key === "ArrowRight" ? 1 : -1;
                  const target = (index + offset + clis.length) % clis.length;
                  const button = event.currentTarget.parentElement?.querySelectorAll("button")[target];
                  button?.focus();
                  button?.click();
                }}
                onClick={() => { onSelectAgent?.(c.id); setLayout("tabs"); }}>
                <span className={busy ? "busy" : open ? "connected" : ""} />
                {c.name}{busy && <small>Working</small>}
              </button>
            );
          })}
        </div>
      )}

      {/* Optional collapsible shared context drawer */}
      {showContext && setFiles && (
        <div className="h-[240px] shrink-0 border-b border-zinc-200 bg-white p-2.5 dark:border-zinc-800 dark:bg-[#0F1116]">
          <ContextDropzone
            files={files}
            setFiles={setFiles}
            agentCount={clis.length}
            onResync={onResyncShared}
            onDeleteFile={handleDeleteShared}
          />
        </div>
      )}

      {/* Live agent terminal panels */}
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {clis.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center rounded-xl border border-dashed border-zinc-300 bg-white p-8 text-center dark:border-zinc-800 dark:bg-[#111318]">
            <TerminalIcon className="h-6 w-6 text-zinc-400" />
            <p className="mt-2.5 text-[13px] font-medium text-zinc-900 dark:text-zinc-100">
              Connect your first agent
            </p>
            <p className="mt-1 max-w-xs text-[12px] text-zinc-500">
              Choose a CLI in Settings → Providers. Open a shell here whenever you need to run a command.
            </p>
            {onOpenSettings && (
              <button
                type="button"
                onClick={onOpenSettings}
                className="mt-3 inline-flex items-center gap-1.5 rounded-md bg-zinc-900 px-3 py-1.5 text-[12px] font-medium text-white hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
              >
                <Plus className="h-3.5 w-3.5" />
                Open settings
              </button>
            )}
          </div>
        ) : (
          <div
            className={
              layout === "tabs"
                ? "flex h-full flex-col"
                : "console-grid grid gap-3"
            }
          >
            {clis.map((c) => {
              const hiddenInTabs = layout === "tabs" && effectiveFocus !== c.id;
              const qId = c.id in quota ? c.id : c.id.toLowerCase();
              const qs = quota[qId];
              const handedOff = qs?.status === "preempt" || qs?.status === "exhausted";
              // Keep mounted (display:none when unfocused in tab mode) so active xterm buffers & WS stay live!
              return (
                <div
                  key={c.id}
                  className={`${hiddenInTabs ? "hidden" : "flex flex-col"} ${layout === "tabs" ? "h-full min-h-0 flex-1" : ""
                    }`}
                >
                  <TerminalCard
                    cli={c}
                    onRuntime={onRuntime}
                    lazyConnect
                    compact
                    visible={!hiddenInTabs}
                    connectSignal={signals[c.id] ?? 0}
                    sessionId={activeSessionId}
                    spawnAllowed={activeRuntimes < parallelism || c.runtimeId != null}
                    highlighted={focusedAgentId?.toLowerCase() === c.id.toLowerCase()}
                    onReviewAgent={(slug) => onReviewOutputs?.([slug])}
                  />
                  {qs && (
                    <div className="mt-1 rounded-lg border border-zinc-200 bg-white px-3 py-1.5 dark:border-zinc-800 dark:bg-[#111318]">
                      <QuotaBar providerId={qId} quota={quota} showHandedOff={handedOff} />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

