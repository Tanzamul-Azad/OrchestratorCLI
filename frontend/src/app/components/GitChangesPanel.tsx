import { useCallback, useEffect, useState } from "react";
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
import { apiFetch } from "../lib/api";
import { gitStatusPoller } from "../lib/appPollers";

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
  const [isRepo, setIsRepo] = useState(true);
  const [branch, setBranch] = useState("");
  const [files, setFiles] = useState<ChangedFile[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [viewStaged, setViewStaged] = useState(false);
  const [diffData, setDiffData] = useState<DiffResponse | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [commitMsg, setCommitMsg] = useState("");
  const [busy, setBusy] = useState<string | null>(null);

  const loadChanges = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiFetch("/workspace/git/changes", { cache: "no-store", timeoutMs: 10_000 });
      if (!res.ok) throw new Error("Could not read git changes");
      const data = await res.json();
      setIsRepo(Boolean(data.is_repo));
      setBranch(data.branch || "");
      const nextFiles: ChangedFile[] = Array.isArray(data.files) ? data.files : [];
      setFiles(nextFiles);
      setSelected((prev) => {
        if (prev && nextFiles.some((f) => f.path === prev)) return prev;
        return nextFiles[0]?.path ?? null;
      });
    } catch {
      toast.error("Failed to load git changes.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadChanges();
  }, [loadChanges, workspacePath]);

  const selectedFile = files.find((f) => f.path === selected) ?? null;

  useEffect(() => {
    if (!selectedFile) {
      setDiffData(null);
      return;
    }
    const showStaged = (viewStaged || !selectedFile.unstaged) && selectedFile.staged && !selectedFile.untracked;
    let cancelled = false;
    setDiffLoading(true);
    void apiFetch(
      `/workspace/git/diff?path=${encodeURIComponent(selectedFile.path)}&staged=${showStaged}`,
      { cache: "no-store", timeoutMs: 10_000 },
    )
      .then(async (res) => {
        if (!res.ok) throw new Error();
        const data = (await res.json()) as DiffResponse;
        if (!cancelled) setDiffData(data);
      })
      .catch(() => {
        if (!cancelled) setDiffData(null);
      })
      .finally(() => {
        if (!cancelled) setDiffLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedFile, viewStaged]);

  const stageFiles = async (paths: string[], unstage: boolean, all = false) => {
    setBusy(all ? (unstage ? "unstage-all" : "stage-all") : paths[0] || "stage");
    try {
      const res = await apiFetch("/workspace/git/stage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paths, unstage, all }),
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
    const prompt = file.untracked
      ? `Delete untracked file "${file.path}"? This cannot be undone.`
      : `Revert all changes in "${file.path}" back to HEAD?`;
    if (!window.confirm(prompt)) return;
    setBusy("revert:" + file.path);
    try {
      const res = await apiFetch("/workspace/git/revert", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: file.path, confirm: true }),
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
    if (!msg) return;
    setBusy("commit");
    try {
      const res = await apiFetch("/workspace/git/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: msg, stage_all: stagedCount === 0 }),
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

  if (!isRepo) {
    return (
      <div className="flex h-full flex-col items-center justify-center p-8 text-center text-xs text-zinc-500">
        <GitBranch className="mb-2 h-5 w-5 text-zinc-400" />
        <p className="font-medium text-zinc-700 dark:text-zinc-300">Not a Git repository</p>
        <p className="mt-1 max-w-xs">Initialize git in this folder to review diffs, revert agent edits, and commit changes.</p>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-white dark:bg-[#0E1014]">
      {/* Compact toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-200 px-3 py-2 dark:border-zinc-800">
        <div className="flex items-center gap-2 text-xs">
          <GitBranch className="h-3.5 w-3.5 text-zinc-400" />
          <span className="font-mono font-medium text-zinc-800 dark:text-zinc-200">{branch || "main"}</span>
          <span className="rounded bg-zinc-100 px-1.5 py-0.5 font-mono text-[10px] text-zinc-600 dark:bg-zinc-900 dark:text-zinc-400">
            {files.length} {files.length === 1 ? "change" : "changes"}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          {files.length > 0 && (
            <>
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void stageFiles([], false, true)}
                className="rounded border border-zinc-200 bg-zinc-50 px-2 py-1 text-[11px] font-medium text-zinc-700 hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800"
              >
                Stage all
              </button>
              {stagedCount > 0 && (
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => void stageFiles([], true, true)}
                  className="rounded border border-zinc-200 bg-zinc-50 px-2 py-1 text-[11px] text-zinc-600 hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-400"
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
            className="rounded border border-zinc-200 bg-white p-1 text-zinc-500 hover:bg-zinc-50 hover:text-zinc-900 dark:border-zinc-800 dark:bg-zinc-900 dark:hover:text-zinc-100"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          </button>
        </div>
      </div>

      {/* Commit bar */}
      {files.length > 0 && (
        <div className="flex items-center gap-2 border-b border-zinc-200 bg-zinc-50/60 px-3 py-2 dark:border-zinc-800 dark:bg-[#111318]">
          <input
            value={commitMsg}
            onChange={(e) => setCommitMsg(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && commitMsg.trim()) {
                e.preventDefault();
                void handleCommit();
              }
            }}
            placeholder={
              stagedCount > 0
                ? `Commit message (${stagedCount} staged)…`
                : "Commit message (will stage all changes)…"
            }
            className="min-w-0 flex-1 rounded-md border border-zinc-200 bg-white px-2.5 py-1.5 text-xs text-zinc-900 outline-none focus:border-violet-500 dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-100"
          />
          <button
            type="button"
            disabled={!commitMsg.trim() || busy !== null}
            onClick={() => void handleCommit()}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-zinc-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-zinc-800 disabled:opacity-40 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
          >
            <GitCommitHorizontal className="h-3.5 w-3.5" />
            {busy === "commit" ? "Committing…" : stagedCount > 0 ? "Commit" : "Stage & commit"}
          </button>
        </div>
      )}

      {files.length === 0 && !loading ? (
        <div className="flex flex-1 flex-col items-center justify-center p-8 text-center text-xs text-zinc-500">
          <Check className="mb-2 h-5 w-5 text-emerald-500" />
          <p className="font-medium text-zinc-800 dark:text-zinc-200">Working tree clean</p>
          <p className="mt-1">Any files edited by your agents will appear here with line-by-line diffs.</p>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
          {/* File list */}
          <div className="max-h-48 shrink-0 overflow-y-auto border-b border-zinc-200 dark:border-zinc-800 lg:max-h-none lg:w-64 lg:border-b-0 lg:border-r">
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
                  <span className={`w-3 shrink-0 font-mono text-[10.5px] font-bold ${badge.cls}`}>
                    {badge.label}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium">{name}</div>
                    {dir && <div className="truncate font-mono text-[10px] text-zinc-400">{dir}</div>}
                  </div>
                  {f.staged && (
                    <span className="rounded bg-emerald-500/15 px-1 font-mono text-[9px] text-emerald-700 dark:text-emerald-300">
                      staged
                    </span>
                  )}
                  {(f.additions > 0 || f.deletions > 0) && (
                    <span className="shrink-0 font-mono text-[10px] tabular-nums">
                      {f.additions > 0 && <span className="text-emerald-600 dark:text-emerald-400">+{f.additions}</span>}
                      {f.deletions > 0 && <span className="ml-1 text-rose-600 dark:text-rose-400">-{f.deletions}</span>}
                    </span>
                  )}
                  <div className="hidden shrink-0 items-center gap-0.5 group-hover:flex">
                    <button
                      type="button"
                      title={f.staged && !f.unstaged ? "Unstage file" : "Stage file"}
                      onClick={(e) => {
                        e.stopPropagation();
                        void stageFiles([f.path], f.staged && !f.unstaged);
                      }}
                      className="rounded p-1 text-zinc-500 hover:bg-zinc-200 hover:text-zinc-900 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
                    >
                      {f.staged && !f.unstaged ? <Minus className="h-3 w-3" /> : <Plus className="h-3 w-3" />}
                    </button>
                    <button
                      type="button"
                      title={f.untracked ? "Delete untracked file" : "Revert changes"}
                      onClick={(e) => {
                        e.stopPropagation();
                        void revertFile(f);
                      }}
                      className="rounded p-1 text-zinc-500 hover:bg-rose-500/15 hover:text-rose-600 dark:hover:text-rose-400"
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
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-200 bg-zinc-50/70 px-3 py-1.5 text-[11px] dark:border-zinc-800 dark:bg-[#111318]">
                <span className="truncate font-mono text-zinc-800 dark:text-zinc-200">{selectedFile.path}</span>
                <div className="flex items-center gap-1.5">
                  {selectedFile.staged && selectedFile.unstaged && (
                    <div className="flex rounded border border-zinc-200 bg-white p-0.5 text-[10px] dark:border-zinc-800 dark:bg-zinc-900">
                      <button
                        type="button"
                        onClick={() => setViewStaged(false)}
                        className={`rounded px-1.5 py-0.5 ${!viewStaged ? "bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900" : "text-zinc-500"}`}
                      >
                        Unstaged
                      </button>
                      <button
                        type="button"
                        onClick={() => setViewStaged(true)}
                        className={`rounded px-1.5 py-0.5 ${viewStaged ? "bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900" : "text-zinc-500"}`}
                      >
                        Staged
                      </button>
                    </div>
                  )}
                  {onOpenFile && !selectedFile.worktree_status.includes("D") && (
                    <button
                      type="button"
                      onClick={() => onOpenFile(selectedFile.path)}
                      className="inline-flex items-center gap-1 rounded border border-zinc-200 bg-white px-2 py-0.5 text-[10.5px] text-zinc-700 hover:bg-zinc-100 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300"
                    >
                      <FileCode2 className="h-3 w-3" /> Edit
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => void stageFiles([selectedFile.path], selectedFile.staged && !selectedFile.unstaged)}
                    className="rounded border border-zinc-200 bg-white px-2 py-0.5 text-[10.5px] text-zinc-700 hover:bg-zinc-100 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300"
                  >
                    {selectedFile.staged && !selectedFile.unstaged ? "Unstage" : "Stage"}
                  </button>
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => void revertFile(selectedFile)}
                    className="inline-flex items-center gap-1 rounded border border-rose-500/30 bg-rose-500/10 px-2 py-0.5 text-[10.5px] text-rose-700 hover:bg-rose-500/20 dark:text-rose-300"
                  >
                    <RotateCcw className="h-3 w-3" />
                    {selectedFile.untracked ? "Delete" : "Revert"}
                  </button>
                </div>
              </div>
            )}
            <div className="flex-1 overflow-auto font-mono text-[11.5px] leading-5">
              {diffLoading ? (
                <div className="p-4 text-xs text-zinc-500">Loading diff…</div>
              ) : !diffData ? (
                <div className="p-4 text-xs text-zinc-500">Select a file to inspect its changes.</div>
              ) : diffData.binary ? (
                <div className="p-4 text-xs text-zinc-500">Binary file changed — preview unavailable.</div>
              ) : !diffData.diff.trim() ? (
                <div className="p-4 text-xs text-zinc-500">No textual diff in this view.</div>
              ) : (
                <pre className="min-w-max py-2">
                  {diffData.diff.split("\n").map((line, i) => {
                    const isAdd = line.startsWith("+") && !line.startsWith("+++");
                    const isDel = line.startsWith("-") && !line.startsWith("---");
                    const isHunk = line.startsWith("@@");
                    const isMeta = line.startsWith("diff --git") || line.startsWith("index ") || line.startsWith("---") || line.startsWith("+++");
                    const cls = isAdd
                      ? "bg-emerald-500/12 text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-200"
                      : isDel
                      ? "bg-rose-500/12 text-rose-800 dark:bg-rose-500/15 dark:text-rose-200"
                      : isHunk
                      ? "bg-violet-500/10 text-violet-700 dark:text-violet-300"
                      : isMeta
                      ? "text-zinc-400"
                      : "text-zinc-700 dark:text-zinc-300";
                    return (
                      <div key={i} className={`px-3 ${cls}`}>
                        {line || " "}
                      </div>
                    );
                  })}
                </pre>
              )}
              {diffData?.truncated && (
                <div className="border-t border-zinc-200 px-3 py-2 text-[11px] text-amber-600 dark:border-zinc-800 dark:text-amber-400">
                  Diff truncated at 250 KB for responsiveness.
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
