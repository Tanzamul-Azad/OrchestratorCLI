import { useRef, useState } from "react";
import { useStore } from "./store";
import { mapSharedFilesToCtx, type SharedContextFileDto } from "../lib/workspaceContext";
import { motion, AnimatePresence } from "motion/react";
import {
  ChevronDown,
  FileText,
  Lock,
  RefreshCw,
  Upload,
  X,
  FileCog,
  Check,
} from "lucide-react";
import { apiFetch } from "../lib/api";
import { toast } from "sonner";

export type CtxFile = {
  id: string;
  name: string;
  size: string;
  status: "synced" | "syncing" | "stale";
  agents: number;
  source: "user" | "orchestrator";
  pinned?: boolean;
};

async function uploadSharedFile(file: File, workspacePath: string): Promise<SharedContextFileDto> {
  const form = new FormData();
  form.append("file", file);
  form.append("workspace_path", workspacePath);
  const res = await apiFetch("/workspace/shared", { method: "POST", body: form, timeoutMs: 30_000 });
  if (!res.ok) {
    throw new Error(`Upload failed (${res.status})`);
  }
  return res.json();
}

async function uploadSharedFiles(
  files: File[],
  workspacePath: string,
  setFiles: React.Dispatch<React.SetStateAction<CtxFile[]>>,
  agentCount: number,
  onResync?: () => void,
) {
  const batch = Date.now();
  const placeholders: CtxFile[] = files.map((f, i) => ({
    id: "pending:" + batch + ":" + i,
    name: f.name,
    size: `${(f.size / 1024).toFixed(1)} kb`,
    status: "syncing",
    agents: agentCount,
    source: "user",
  }));
  setFiles((p) => [...placeholders, ...p]);
  for (let i = 0; i < files.length; i++) {
    try {
      const saved = await uploadSharedFile(files[i], workspacePath);
      const [uploaded] = mapSharedFilesToCtx([saved], agentCount);
      const id = placeholders[i].id;
      setFiles((p) => {
        if (!p.some((f) => f.id === id)) return p;
        return p.filter((f) => f.id !== uploaded.id).map((f) => f.id === id ? uploaded : f);
      });
    } catch (e: any) {
      const id = placeholders[i].id;
      setFiles((p) =>
        p.map((f) => (f.id === id ? { ...f, status: "stale" as const } : f)),
      );
      toast.error(`Failed to upload file "${files[i].name}".`);
    }
  }
  onResync?.();
}

export function ContextDropzone({
  files,
  setFiles,
  collapsed,
  onToggle,
  agentCount = 0,
  onResync,
  onDeleteFile,
}: {
  files: CtxFile[];
  setFiles: React.Dispatch<React.SetStateAction<CtxFile[]>>;
  collapsed?: boolean;
  onToggle?: () => void;
  agentCount?: number;
  onResync?: () => void;
  onDeleteFile?: (file: CtxFile) => Promise<boolean> | boolean;
}) {
  const { workspace } = useStore();
  const fileInput = useRef<HTMLInputElement>(null);
  const upload = (list: FileList) => {
    if (!workspace?.path) {
      toast.error("Open a project before uploading shared files.");
      return;
    }
    const names = new Set(files.map((file) => file.id.toLowerCase()));
    const selected = Array.from(list).filter((file) => {
      const name = file.name.toLowerCase();
      const storedName = /\.(js|py|sh|ps1|bat|cmd|exe|com|pif|scr|vbs|jar|msi|dll)$/.test(name) ? name + ".txt" : name;
      if (names.has(storedName) && !window.confirm("Replace the existing shared file " + storedName + "?")) return false;
      names.add(storedName);
      return true;
    });
    if (selected.length) void uploadSharedFiles(selected, workspace.path, setFiles, agentCount, onResync);
  };
  const [drag, setDrag] = useState(false);
  const [filter, setFilter] = useState<"all" | "user" | "orch">("all");

  const visible = files.filter((f) =>
    filter === "all" ? true : filter === "user" ? f.source === "user" : f.source === "orchestrator"
  );

  const headerContent = (
    <>
      <div className="flex items-center gap-2">
        <span className="font-medium text-2xs tracking-[0.22em] text-fg-subtle">
          Workspace Context
        </span>
        <span className="rounded-md border border-emerald-300/40 bg-emerald-50 px-1.5 py-0.5 font-mono text-2xs text-emerald-700 dark:border-emerald-400/20 dark:bg-emerald-400/10 dark:text-emerald-300">
          shared · {agentCount > 0 ? `${agentCount} agents` : "workspace folder"}
        </span>
      </div>
      {onToggle && (
        <ChevronDown
          className={`h-3.5 w-3.5 text-fg-subtle transition ${collapsed ? "" : "rotate-180"}`}
        />
      )}
    </>
  );

  return (
    <div className="flex h-full flex-col overflow-hidden rounded-lg border border-line bg-surface-panel">
      {onToggle ? (
        <button
          type="button"
          onClick={onToggle}
          className="flex items-center justify-between border-b border-zinc-200/70 px-4 py-3 text-left dark:border-white/[0.06]"
        >
          {headerContent}
        </button>
      ) : (
        <div className="flex items-center justify-between border-b border-zinc-200/70 px-4 py-3 text-left dark:border-white/[0.06]">
          {headerContent}
        </div>
      )}

      {!collapsed && (
        <>
          <div className="flex items-center gap-1 border-b border-zinc-200/70 px-3 py-2 dark:border-white/[0.06]">
            {(
              [
                ["all", "All"],
                ["user", "User"],
                ["orch", "Orchestrator"],
              ] as const
            ).map(([k, l]) => (
              <button
                key={k}
                type="button"
                onClick={() => setFilter(k)}
                className={`rounded-md px-2 py-0.5 font-mono text-2xs transition ${
                  filter === k
                    ? "bg-zinc-900 text-white dark:bg-white dark:text-zinc-900"
                    : "text-fg-subtle hover:bg-surface-hover"
                }`}
              >
                {l}
              </button>
            ))}
            <button
              type="button"
              onClick={() => onResync?.()}
              className="ml-auto flex items-center gap-1 text-2xs text-fg-subtle hover:text-zinc-700 dark:hover:text-zinc-200"
            >
              <RefreshCw className="h-3 w-3" />
              Resync
            </button>
          </div>

          <label
            role="button"
            tabIndex={0}
            aria-label="Upload shared files"
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                fileInput.current?.click();
              }
            }}
            onDragOver={(e) => {
              e.preventDefault();
              setDrag(true);
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                setDrag(false);
              }
            }}
            onDrop={(e) => {
              e.preventDefault();
              setDrag(false);
              upload(e.dataTransfer.files);
            }}
            className={`m-3 flex cursor-pointer flex-col items-center justify-center gap-1.5 rounded-lg border border-dashed py-2 transition ${
              drag
                ? "border-violet-400 bg-violet-50 dark:bg-violet-400/[0.06]"
                : "border-zinc-300/70 bg-zinc-50/50 hover:border-zinc-400 dark:border-white/[0.08] dark:bg-white/[0.015] dark:hover:border-white/[0.18]"
            }`}
          >
            <input
              ref={fileInput}
              type="file"
              multiple
              className="hidden"
              onChange={(e) => {
                if (e.target.files?.length) {
                  upload(e.target.files);
                  e.target.value = "";
                }
              }}
            />
            <Upload className="h-4 w-4 text-fg-subtle" />
            <div className="text-xs text-fg-muted">Drop context files</div>
            <div className="font-mono text-2xs text-fg-subtle">
              skill.md · plan.md · code snippets
            </div>
          </label>

          <div className="min-h-12 flex-1 space-y-1.5 overflow-y-auto px-3 pb-3">
            {visible.length === 0 && (
              <div className="rounded-lg border border-dashed border-zinc-300/70 px-4 py-8 text-center text-xs text-fg-subtle dark:border-white/10">
                No files in <span className="font-mono">shared/</span> yet. Add{" "}
                <span className="font-mono">skill.md</span>,{" "}
                <span className="font-mono">plan.md</span>, etc. under your workspace.
              </div>
            )}
            <AnimatePresence>
              {visible.map((f) => (
                <motion.div
                  key={f.id}
                  layout
                  initial={{ opacity: 0, y: -6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, x: 20 }}
                  className={`group flex items-center gap-2 rounded-lg border px-2.5 py-2 ${
                    f.source === "orchestrator"
                      ? "border-accent-line bg-accent-soft"
                      : "border-zinc-200/70 bg-white dark:border-white/[0.05] dark:bg-white/[0.02]"
                  }`}
                >
                  {f.source === "orchestrator" ? (
                    <FileCog aria-label="Generated by Orchestrator" className="h-3.5 w-3.5 text-accent-fg" />
                  ) : (
                    <FileText className="h-3.5 w-3.5 text-fg-subtle" />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate font-mono text-xs text-fg">
                        {f.name}
                      </span>
                      {f.pinned && <Lock className="h-2.5 w-2.5 text-fg-subtle" />}
                      <span className="font-mono text-2xs text-fg-subtle">{f.size}</span>
                    </div>
                    <div className="mt-0.5 flex items-center gap-1.5">
                      {f.status === "synced" && (
                        <>
                          <Check className="h-2.5 w-2.5 text-emerald-700 dark:text-emerald-400" />
                          <span className="font-mono text-2xs text-emerald-600 dark:text-emerald-400">
                            synced · {f.agents} agents
                          </span>
                        </>
                      )}
                      {f.status === "syncing" && (
                        <>
                          <span className="h-1.5 w-1.5 rounded-full bg-amber-400 motion-safe:animate-pulse" />
                          <span className="font-mono text-2xs text-amber-600 dark:text-amber-300">
                            propagating…
                          </span>
                        </>
                      )}
                      {f.status === "stale" && (
                        <>
                          <span className="h-1.5 w-1.5 rounded-full bg-rose-500" />
                          <span className="font-mono text-2xs text-rose-600 dark:text-rose-300">
                            stale · resync
                          </span>
                        </>
                      )}
                      {f.source === "orchestrator" && (
                        <span className="font-medium ml-auto rounded border border-violet-200/70 bg-white/60 px-1 text-2xs text-violet-700 dark:border-violet-400/20 dark:bg-violet-400/10 dark:text-violet-300">
                          auto
                        </span>
                      )}
                    </div>
                  </div>
                  {!f.pinned && f.status !== "syncing" && (
                    <button
                      type="button"
                      aria-label={`Remove ${f.name}`}
                      onClick={async () => {
                        if (f.status !== "stale" && onDeleteFile) {
                          if (!window.confirm("Delete shared/" + f.id + " from the workspace? This cannot be undone.")) return;
                          const ok = await Promise.resolve(onDeleteFile(f)).catch(() => false);
                          if (!ok) {
                            toast.error("Failed to delete file.");
                            return;
                          }
                        }
                        setFiles((p) => p.filter((x) => x.id !== f.id));
                      }}
                      className="rounded p-1 text-fg-subtle opacity-0 transition hover:bg-zinc-100 hover:text-zinc-700 focus-visible:opacity-100 group-hover:opacity-100 dark:hover:bg-white/5 dark:hover:text-zinc-200"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  )}
                </motion.div>
              ))}
            </AnimatePresence>
          </div>
        </>
      )}
    </div>
  );
}
