import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowUp, Check, Folder, FolderGit2, HardDrive, Home, Loader2, RefreshCw, X } from "lucide-react";
import { apiFetch } from "../lib/api";
import { parseApiError } from "../lib/apiErrors";

type DirItem = {
  name: string;
  path: string;
  is_git: boolean;
};

type QuickItem = {
  label: string;
  path: string;
};

type BrowsePayload = {
  current: string;
  parent: string | null;
  is_git: boolean;
  dirs: DirItem[];
  roots: string[];
  quick: QuickItem[];
};

export function FolderPickerModal({
  open,
  initialPath,
  onSelect,
  onClose,
}: {
  open: boolean;
  initialPath?: string;
  onSelect: (path: string) => void;
  onClose: () => void;
}) {
  const [data, setData] = useState<BrowsePayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState("");
  const filterInputRef = useRef<HTMLInputElement | null>(null);
  const lastPathRef = useRef<string | undefined>(undefined);
  const requestRef = useRef<AbortController | null>(null);

  const loadDir = useCallback(async (targetPath?: string) => {
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    lastPathRef.current = targetPath;
    setLoading(true);
    setError("");
    try {
      const qs = targetPath ? `?path=${encodeURIComponent(targetPath)}` : "";
      const res = await apiFetch(`/workspace/browse-dirs${qs}`, {
        cache: "no-store",
        timeoutMs: 8000,
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(await parseApiError(res));
      const payload = (await res.json()) as BrowsePayload;
      if (controller.signal.aborted) return;
      setData(payload);
      setFilter("");
    } catch (e) {
      if (controller.signal.aborted) return;
      setError(e instanceof Error ? e.message : "Could not load folders.");
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement;
    setData(null);
    void loadDir(initialPath?.trim() || undefined);
    const frame = requestAnimationFrame(() => filterInputRef.current?.focus());
    return () => {
      requestRef.current?.abort();
      cancelAnimationFrame(frame);
      if (previous instanceof HTMLElement) previous.focus();
    };
  }, [open, initialPath, loadDir]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, onClose]);

  if (!open) return null;

  const visibleDirs = (data?.dirs ?? []).filter((d) =>
    !filter.trim() || d.name.toLowerCase().includes(filter.trim().toLowerCase()),
  );

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Choose project folder"
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[80vh] w-full max-w-xl flex-col overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-2xl dark:border-zinc-800 dark:bg-[#14161F]"
      >
        <div className="flex items-center justify-between border-b border-zinc-200 px-4 py-3 dark:border-zinc-800">
          <div>
            <h3 className="text-ui font-semibold text-fg">
              Choose project folder
            </h3>
            <p className="mt-0.5 truncate font-mono text-2xs text-fg-subtle">
              {data?.current || "Loading…"}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close folder picker"
            className="rounded-md p-1 text-fg-subtle hover:bg-zinc-100 hover:text-zinc-900 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Quick jumps + drives */}
        <div className="flex flex-wrap items-center gap-1.5 border-b border-zinc-200 bg-zinc-50/80 px-4 py-2 dark:border-zinc-800 dark:bg-[#0E1016]">
          {data?.parent && (
            <button
              type="button"
              onClick={() => void loadDir(data.parent!)}
              className="inline-flex items-center gap-1 rounded-md border border-zinc-200 bg-white px-2 py-1 text-xs font-medium text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200"
            >
              <ArrowUp className="h-3 w-3" />
              Up
            </button>
          )}
          {(data?.quick ?? []).map((q) => (
            <button
              key={q.path}
              type="button"
              onClick={() => void loadDir(q.path)}
              className="rounded-md border border-zinc-200 bg-white px-2 py-1 text-xs text-zinc-600 hover:bg-zinc-100 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300"
            >
              {q.label}
            </button>
          ))}
          {(data?.roots ?? []).length > 1 &&
            (data?.roots ?? []).map((root) => {
              const normCurrent = (data?.current ?? "").replace(/\//g, "\\").toLowerCase();
              const normRoot = root.replace(/\//g, "\\").toLowerCase();
              const isActiveDrive = Boolean(normRoot) && normCurrent.startsWith(normRoot);
              return (
                <button
                  key={root}
                  type="button"
                  aria-pressed={isActiveDrive}
                  onClick={() => void loadDir(root)}
                  className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 font-mono text-2xs transition ${
                    isActiveDrive
                      ? "border-accent-line bg-accent-soft font-semibold text-accent-fg"
                      : "border-zinc-200 bg-white text-zinc-600 hover:bg-zinc-100 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300"
                  }`}
                >
                  <HardDrive className="h-2.5 w-2.5" />
                  {root.replace(/\\$/, "")}
                </button>
              );
            })}
        </div>

        {/* Filter bar */}
        <div className="border-b border-zinc-200 px-4 py-2 dark:border-zinc-800">
          <input
            ref={filterInputRef}
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            aria-label="Filter folders in current directory"
            placeholder="Filter folders in current directory…"
            className="w-full rounded-md border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-xs text-zinc-900 outline-none focus:border-violet-500 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100"
          />
        </div>

        {/* Subdirectory list */}
        <div className="min-h-[240px] flex-1 overflow-y-auto px-2 py-2">
          {loading ? (
            <div className="flex items-center justify-center gap-2 py-12 font-mono text-xs text-fg-subtle">
              <Loader2 className="h-4 w-4 animate-spin" />
              Reading folders…
            </div>
          ) : error ? (
            <div className="flex flex-col items-center gap-3 px-3 py-8 text-center text-xs text-rose-600 dark:text-rose-300">
              <span>{error}</span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void loadDir(lastPathRef.current)}
                  className="inline-flex items-center gap-1 rounded-md border border-zinc-200 bg-white px-2.5 py-1 text-xs font-medium text-zinc-700 hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
                >
                  <RefreshCw className="h-3 w-3" />
                  Retry
                </button>
                <button
                  type="button"
                  onClick={() => void loadDir(undefined)}
                  className="inline-flex items-center gap-1 rounded-md border border-zinc-200 bg-white px-2.5 py-1 text-xs font-medium text-zinc-700 hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
                >
                  <Home className="h-3 w-3" />
                  Go Home
                </button>
              </div>
            </div>
          ) : visibleDirs.length === 0 ? (
            <div className="px-3 py-8 text-center text-xs text-fg-subtle">
              No subfolders here — click &ldquo;Use this folder&rdquo; to select it.
            </div>
          ) : (
            <div className="space-y-0.5">
              {visibleDirs.map((dir) => (
                <div
                  key={dir.path}
                  className="group flex items-center justify-between rounded-md px-2.5 py-1.5 hover:bg-zinc-100 dark:hover:bg-zinc-800/70"
                >
                  <button
                    type="button"
                    onClick={() => void loadDir(dir.path)}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left text-ui text-fg"
                  >
                    {dir.is_git ? (
                      <FolderGit2 className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                    ) : (
                      <Folder className="h-4 w-4 shrink-0 text-fg-subtle" />
                    )}
                    <span className="truncate">{dir.name}</span>
                    {dir.is_git && (
                      <span className="rounded bg-emerald-500/10 px-1.5 py-0.5 font-mono text-2xs text-emerald-700 dark:text-emerald-300">
                        git
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      onSelect(dir.path);
                      onClose();
                    }}
                    className="ml-2 shrink-0 rounded border border-zinc-200 bg-white px-2 py-0.5 text-xs font-medium text-zinc-700 opacity-0 transition hover:bg-zinc-900 hover:text-white group-hover:opacity-100 focus:opacity-100 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-100 dark:hover:text-zinc-900"
                  >
                    Select
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between border-t border-zinc-200 bg-zinc-50/70 px-4 py-3 dark:border-zinc-800 dark:bg-[#0E1016]">
          <div className="flex min-w-0 items-center gap-1.5 text-xs text-fg-subtle">
            {data?.is_git && (
              <span className="inline-flex items-center gap-1 rounded bg-emerald-500/10 px-1.5 py-0.5 font-mono text-2xs text-emerald-700 dark:text-emerald-300">
                <Check className="h-3 w-3" />
                Git repo
              </span>
            )}
            <span className="truncate font-mono">{data?.current}</span>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-md border border-zinc-200 px-3 py-1.5 text-xs text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={loading || Boolean(error) || !data?.current}
              onClick={() => {
                if (data?.current) {
                  onSelect(data.current);
                  onClose();
                }
              }}
              className="rounded-md bg-zinc-900 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-zinc-800 disabled:opacity-40 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
            >
              Use this folder
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
