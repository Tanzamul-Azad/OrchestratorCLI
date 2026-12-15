import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  FileCode2,
  Folder,
  FolderOpen,
  MessageSquarePlus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
} from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "../lib/api";
import { gitStatusPoller } from "../lib/appPollers";

type TreeEntry = {
  name: string;
  path: string;
  is_dir: boolean;
  size_bytes: number;
};

type FileContentResp = {
  path: string;
  size_bytes: number;
  binary: boolean;
  too_large: boolean;
  content: string;
  revision?: string;
  modified_at: string;
};

// Keep drafts in memory across tab changes. Never put project contents in localStorage.
const drafts = new Map<string, { file: FileContentResp; draft: string }>();
const lastOpen = new Map<string, string>();
function warnBeforeExit(e: BeforeUnloadEvent) {
  if (drafts.size) { e.preventDefault(); e.returnValue = true; }
}
function updateDraft(key: string, file: FileContentResp, draft: string) {
  if (file.content === draft) drafts.delete(key);
  else drafts.set(key, { file, draft });
  if (drafts.size) window.addEventListener("beforeunload", warnBeforeExit);
  else window.removeEventListener("beforeunload", warnBeforeExit);
}

export function FileBrowserPanel({
  workspacePath,
  request,
  onRequestHandled,
  onAskAboutFile,
}: {
  workspacePath?: string;
  request: { path: string } | null;
  onRequestHandled: (request: null) => void;
  onAskAboutFile?: (relPath: string) => void;
}) {
  const [treeMap, setTreeMap] = useState<Record<string, TreeEntry[]>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [filter, setFilter] = useState("");
  const [activePath, setActivePath] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [fileMeta, setFileMeta] = useState<FileContentResp | null>(null);
  const [conflict, setConflict] = useState(false);
  const operation = useRef(0);
  const restoring = useRef(true);
  const workspace = workspacePath ?? "";
  const fileKey = useCallback((path: string) => workspace + "\0" + path, [workspace]);
  const [loadingFile, setLoadingFile] = useState(false);
  const [saving, setSaving] = useState(false);
  const [treeLoading, setTreeLoading] = useState(false);
  const editorRef = useRef<HTMLTextAreaElement | null>(null);
  const gutterRef = useRef<HTMLDivElement | null>(null);

  const loadFolder = useCallback(async (relPath: string) => {
    if (!relPath) setTreeLoading(true);
    try {
      const res = await apiFetch(`/workspace/files/tree?path=${encodeURIComponent(relPath)}`, {
        cache: "no-store",
        timeoutMs: 8000,
      });
      if (!res.ok) return;
      const data = await res.json();
      setTreeMap((prev) => ({ ...prev, [relPath]: data.entries ?? [] }));
    } catch {
      // ignore transient errors
    } finally {
      if (!relPath) setTreeLoading(false);
    }
  }, []);

  useEffect(() => {
    setTreeMap({});
    setExpanded({});
    void loadFolder("");
  }, [workspacePath, loadFolder]);

  const openFile = useCallback(async (relPath: string, reload = false) => {
    const id = ++operation.current;
    const key = fileKey(relPath);
    const pending = drafts.get(key);
    if (pending && reload && !window.confirm("Discard this draft and load the latest file from disk?")) return;
    setLoadingFile(true);
    try {
      let data: FileContentResp;
      if (pending && !reload) {
        data = pending.file;
      } else {
        const res = await apiFetch(`/workspace/files/content?path=${encodeURIComponent(relPath)}`, {
          cache: "no-store",
          timeoutMs: 8000,
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          throw new Error(err.detail || "Could not open file");
        }
        data = await res.json();
      }
      if (id !== operation.current) return;
      if (reload) updateDraft(key, data, data.content);
      lastOpen.set(workspace, relPath);
      setActivePath(relPath);
      setDraft(pending && !reload ? pending.draft : data.content);
      setFileMeta(data);
      setConflict(false);
      // Auto-expand ancestor folders for visibility.
      const parts = relPath.split("/");
      if (parts.length > 1) {
        let acc = "";
        for (let i = 0; i < parts.length - 1; i++) {
          acc = acc ? `${acc}/${parts[i]}` : parts[i];
          const dirPath = acc;
          setExpanded((prev) => ({ ...prev, [dirPath]: true }));
          void loadFolder(dirPath);
        }
      }
    } catch (e) {
      if (id === operation.current) toast.error(e instanceof Error ? e.message : "Could not open file.");
    } finally {
      if (id === operation.current) setLoadingFile(false);
    }
  }, [loadFolder, fileKey, workspace]);

  useEffect(() => {
    if (saving) return;
    const path = request?.path ?? (restoring.current && lastOpen.get(workspace));
    restoring.current = false;
    if (request) onRequestHandled(null);
    if (path) void openFile(path);
  }, [request, openFile, workspace, onRequestHandled, saving]);

  const dirty = !!fileMeta?.revision && draft !== fileMeta.content;
  const edit = (value: string) => {
    if (!activePath || !fileMeta || saving) return;
    updateDraft(fileKey(activePath), fileMeta, value);
    setDraft(value);
  };

  const saveFile = useCallback(async () => {
    if (!activePath || !fileMeta?.revision || !dirty || saving || loadingFile || conflict) return;
    setSaving(true);
    try {
      const res = await apiFetch("/workspace/files/content", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: activePath, content: draft, revision: fileMeta.revision }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        if (res.status === 409) setConflict(true);
        throw new Error(err.detail || "Failed to save file");
      }
      const saved = await res.json();
      const key = fileKey(activePath);
      if (drafts.get(key)?.draft === draft) updateDraft(key, fileMeta, fileMeta.content);
      setFileMeta({ ...fileMeta, content: draft, revision: saved.revision });
      toast.success(`Saved ${activePath}`, { duration: 1800 });
      gitStatusPoller.refresh();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not save file.");
    } finally {
      setSaving(false);
    }
  }, [activePath, dirty, draft, saving, loadingFile, fileMeta, fileKey, conflict]);

  const toggleDir = (dirPath: string) => {
    setExpanded((prev) => {
      const next = !prev[dirPath];
      if (next && !treeMap[dirPath]) void loadFolder(dirPath);
      return { ...prev, [dirPath]: next };
    });
  };

  const lineCount = useMemo(() => Math.max(1, draft.split("\n").length), [draft]);
  const q = filter.trim().toLowerCase();

  const renderEntries = (dirPath: string, depth: number): React.ReactNode => {
    const entries = treeMap[dirPath] ?? [];
    return entries
      .filter((entry) => !q || entry.is_dir || entry.name.toLowerCase().includes(q) || entry.path.toLowerCase().includes(q))
      .map((entry) => {
        const isOpen = Boolean(expanded[entry.path]);
        const isSelected = activePath === entry.path;
        return (
          <div key={entry.path}>
            <button
              type="button"
              disabled={saving}
              onClick={() => (entry.is_dir ? toggleDir(entry.path) : void openFile(entry.path))}
              style={{ paddingLeft: `${8 + depth * 12}px` }}
              className={`flex w-full items-center gap-1.5 py-1 pr-2 text-left text-[11.5px] transition ${
                isSelected
                  ? "bg-violet-500/12 font-medium text-violet-800 dark:text-violet-200"
                  : "text-zinc-700 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-900"
              }`}
            >
              {entry.is_dir ? (
                <>
                  {isOpen ? <ChevronDown className="h-3 w-3 shrink-0 text-zinc-400" /> : <ChevronRight className="h-3 w-3 shrink-0 text-zinc-400" />}
                  {isOpen ? <FolderOpen className="h-3.5 w-3.5 shrink-0 text-violet-500/80" /> : <Folder className="h-3.5 w-3.5 shrink-0 text-zinc-400" />}
                </>
              ) : (
                <>
                  <span className="w-3 shrink-0" />
                  <FileCode2 className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
                </>
              )}
              <span className="truncate">{entry.name}</span>
              {drafts.has(fileKey(entry.path)) && <span title="Unsaved draft" className="text-amber-500">●</span>}
            </button>
            {entry.is_dir && isOpen && renderEntries(entry.path, depth + 1)}
          </div>
        );
      });
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-white dark:bg-[#0E1014] lg:flex-row">
      {/* File explorer sidebar */}
      <div className="flex max-h-48 shrink-0 flex-col border-b border-zinc-200 dark:border-zinc-800 lg:max-h-none lg:w-56 lg:border-b-0 lg:border-r">
        <div className="flex items-center gap-1.5 border-b border-zinc-200 px-2 py-1.5 dark:border-zinc-800">
          <Search className="h-3 w-3 shrink-0 text-zinc-400" />
          <input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Filter files…"
            className="min-w-0 flex-1 bg-transparent text-[11.5px] text-zinc-800 outline-none placeholder:text-zinc-400 dark:text-zinc-200"
          />
          <button
            type="button"
            onClick={() => void loadFolder("")}
            title="Refresh explorer"
            className="rounded p-1 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
          >
            <RefreshCw className={`h-3 w-3 ${treeLoading ? "animate-spin" : ""}`} />
          </button>
        </div>
        <div className="flex-1 overflow-y-auto py-1">
          {(treeMap[""] ?? []).length === 0 && !treeLoading ? (
            <p className="px-3 py-4 text-[11px] text-zinc-500">No files found.</p>
          ) : (
            renderEntries("", 0)
          )}
        </div>
      </div>

      {/* Inline code viewer / editor */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {activePath ? (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-200 bg-zinc-50/70 px-3 py-1.5 text-[11px] dark:border-zinc-800 dark:bg-[#111318]">
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="truncate font-mono text-zinc-800 dark:text-zinc-200">{activePath}</span>
                {dirty && <span className="h-2 w-2 shrink-0 rounded-full bg-amber-500" title="Unsaved changes" />}
              </div>
              <div className="flex items-center gap-1.5">
                {onAskAboutFile && (
                  <button
                    type="button"
                    onClick={() => onAskAboutFile(activePath)}
                    className="inline-flex items-center gap-1 rounded border border-zinc-200 bg-white px-2 py-0.5 text-[10.5px] text-zinc-700 hover:bg-zinc-100 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300"
                  >
                    <MessageSquarePlus className="h-3 w-3" /> Ask AI
                  </button>
                )}
                {(dirty || conflict) && (
                  <button
                    type="button"
                    disabled={loadingFile || saving}
                    onClick={() => void openFile(activePath, true)}
                    className="inline-flex items-center gap-1 rounded border border-zinc-200 bg-white px-2 py-0.5 text-[10.5px] text-zinc-600 hover:bg-zinc-100 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-400"
                  >
                    <RotateCcw className="h-3 w-3" /> Reload
                  </button>
                )}
                <button
                  type="button"
                  disabled={!dirty || saving || loadingFile || conflict}
                  onClick={() => void saveFile()}
                  className="inline-flex items-center gap-1 rounded bg-violet-700 px-2.5 py-0.5 text-[10.5px] font-medium text-white hover:bg-violet-600 disabled:opacity-40"
                >
                  <Save className="h-3 w-3" /> {saving ? "Saving…" : "Save"}
                </button>
              </div>
            </div>
            {conflict && (
              <div role="alert" className="bg-amber-100 px-3 py-2 text-xs text-amber-950">
                The file changed on disk. Copy your draft before reloading.
                <button className="ml-2 underline" onClick={() => { editorRef.current?.focus(); editorRef.current?.select(); }}>Select draft</button>
              </div>
            )}
            {loadingFile ? (
              <div className="p-4 text-xs text-zinc-500">Loading file…</div>
            ) : fileMeta?.binary ? (
              <div className="p-4 text-xs text-zinc-500">Binary file ({fileMeta.size_bytes.toLocaleString()} bytes) — text editing unavailable.</div>
            ) : fileMeta?.too_large ? (
              <div className="p-4 text-xs text-zinc-500">File is larger than 512 KB ({fileMeta.size_bytes.toLocaleString()} bytes).</div>
            ) : (
              <div className="flex min-h-0 flex-1 overflow-hidden font-mono text-[12px] leading-5">
                <div
                  ref={gutterRef}
                  aria-hidden
                  className="select-none overflow-hidden border-r border-zinc-200 bg-zinc-50 px-2.5 py-3 text-right text-[11px] tabular-nums text-zinc-400 dark:border-zinc-800 dark:bg-[#0B0D11] dark:text-zinc-600"
                >
                  {Array.from({ length: lineCount }, (_, idx) => (
                    <div key={idx}>{idx + 1}</div>
                  ))}
                </div>
                <textarea
                  ref={editorRef}
                  value={draft}
                  spellCheck={false}
                  readOnly={saving || !fileMeta?.revision}
                  onChange={(e) => edit(e.target.value)}
                  onScroll={(e) => {
                    if (gutterRef.current) gutterRef.current.scrollTop = e.currentTarget.scrollTop;
                  }}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
                      e.preventDefault();
                      void saveFile();
                    } else if (e.key === "Tab") {
                      e.preventDefault();
                      const el = e.currentTarget;
                      const start = el.selectionStart;
                      const end = el.selectionEnd;
                      const next = draft.slice(0, start) + "  " + draft.slice(end);
                      edit(next);
                      requestAnimationFrame(() => {
                        el.selectionStart = el.selectionEnd = start + 2;
                      });
                    }
                  }}
                  className="min-w-0 flex-1 resize-none overflow-auto whitespace-pre bg-transparent p-3 text-zinc-900 outline-none dark:text-zinc-100"
                />
              </div>
            )}
          </>
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center p-8 text-center text-xs text-zinc-500">
            <FileCode2 className="mb-2 h-5 w-5 text-zinc-400" />
            <p className="font-medium text-zinc-800 dark:text-zinc-200">Select a file to view or edit</p>
            <p className="mt-1 max-w-xs">Click any file in the explorer, in Git Changes, or in an agent answer to open it inline (`Ctrl+S` to save).</p>
          </div>
        )}
      </div>
    </div>
  );
}
