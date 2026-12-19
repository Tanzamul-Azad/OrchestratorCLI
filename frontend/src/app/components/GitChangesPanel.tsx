import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  FileCode2,
  GitBranch,
  GitCommitHorizontal,
  Minus,
  Plus,
  RefreshCw,
  RotateCcw,
  Undo2,
} from "lucide-react";
import { toast } from "sonner";
import { parseDiffLines } from "../lib/studioText";
import { apiFetch } from "../lib/api";
import { buttonClass } from "./ui/button";
import { fieldClass } from "./ui/field";
import { gitStatusPoller } from "../lib/appPollers";
import { useSharedPoller } from "../lib/sharedPoller";
import { formatShortcut } from "../lib/shortcuts";

type ChangedFile = {
  path: string;
  old_path?: string | null;
  index_status: string;
  worktree_status: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
  additions: number;
  deletions: number;
};

type DiffResponse = {
  path: string;
  staged: boolean;
  untracked: boolean;
  binary: boolean;
  truncated: boolean;
  diff: string;
};

const DiffView = memo(function DiffView({
  diffData,
  diffLoading,
  diffError,
  scrollKey,
}: {
  diffData: DiffResponse | null;
  diffLoading: boolean;
  diffError: boolean;
  scrollKey: string;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = 0;
      scrollRef.current.scrollLeft = 0;
    }
  }, [scrollKey]);

  const parsedLines = useMemo(
    () => (diffData && !diffData.binary && diffData.diff.trim() ? parseDiffLines(diffData.diff) : []),
    [diffData],
  );

  return (
    <div ref={scrollRef} className="flex-1 overflow-auto font-mono text-xs leading-5">
      {diffLoading ? (
        <div className="p-4 text-xs text-fg-subtle">Loading diff…</div>
      ) : diffError ? (
        <p role="alert" className="p-4 text-xs text-rose-700 dark:text-rose-300">Could not load this diff. Refresh Git status to try again.</p>
      ) : !diffData ? (
        <div className="p-4 text-xs text-fg-subtle">Select a file to inspect its changes.</div>
      ) : diffData.binary ? (
        <div className="p-4 text-xs text-fg-subtle">Binary file changed — preview unavailable.</div>
      ) : parsedLines.length === 0 ? (
        <div className="p-4 text-xs text-fg-subtle">No textual diff in this view.</div>
      ) : (
        <pre className="min-w-max py-2">
          {parsedLines.map((line, i) => {
            const cls =
              line.kind === "add"
                ? "bg-emerald-500/12 text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-200"
                : line.kind === "del"
                ? "bg-rose-500/12 text-rose-800 dark:bg-rose-500/15 dark:text-rose-200"
                : line.kind === "hunk"
                ? "bg-violet-500/10 text-violet-700 dark:text-violet-300"
                : line.kind === "meta"
                ? "text-fg-subtle"
                : "text-fg-muted";
            return (
              <div key={i} className={`flex px-2 ${cls}`}>
                <span
                  aria-hidden
                  className="w-10 shrink-0 select-none pr-2 text-right text-2xs tabular-nums text-fg-subtle/70"
                >
                  {line.oldNum ?? ""}
                </span>
                <span
                  aria-hidden
                  className="w-10 shrink-0 select-none border-r border-line/60 pr-2 text-right text-2xs tabular-nums text-fg-subtle/70"
                >
                  {line.newNum ?? ""}
                </span>
                <span className="pl-2.5">{line.text || " "}</span>
              </div>
            );
          })}
        </pre>
      )}
      {diffData?.truncated && (
        <div className="border-t border-zinc-200 px-3 py-2 text-xs text-amber-600 dark:border-zinc-800 dark:text-amber-400">
          Only part of this diff is shown. Open the file to review the rest.
        </div>
      )}
    </div>
  );
});

function statusBadge(f: ChangedFile) {
  if (f.untracked) return { label: "U", cls: "text-emerald-600 dark:text-emerald-400" };
  const code = f.worktree_status || f.index_status || "M";
  if (code === "A") return { label: "A", cls: "text-emerald-600 dark:text-emerald-400" };
  if (code === "D") return { label: "D", cls: "text-rose-600 dark:text-rose-400" };
  if (code === "R") return { label: "R", cls: "text-sky-600 dark:text-sky-400" };
  return { label: "M", cls: "text-amber-600 dark:text-amber-400" };
}

function splitPath(rel: string) {
  const idx = rel.lastIndexOf("/");
  if (idx === -1) return { dir: "", name: rel };
  return { dir: rel.slice(0, idx + 1), name: rel.slice(idx + 1) };
}

export function GitChangesPanel({
  workspacePath,
  onOpenFile,
}: {
  workspacePath?: string;
  onOpenFile?: (relPath: string) => void;
}) {
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [diffError, setDiffError] = useState(false);
  const [isRepo, setIsRepo] = useState(true);
  const [branch, setBranch] = useState("");
  const [files, setFiles] = useState<ChangedFile[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [viewStaged, setViewStaged] = useState(false);
  const [diffData, setDiffData] = useState<DiffResponse | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [commitMsg, setCommitMsg] = useState("");
  const [busy, setBusy] = useState<string | null>(null);

  const { snap: gitSnap } = useSharedPoller(gitStatusPoller);
  const prevGitSnapRef = useRef(gitSnap);
  const changesAbortRef = useRef<AbortController | null>(null);

  const loadChanges = useCallback(async (opts?: { silent?: boolean }) => {
    changesAbortRef.current?.abort();
    const ctrl = new AbortController();
    changesAbortRef.current = ctrl;
    if (!opts?.silent) setLoading(true);
    try {
      const res = await apiFetch("/workspace/git/changes", {
        cache: "no-store",
        timeoutMs: 10_000,
        signal: ctrl.signal,
      });
      if (!res.ok) throw new Error("Could not read git changes");
      const data = await res.json();
      if (ctrl.signal.aborted) return;
      setLoadError(false);
      setIsRepo(Boolean(data.is_repo));
      setBranch(data.branch || "");
      const nextFiles: ChangedFile[] = Array.isArray(data.files) ? data.files : [];
      setFiles(nextFiles);
      setSelected((prev) => {
        if (prev && nextFiles.some((f) => f.path === prev)) return prev;
        return nextFiles[0]?.path ?? null;
      });
    } catch (err) {
      if (ctrl.signal.aborted) return;
      setLoadError(true);
    } finally {
      if (!ctrl.signal.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    setFiles([]);
    setSelected(null);
    setDiffData(null);
    setViewStaged(false);
    setCommitMsg("");
    setBranch("");
    setIsRepo(true);
    void loadChanges();
    return () => {
      changesAbortRef.current?.abort();
    };
  }, [loadChanges, workspacePath]);

  useEffect(() => {
    if (prevGitSnapRef.current === gitSnap) return;
    prevGitSnapRef.current = gitSnap;
    if (gitSnap) {
      void loadChanges({ silent: true });
    }
  }, [gitSnap, loadChanges]);

  const selectedFile = files.find((f) => f.path === selected) ?? null;
  const showStagedDiff = Boolean(
    selectedFile &&
      (viewStaged || !selectedFile.unstaged) &&
      selectedFile.staged &&
      !selectedFile.untracked,
  );

  useEffect(() => {
    if (!selectedFile) {
      setDiffData(null);
      setDiffLoading(false);
      return;
    }
    const ctrl = new AbortController();
    setDiffLoading(true);
    setDiffError(false);
    void apiFetch(
      `/workspace/git/diff?path=${encodeURIComponent(selectedFile.path)}&staged=${showStagedDiff}`,
      { cache: "no-store", timeoutMs: 10_000, signal: ctrl.signal },
    )
      .then(async (res) => {
        if (!res.ok) throw new Error();
        const data = (await res.json()) as DiffResponse;
        if (!ctrl.signal.aborted) {
          setDiffData((prev) => prev?.path === data.path && prev.staged === data.staged &&
            prev.diff === data.diff && prev.binary === data.binary && prev.truncated === data.truncated ? prev : data);
        }
      })
      .catch(() => {
        if (!ctrl.signal.aborted) {
          setDiffData(null);
          setDiffError(true);
        }
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setDiffLoading(false);
      });
    return () => {
      ctrl.abort();
    };
  }, [selectedFile, showStagedDiff]);

  const displayedDiff = diffData?.path === selectedFile?.path && diffData?.staged === showStagedDiff ? diffData : null;
  const actionsDisabled = busy !== null || loadError || loading;

  const stageFiles = async (paths: string[], unstage: boolean, all = false) => {
    if (actionsDisabled) return;
    setBusy(all ? (unstage ? "unstage-all" : "stage-all") : paths[0] || "stage");
    try {
      const res = await apiFetch("/workspace/git/stage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspace_path: workspacePath, paths, unstage, all }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.detail || "Git stage failed");
      }
      await loadChanges();
      gitStatusPoller.refresh();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not update staging.");
    } finally {
      setBusy(null);
    }
  };

  const revertFile = async (file: ChangedFile) => {
    if (actionsDisabled) return;
    const prompt = file.untracked
      ? `Delete untracked file "${file.path}"? This cannot be undone.`
      : `Revert all changes in "${file.path}" back to HEAD?`;
    if (!window.confirm(prompt)) return;
    setBusy("revert:" + file.path);
    try {
      const res = await apiFetch("/workspace/git/revert", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspace_path: workspacePath, path: file.path, confirm: true }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.detail || "Could not revert file");
      }
      toast.success(file.untracked ? `Removed ${file.path}` : `Reverted ${file.path}`);
      await loadChanges();
      gitStatusPoller.refresh();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not revert file.");
    } finally {
      setBusy(null);
    }
  };

  const stagedCount = files.filter((f) => f.staged).length;

  const handleCommit = async () => {
    const msg = commitMsg.trim();
    if (!msg || actionsDisabled) return;
    setBusy("commit");
    try {
      const res = await apiFetch("/workspace/git/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspace_path: workspacePath, message: msg, stage_all: stagedCount === 0 }),
        timeoutMs: 35_000,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.detail || "Commit failed");
      toast.success(`Committed ${data.commit_hash ? `(${data.commit_hash})` : ""}`);
      setCommitMsg("");
      await loadChanges();
      gitStatusPoller.refresh();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Commit failed.");
    } finally {
      setBusy(null);
    }
  };

  if (loadError) {
    return (
      <div role="alert" className="flex h-full flex-col items-center justify-center gap-2 p-8 text-center text-xs text-fg-muted">
        Could not read Git changes.
        <button type="button" disabled={loading} className={buttonClass("secondary", "sm")} onClick={() => void loadChanges()}>
          Retry
        </button>
      </div>
    );
  }

  if (!isRepo) {
    return (
      <div className="flex h-full flex-col items-center justify-center p-8 text-center text-xs text-fg-subtle">
        <GitBranch className="mb-2 h-5 w-5 text-fg-subtle" />
        <p className="font-medium text-fg-muted">Not a Git repository</p>
        <p className="mt-1 max-w-xs">Initialize git in this folder to review diffs, revert agent edits, and commit changes.</p>
      </div>
    );
  }

  const commitShortcut = formatShortcut("⌘ ↵");

  return (
    <div className="flex h-full min-h-0 flex-col bg-white dark:bg-[#0E1014]">
      {/* Compact toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-200 px-3 py-2 dark:border-zinc-800">
        <div className="flex items-center gap-2 text-xs">
          <GitBranch className="h-3.5 w-3.5 text-fg-subtle" />
          <span className="font-mono font-medium text-fg">{branch || "main"}</span>
          <span className="rounded bg-zinc-100 px-1.5 py-0.5 font-mono text-2xs text-zinc-600 dark:bg-zinc-900 dark:text-zinc-400">
            {files.length} {files.length === 1 ? "change" : "changes"}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          {files.length > 0 && (
            <>
              <button
                type="button"
                disabled={actionsDisabled}
                onClick={() => void stageFiles([], false, true)}
                className={buttonClass("secondary", "sm")}
              >
                Stage all
              </button>
              {stagedCount > 0 && (
                <button
                  type="button"
                  disabled={actionsDisabled}
                  onClick={() => void stageFiles([], true, true)}
                  className={buttonClass("secondary", "sm")}
                >
                  Unstage all
                </button>
              )}
            </>
          )}
          <button
            type="button"
            onClick={() => void loadChanges()}
            title="Refresh git status"
            aria-label="Refresh git status"
            className={buttonClass("secondary", "icon-sm")}
          >
            <RefreshCw className={`size-3.5 ${loading ? "motion-safe:animate-spin" : ""}`} />
          </button>
        </div>
      </div>

      {/* Commit bar */}
      {files.length > 0 && (
        <div className="flex items-center gap-2 border-b border-zinc-200 bg-zinc-50/60 px-3 py-2 dark:border-zinc-800 dark:bg-[#111318]">
          <input
            value={commitMsg}
            disabled={busy === "commit"}
            maxLength={2000}
            aria-label="Commit message"
            onChange={(e) => setCommitMsg(e.target.value)}
            onKeyDown={(e) => {
              if (!e.repeat && !e.nativeEvent.isComposing && (e.metaKey || e.ctrlKey) && e.key === "Enter" && commitMsg.trim()) {
                e.preventDefault();
                void handleCommit();
              }
            }}
            placeholder={
              stagedCount > 0
                ? `Commit message (${stagedCount} staged) · ${commitShortcut}`
                : `Commit message (will stage all) · ${commitShortcut}`
            }
            className={fieldClass + " h-8 min-w-0 flex-1 text-xs"}
          />
          <button
            type="button"
            disabled={!commitMsg.trim() || actionsDisabled}
            onClick={() => void handleCommit()}
            title={`Commit (${commitShortcut})`}
            className={buttonClass("inverse", "md", "shrink-0 text-xs")}
          >
            <GitCommitHorizontal className="h-3.5 w-3.5" />
            {busy === "commit" ? "Committing…" : stagedCount > 0 ? "Commit" : "Stage & commit"}
            <span className="hidden font-mono text-2xs opacity-70 sm:inline">{commitShortcut}</span>
          </button>
        </div>
      )}

      {files.length === 0 && !loading ? (
        <div className="flex flex-1 flex-col items-center justify-center p-8 text-center text-xs text-fg-subtle">
          <Check className="mb-2 h-5 w-5 text-emerald-700 dark:text-emerald-400" />
          <p className="font-medium text-fg">Working tree clean</p>
          <p className="mt-1">Any files edited by your agents will appear here with line-by-line diffs.</p>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
          {/* File list */}
          <div className="max-h-48 shrink-0 overflow-y-auto border-b border-line lg:max-h-none lg:w-64 lg:border-b-0 lg:border-r">
            {files.map((f) => {
              const badge = statusBadge(f);
              const { dir, name } = splitPath(f.path);
              const active = selected === f.path;
              return (
                <div
                  key={f.path}
                  onClick={() => {
                    setSelected(f.path);
                    setViewStaged(f.staged && !f.unstaged);
                  }}
                  className={`group flex cursor-pointer items-center gap-1.5 border-b border-zinc-100 px-2.5 py-1.5 text-xs transition dark:border-zinc-800/60 ${
                    active
                      ? "bg-violet-500/10 text-zinc-950 dark:text-zinc-100"
                      : "text-zinc-700 hover:bg-zinc-50 dark:text-zinc-300 dark:hover:bg-zinc-900/60"
                  }`}
                >
                  <span className={`w-3 shrink-0 font-mono text-2xs font-bold ${badge.cls}`}>
                    {badge.label}
                  </span>
                  <button type="button" className="min-w-0 flex-1 text-left" aria-label={"View diff for " + f.path} aria-pressed={active}>
                    <span className="block truncate font-medium">{name}</span>
                    {dir && <span className="block truncate font-mono text-2xs text-fg-subtle">{dir}</span>}
                  </button>
                  {f.staged && (
                    <span className="rounded bg-emerald-500/15 px-1 font-mono text-2xs text-emerald-700 dark:text-emerald-300">
                      {f.unstaged ? "partial" : "staged"}
                    </span>
                  )}
                  {(f.additions > 0 || f.deletions > 0) && (
                    <span className="shrink-0 font-mono text-2xs tabular-nums">
                      {f.additions > 0 && <span className="text-emerald-600 dark:text-emerald-400">+{f.additions}</span>}
                      {f.deletions > 0 && <span className="ml-1 text-rose-600 dark:text-rose-400">-{f.deletions}</span>}
                    </span>
                  )}
                  <div className="flex shrink-0 items-center gap-0.5 opacity-0 focus-within:opacity-100 group-hover:opacity-100">
                    {(f.unstaged || f.untracked || !f.staged) && (
                      <button
                        type="button"
                        disabled={actionsDisabled}
                        title="Stage file"
                        aria-label={`Stage ${f.path}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          void stageFiles([f.path], false);
                        }}
                        className="rounded-sm p-1 text-fg-subtle hover:bg-surface-hover hover:text-fg"
                      >
                        <Plus className="h-3 w-3" />
                      </button>
                    )}
                    {f.staged && (
                      <button
                        type="button"
                        disabled={actionsDisabled}
                        title="Unstage file"
                        aria-label={`Unstage ${f.path}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          void stageFiles([f.path], true);
                        }}
                        className="rounded-sm p-1 text-fg-subtle hover:bg-surface-hover hover:text-fg"
                      >
                        <Minus className="h-3 w-3" />
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={actionsDisabled}
                      title={f.untracked ? "Delete untracked file" : "Revert changes"}
                      aria-label={f.untracked ? `Delete ${f.path}` : `Revert ${f.path}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        void revertFile(f);
                      }}
                      className="rounded p-1 text-fg-subtle hover:bg-rose-500/15 hover:text-rose-600 dark:hover:text-rose-400"
                    >
                      <Undo2 className="h-3 w-3" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Unified diff viewer */}
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            {selectedFile && (
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-200 bg-zinc-50/70 px-3 py-1.5 text-xs dark:border-zinc-800 dark:bg-[#111318]">
                <span className="truncate font-mono text-fg">{selectedFile.path}</span>
                <div className="flex items-center gap-1.5">
                  {selectedFile.staged && selectedFile.unstaged && (
                    <div className="flex rounded border border-zinc-200 bg-white p-0.5 text-2xs dark:border-zinc-800 dark:bg-zinc-900">
                      <button
                        type="button"
                        onClick={() => setViewStaged(false)}
                        className={`rounded px-1.5 py-0.5 ${!viewStaged ? "bg-surface-selected font-medium text-accent-fg" : "text-fg-subtle hover:text-fg"}`}
                      >
                        Unstaged
                      </button>
                      <button
                        type="button"
                        onClick={() => setViewStaged(true)}
                        className={`rounded px-1.5 py-0.5 ${viewStaged ? "bg-surface-selected font-medium text-accent-fg" : "text-fg-subtle hover:text-fg"}`}
                      >
                        Staged
                      </button>
                    </div>
                  )}
                  {onOpenFile && !selectedFile.worktree_status.includes("D") && !selectedFile.index_status.includes("D") && (
                    <button
                      type="button"
                      onClick={() => onOpenFile(selectedFile.path)}
                      className={buttonClass("secondary", "xs")}
                    >
                      <FileCode2 className="h-3 w-3" /> Edit
                    </button>
                  )}
                  {(selectedFile.unstaged || selectedFile.untracked || !selectedFile.staged) && (
                    <button
                      type="button"
                      disabled={actionsDisabled}
                      onClick={() => void stageFiles([selectedFile.path], false)}
                      className={buttonClass("secondary", "xs")}
                    >
                      Stage
                    </button>
                  )}
                  {selectedFile.staged && (
                    <button
                      type="button"
                      disabled={actionsDisabled}
                      onClick={() => void stageFiles([selectedFile.path], true)}
                      className={buttonClass("secondary", "xs")}
                    >
                      Unstage
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={actionsDisabled}
                    onClick={() => void revertFile(selectedFile)}
                    className={buttonClass("danger", "xs")}
                  >
                    <RotateCcw className="h-3 w-3" />
                    {selectedFile.untracked ? "Delete" : "Revert"}
                  </button>
                </div>
              </div>
            )}
            <DiffView
              diffData={displayedDiff}
              diffLoading={diffLoading && !displayedDiff}
              diffError={Boolean(selectedFile) && diffError}
              scrollKey={`${selectedFile?.path ?? ""}:${showStagedDiff}`}
            />
          </div>
        </div>
      )}
    </div>
  );
}
