import { useCallback, useEffect, useState } from "react";
import { ArrowUp, Check, Folder, FolderGit2, HardDrive, Loader2, X } from "lucide-react";
import { apiFetch } from "../lib/api";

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

  const loadDir = useCallback(async (targetPath?: string) => {
    setLoading(true);
    setError("");
    try {
      const qs = targetPath ? `?path=${encodeURIComponent(targetPath)}` : "";
      const res = await apiFetch(`/workspace/browse-dirs${qs}`, {
        cache: "no-store",
        timeoutMs: 8000,
      });
      if (!res.ok) throw new Error("Could not list local folders.");
      const payload = (await res.json()) as BrowsePayload;
      setData(payload);
      setFilter("");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load folders.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    void loadDir(initialPath?.trim() || undefined);
  }, [open, initialPath, loadDir]);

  if (!open) return null;

  const visibleDirs = (data?.dirs ?? []).filter((d) =>
    !filter.trim() || d.name.toLowerCase().includes(filter.trim().toLowerCase()),
  );

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[1px]"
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
            <h3 className="text-[13.5px] font-semibold text-zinc-900 dark:text-zinc-100">
              Choose project folder
            </h3>
            <p className="mt-0.5 truncate font-mono text-[10.5px] text-zinc-500">
              {data?.current || "Loading…"}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close folder picker"
            className="rounded-md p-1 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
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
              className="inline-flex items-center gap-1 rounded-md border border-zinc-200 bg-white px-2 py-1 text-[11px] font-medium text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200"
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
              className="rounded-md border border-zinc-200 bg-white px-2 py-1 text-[11px] text-zinc-600 hover:bg-zinc-100 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300"
            >
              {q.label}
            </button>
          ))}
          {(data?.roots ?? []).length > 1 &&
            (data?.roots ?? []).map((root) => (
              <button
                key={root}
                type="button"
                onClick={() => void loadDir(root)}
                className="inline-flex items-center gap-1 rounded-md border border-zinc-200 bg-white px-2 py-1 font-mono text-[10.5px] text-zinc-600 hover:bg-zinc-100 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300"
              >
                <HardDrive className="h-2.5 w-2.5" />
                {root.replace(/\\$/, "")}
              </button>
            ))}
        </div>

        {/* Filter bar */}
        <div className="border-b border-zinc-200 px-4 py-2 dark:border-zinc-800">
          <input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Filter folders in current directory…"
            className="w-full rounded-md border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-[12px] text-zinc-900 outline-none focus:border-violet-500 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100"
          />
        </div>

        {/* Subdirectory list */}
        <div className="min-h-[240px] flex-1 overflow-y-auto px-2 py-2">
          {loading ? (
            <div className="flex items-center justify-center gap-2 py-12 font-mono text-[11.5px] text-zinc-500">
              <Loader2 className="h-4 w-4 animate-spin" />
              Reading folders…
            </div>
          ) : error ? (
            <div className="px-3 py-6 text-center text-[12px] text-rose-600 dark:text-rose-300">
              {error}
            </div>
          ) : visibleDirs.length === 0 ? (
            <div className="px-3 py-8 text-center text-[12px] text-zinc-500">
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
                    className="flex min-w-0 flex-1 items-center gap-2 text-left text-[12.5px] text-zinc-800 dark:text-zinc-200"
                  >
                    {dir.is_git ? (
                      <FolderGit2 className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                    ) : (
                      <Folder className="h-4 w-4 shrink-0 text-zinc-400" />
                    )}
                    <span className="truncate">{dir.name}</span>
                    {dir.is_git && (
                      <span className="rounded bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[9.5px] text-emerald-700 dark:text-emerald-300">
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
                    className="ml-2 shrink-0 rounded border border-zinc-200 bg-white px-2 py-0.5 text-[11px] font-medium text-zinc-700 opacity-0 transition hover:bg-zinc-900 hover:text-white group-hover:opacity-100 focus:opacity-100 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-100 dark:hover:text-zinc-900"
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
          <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-zinc-500">
            {data?.is_git && (
              <span className="inline-flex items-center gap-1 rounded bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[10px] text-emerald-700 dark:text-emerald-300">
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
              className="rounded-md border border-zinc-200 px-3 py-1.5 text-[12px] text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={!data?.current}
              onClick={() => {
                if (data?.current) {
                  onSelect(data.current);
                  onClose();
                }
              }}
              className="rounded-md bg-zinc-900 px-3.5 py-1.5 text-[12px] font-medium text-white hover:bg-zinc-800 disabled:opacity-40 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
            >
              Use this folder
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
