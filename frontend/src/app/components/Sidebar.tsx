import { useState, useEffect } from "react";
import {
  ChevronDown,
  Folder,
  FolderOpen,
  FolderPlus,
  Pencil,
  GitBranch,
  Loader2,
  Menu,
  Plus,
  Search,
  Settings as SettingsIcon,
  Terminal as TerminalIcon,
  X,
} from "lucide-react";
import { OrchestratorLogo } from "./OrchestratorLogo";
import { toast } from "sonner";
import { notifySessionsChanged } from "../lib/sessionsBus";
import { apiFetch, healthCheckUrl } from "../lib/api";
import { gitStatusPoller, projectsPoller, type Project } from "../lib/appPollers";
import { useSharedPoller } from "../lib/sharedPoller";
import { usePolling } from "../lib/usePolling";
import { type View } from "./TopBar";

const fmtWhen = (t: number) => {
  const diff = Date.now() - t;
  const m = Math.round(diff / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
};

type OpenProject = (project: Pick<Project, "path" | "name">, chat?: number, fileChat?: boolean) => Promise<boolean>;

export function Sidebar({
  view,
  onView,
  onOpenSettings,
  onNewSession,
  mobileOpen = false,
  onCloseMobile,
  activeSessionId = null,
  onProject,
  projectId,
  activeAgents = [],
  onFocusAgent,
}: {
  view?: View;
  onView?: (v: View) => void;
  onOpenSettings?: () => void;
  onNewSession?: () => void;
  mobileOpen?: boolean;
  onCloseMobile?: () => void;
  activeSessionId?: number | null;
  onProject: OpenProject;
  projectId?: number;
  activeAgents?: { id: string; name: string; live: boolean; executing: boolean }[];
  onFocusAgent?: (slug: string) => void;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const [folded, setFolded] = useState<Record<number, boolean>>({});
  const [adding, setAdding] = useState(false);
  const [folderPath, setFolderPath] = useState("");
  const [editing, setEditing] = useState<number | null>(null);
  const [title, setTitle] = useState("");
  const [gitOpen, setGitOpen] = useState(false);
  const [q, setQ] = useState("");
  const [backendHealthy, setBackendHealthy] = useState(false);
  const [backendLatencyMs, setBackendLatencyMs] = useState<number | null>(null);
  const [gitCmd, setGitCmd] = useState("");
  const [gitOutput, setGitOutput] = useState<string>("");

  const gitWriteCommands = new Set([
    "pull",
    "switch",
    "add",
    "stash",
    "push",
    "commit",
    "checkout",
  ]);

  const catalog = useSharedPoller(projectsPoller);
  const gitStatus = useSharedPoller(gitStatusPoller);
  const git: any = backendHealthy ? gitStatus.snap : null;

  const runGit = async () => {
    if (!gitCmd.trim()) return;
    const raw = gitCmd.trim();
    const cleaned = raw.startsWith("git ") ? raw.slice(4) : raw;
    const subcmd = cleaned.split(/\s+/)[0] || "";
    const needsConfirm = gitWriteCommands.has(subcmd);
    if (needsConfirm && !confirm(`Run git ${subcmd}? This can modify your repo.`)) {
      return;
    }
    try {
      const r = await apiFetch("/workspace/git/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ command: gitCmd, confirm: needsConfirm }),
      });
      if (!r.ok) {
        const detail = await r.text();
        setGitOutput(`error (${r.status}): ${detail}`);
        return;
      }
      const j = await r.json();
      const stdout = j.stdout || "";
      const stderr = j.stderr || j.detail || "";
      setGitOutput(`$ ${j.command || `git ${gitCmd}`}\n${stdout}${stderr ? "\n" + stderr : ""}`);
      setGitCmd("");
    } catch (err) {
      setGitOutput(`error: ${err}`);
    }
  };



  useEffect(() => {
    const mq = window.matchMedia("(max-width: 1120px)");
    const apply = () => setCollapsed(mq.matches);
    apply();
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, []);

  usePolling(async (signal) => {
    const startedAt = performance.now();
    try {
      const response = await apiFetch(healthCheckUrl(), {
        cache: "no-store",
        timeoutMs: 8000,
        signal,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      await response.json();
      setBackendHealthy(true);
      setBackendLatencyMs(Math.max(1, Math.round(performance.now() - startedAt)));
    } catch {
      if (!signal.aborted) {
        setBackendHealthy(false);
        setBackendLatencyMs(null);
      }
    }
  }, 15000);

  const query = q.trim().toLowerCase();
  const projects = catalog?.projects ?? [];
  const current = projects.find(p => p.id === projectId);
  const chats = catalog?.chats ?? [];
  const groups = [...projects];
  if (chats.some(c => c.workspace_id == null)) groups.push({id: 0, name: "Unfiled chats", path: "", is_active: 0});
  const visible = groups.map(project => ({
    project, items: chats.filter(c => (c.workspace_id ?? 0) === project.id &&
      (project.name.toLowerCase().includes(query) || c.title.toLowerCase().includes(query))),
  })).filter(g => g.items.length || (g.project.name.toLowerCase().includes(query) &&
    (g.project.id === projectId || g.project.name !== "workspace")));

  async function open(project: Pick<Project, "path" | "name">, chat?: number, fileChat = false) {
    if (await onProject(project, chat, fileChat)) {
      setAdding(false);
      setFolderPath("");
      setQ("");
      onCloseMobile?.();
    }
  }

  async function addProject() {
    const pick = window.electronAPI?.selectWorkspaceFolder;
    if (!pick) return setAdding(true);
    const path = await pick();
    if (path) await open({path, name: ""});
  }

  async function rename(id: number) {
    if (!title.trim()) return;
    try {
      const res = await apiFetch("/sessions/" + id, {
        method: "PUT", headers: {"Content-Type": "application/json"},
        body: JSON.stringify({title: title.trim()}),
      });
      if (!res.ok) throw new Error();
      setEditing(null);
      notifySessionsChanged();
    } catch { toast.error("Could not rename this chat."); }
  }

  const content = (
    <>
      {/* Brand + Collapse */}
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-zinc-200 px-3 dark:border-zinc-800/80">
        <OrchestratorLogo size={24} />
        <span className="flex-1 text-[13.5px] font-semibold tracking-tight text-zinc-900 dark:text-zinc-100">
          Orchestrator
        </span>
        <button
          type="button"
          onClick={() => (mobileOpen ? onCloseMobile?.() : setCollapsed(true))}
          title="Collapse sidebar"
          className="rounded-md p-1 text-zinc-500 hover:bg-zinc-200/70 hover:text-zinc-900 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
        >
          {mobileOpen ? <X className="h-3.5 w-3.5" /> : <Menu className="h-3.5 w-3.5" />}
        </button>
      </div>

      {/* Primary action: New chat */}
      <div className="shrink-0 space-y-2 border-b border-zinc-200 p-3 dark:border-zinc-800/80">
        <button
          type="button"
          onClick={() => {
            onNewSession?.();
            onCloseMobile?.();
          }}
          className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-zinc-900 px-3 py-2 text-[12px] font-medium text-white transition hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
        >
          <Plus className="h-3.5 w-3.5" />
          New chat
        </button>

        <div className="flex items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-2 dark:border-zinc-800 dark:bg-[#111318]">
          <Search className="h-3 w-3 text-zinc-400" />
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search projects and chats…"
            className="w-full bg-transparent py-1.5 text-[11.5px] text-zinc-800 outline-none placeholder:text-zinc-400 dark:text-zinc-200"
          />
        </div>
      </div>

      {/* Scrollable middle: Agents + Sessions + Git */}
      <div className="flex-1 space-y-3 overflow-y-auto p-3">
        <nav aria-label="Projects" className="mb-6">
          <div className="mb-2 flex items-center justify-between px-1 text-xs font-semibold text-zinc-500">
            Projects
            <button type="button" title="Open project folder" onClick={() => void addProject()}
              className="flex items-center gap-1 rounded-md px-1.5 py-1 font-medium text-indigo-600 hover:bg-indigo-500/10 dark:text-indigo-300">
              <FolderPlus size={14} /> Open
            </button>
          </div>
          {adding && <form className="mb-3 space-y-2 rounded-lg border border-zinc-300 p-2 text-xs dark:border-zinc-700"
            onSubmit={e => { e.preventDefault(); if (folderPath.trim()) void open({path:folderPath.trim(), name:""}); }}>
            <label className="block">Local folder path
              <input autoFocus required value={folderPath} onChange={e => setFolderPath(e.target.value)}
                className="mt-1 block w-full rounded border border-zinc-400/40 bg-transparent p-1.5" />
            </label>
            <div className="flex justify-end gap-3">
              <button type="button" onClick={() => setAdding(false)}>Cancel</button>
              <button className="rounded bg-indigo-600 px-2 py-1 text-white">Open folder</button>
            </div>
          </form>}
          {!visible.length && <p className="p-2 text-xs text-zinc-500">{catalog ? "No matching projects or chats" : "Loading projects…"}</p>}
          {visible.map(({project: p, items}) => {
            const selected = projectId === p.id;
            const show = query || !(folded[p.id] ?? !selected);
            return <div key={p.id} className="mb-2">
              <div className="flex items-center gap-1 rounded-md px-1 py-1 hover:bg-zinc-500/10">
                <button aria-label={"Toggle " + p.name} aria-expanded={Boolean(show)}
                  onClick={() => setFolded({...folded, [p.id]: Boolean(show)})}>
                  <ChevronDown size={14} className={show ? "text-zinc-500" : "-rotate-90 text-zinc-500"} />
                </button>
                <button title={p.path || "Assign an older chat to this project"} type="button"
                  className="flex min-w-0 flex-1 items-center gap-2 py-0.5 text-left text-[13px] font-medium"
                  onClick={() => {
                    setFolded({...folded, [p.id]: !p.id && Boolean(show)});
                    if (p.id) void open(p, items[0]?.id);
                  }}>
                  {selected ? <FolderOpen size={16} className="shrink-0 text-indigo-500" /> : <Folder size={16} className="shrink-0 text-zinc-500" />}
                  <span className="truncate">{p.name}</span>
                </button>
                {items.some(c => c.busy) && <Loader2 aria-label="Running" size={12} className="animate-spin text-emerald-500" />}
                {!!p.id && <button title={"New chat in " + p.name} className="rounded p-1 text-zinc-500 hover:bg-zinc-500/15"
                  onClick={() => {setFolded({...folded,[p.id]:false}); void open(p, 0);}}><Plus size={14}/></button>}
              </div>
              {show && <div className="ml-3 space-y-0.5 border-l border-zinc-300/70 pl-2 dark:border-zinc-800">
                {!items.length && <p className="p-2 text-xs text-zinc-500">No chats yet</p>}
                {items.map(c => editing === c.id ?
                  <form key={c.id} onSubmit={e => { e.preventDefault(); void rename(c.id); }}>
                    <input autoFocus aria-label="Chat title" maxLength={120} value={title} onChange={e => setTitle(e.target.value)}
                      onKeyDown={e => {if (e.key === "Escape") setEditing(null);}}
                      onBlur={() => setEditing(null)}
                      className="w-full rounded border border-indigo-500 bg-transparent p-1.5 text-xs"/>
                  </form> :
                  <div key={c.id} className={"group flex items-center rounded-md px-2 " +
                    (c.id === activeSessionId ? "bg-indigo-500/10 text-indigo-800 dark:text-indigo-200" : "text-zinc-600 hover:bg-zinc-500/10 dark:text-zinc-400")}>
                    <button title={c.title} aria-current={c.id === activeSessionId ? "page" : undefined}
                      className="flex min-w-0 flex-1 items-center gap-2 py-2 text-left text-[12px]"
                      onClick={() => {
                        if (p.id) void open(p, c.id);
                        else if (current && confirm("File this older chat under " + current.path + "? Future tasks will use this folder.")) void open(current,c.id,true);
                      }}>
                      {!!c.busy && <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-emerald-500"/>}
                      <span className="truncate">{c.title}</span>
                    </button>
                    <span className="ml-1 text-[10px] tabular-nums text-zinc-500 group-hover:hidden group-focus-within:hidden">{fmtWhen(Date.parse(c.updated_at))}</span>
                    <button title="Rename chat" className="w-0 overflow-hidden text-zinc-500 group-hover:w-5 group-focus-within:w-5"
                      onClick={() => {setEditing(c.id); setTitle(c.title);}}><Pencil size={13}/></button>
                  </div>)}
              </div>}
            </div>;
          })}
        </nav>
        {/* Active CLI Agents quick-focus list */}
        <div>
          <div className="mb-1.5 flex items-center justify-between px-1">
            <span className="font-mono text-[10px] uppercase tracking-wider text-zinc-500">
              CLI Panels
            </span>
            <button
              type="button"
              onClick={() => {
                onOpenSettings?.();
                onCloseMobile?.();
              }}
              className="font-mono text-[10px] text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-200"
            >
              Manage
            </button>
          </div>
          <div className="space-y-1">
            {activeAgents.length === 0 ? (
              <div className="rounded-md border border-dashed border-zinc-200 px-2.5 py-2 text-[11px] text-zinc-500 dark:border-zinc-800">
                No agents enabled.
              </div>
            ) : (
              activeAgents.map((a) => (
                <button
                  key={a.id}
                  type="button"
                  onClick={() => {
                    onFocusAgent?.(a.id);
                    onCloseMobile?.();
                  }}
                  className="flex w-full items-center justify-between rounded-md border border-zinc-200/80 bg-white px-2.5 py-1.5 text-left transition hover:border-zinc-300 dark:border-zinc-800/80 dark:bg-[#111318] dark:hover:border-zinc-700"
                >
                  <div className="flex items-center gap-2">
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${
                        a.executing
                          ? "bg-emerald-500 animate-pulse"
                          : a.live
                          ? "bg-emerald-500"
                          : "bg-zinc-400"
                      }`}
                    />
                    <span className="text-[12px] font-medium text-zinc-800 dark:text-zinc-200">
                      {a.name}
                    </span>
                  </div>
                  <span className="font-mono text-[9.5px] text-zinc-500">
                    {a.executing ? "agent working" : a.live ? "shell open" : "shell closed"}
                  </span>
                </button>
              ))
            )}
          </div>
        </div>

        {/* Git quick control */}
        <div className="overflow-hidden rounded-lg border border-zinc-200 bg-zinc-50/50 dark:border-zinc-800/80 dark:bg-[#101217]">
          <button
            type="button"
            onClick={() => setGitOpen((o) => !o)}
            className="flex w-full items-center justify-between px-2.5 py-2"
          >
            <div className="flex items-center gap-1.5">
              <GitBranch className="h-3 w-3 text-zinc-400" />
              <span className="font-mono text-[10px] uppercase tracking-wider text-zinc-500">
                Git
              </span>
              {git?.is_repo && (
                <span className="font-mono text-[9.5px] text-zinc-500">
                  · {(git.files_changed ?? 0) === 0 ? "clean" : `${git.files_changed} dirty`}
                </span>
              )}
            </div>
            <ChevronDown
              className={`h-3.5 w-3.5 text-zinc-400 transition ${gitOpen ? "rotate-0" : "-rotate-90"}`}
            />
          </button>
          {gitOpen && (
            <div className="space-y-2 border-t border-zinc-200 p-2.5 dark:border-zinc-800/80">
              {backendHealthy && git?.error ? (
                <button
                  type="button"
                  onClick={onOpenSettings}
                  className="w-full rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-1.5 text-[11px] font-medium text-amber-700 dark:text-amber-300"
                >
                  Set workspace folder
                </button>
              ) : (
                <>
                  <GitField label="Branch" value={git?.branch ?? "—"} mono />
                  <GitField label="HEAD" value={git?.head_short ?? "—"} mono />
                  {git?.head_subject && <GitField label="Last" value={git.head_subject} truncate />}
                  {git?.github_url && (
                    <div className="flex flex-wrap gap-2 text-[11px] text-blue-700 dark:text-blue-300">
                      <a href={git.github_url} target="_blank" rel="noreferrer" className="hover:underline">GitHub repository</a>
                      <a href={git.github_url + "/pulls"} target="_blank" rel="noreferrer" className="hover:underline">Pull requests</a>
                    </div>
                  )}
                  <div className="flex items-center gap-1 rounded-md border border-zinc-200 bg-white px-2 dark:border-zinc-800 dark:bg-black/40">
                    <span className="font-mono text-[11px] text-zinc-400">$</span>
                    <input
                      value={gitCmd}
                      onChange={(e) => setGitCmd(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          void runGit();
                        }
                      }}
                      placeholder="git status / diff / log…"
                      className="flex-1 bg-transparent py-1.5 font-mono text-[10.5px] text-zinc-800 outline-none placeholder:text-zinc-400 dark:text-zinc-200"
                    />
                  </div>
                  {gitOutput && (
                    <pre className="max-h-28 overflow-auto rounded border border-zinc-200 bg-[#0B0D11] p-2 font-mono text-[10px] leading-snug text-zinc-200 dark:border-zinc-800">
                      {gitOutput}
                    </pre>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Footer: Backend health */}
      <div className="shrink-0 border-t border-zinc-200 p-3 dark:border-zinc-800/80">
        <div className="flex items-center justify-between rounded-md border border-zinc-200 bg-white px-2.5 py-2 dark:border-zinc-800 dark:bg-[#111318]">
          <div className="flex items-center gap-2">
            <span
              className={`h-2 w-2 rounded-full ${
                backendHealthy ? "bg-emerald-500" : "bg-rose-500"
              }`}
            />
            <span className="text-[11.5px] font-medium text-zinc-800 dark:text-zinc-200">
              {backendHealthy ? "Local engine ready" : "Backend offline"}
            </span>
          </div>
          <span className="font-mono text-[10px] tabular-nums text-zinc-500">
            {backendLatencyMs ? `${backendLatencyMs}ms` : "—"}
          </span>
        </div>
      </div>
    </>
  );

  return (
    <>
      {mobileOpen && (
        <>
          <div
            onClick={onCloseMobile}
            className="fixed inset-0 z-40 bg-black/50 backdrop-blur-xs md:hidden"
          />
          <aside className="fixed inset-y-0 left-0 z-50 flex w-[280px] flex-col border-r border-zinc-200 bg-zinc-50 dark:border-zinc-800 dark:bg-[#0E1014] md:hidden">
            {content}
          </aside>
        </>
      )}

      {collapsed ? (
        <aside className="hidden h-full w-[56px] shrink-0 flex-col items-center gap-2 border-r border-zinc-200 bg-zinc-50 py-2.5 dark:border-zinc-800/80 dark:bg-[#0E1014] md:flex">
          <OrchestratorLogo size={26} />
          <button
            type="button"
            onClick={() => setCollapsed(false)}
            title="Expand sidebar"
            className="rounded-md border border-zinc-200 bg-white p-1.5 text-zinc-600 hover:bg-zinc-100 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300"
          >
            <Menu className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() => onNewSession?.()}
            title="New session"
            className="rounded-md bg-zinc-900 p-1.5 text-white hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-900"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
          <div className="mt-1 flex flex-1 flex-col items-center gap-1.5 overflow-y-auto">
            {activeAgents.map((a) => (
              <button
                key={a.id}
                type="button"
                onClick={() => onFocusAgent?.(a.id)}
                title={`${a.name} (${a.executing ? "agent working" : a.live ? "shell open" : "shell closed"})`}
                className="relative flex h-8 w-8 items-center justify-center rounded-md border border-zinc-200 bg-white font-mono text-[11px] font-semibold text-zinc-700 hover:bg-zinc-100 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-200"
              >
                {a.name.slice(0, 1)}
                <span
                  className={`absolute -bottom-0.5 -right-0.5 h-2 w-2 rounded-full ring-2 ring-zinc-50 dark:ring-[#0E1014] ${
                    a.live ? "bg-emerald-500" : "bg-zinc-400"
                  }`}
                />
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={() => onView?.(view === "processes" ? "split" : "processes")}
            title="Monitor view"
            className="rounded-md border border-zinc-200 bg-white p-1.5 text-zinc-500 hover:text-zinc-900 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-400"
          >
            <TerminalIcon className="h-3.5 w-3.5" />
          </button>
          {onOpenSettings && (
            <button
              type="button"
              onClick={onOpenSettings}
              className="rounded-md border border-zinc-200 bg-white p-1.5 text-zinc-500 hover:text-zinc-900 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-400"
              title="Settings"
            >
              <SettingsIcon className="h-3.5 w-3.5" />
            </button>
          )}
        </aside>
      ) : (
        <aside className="hidden h-full w-[264px] shrink-0 flex-col border-r border-zinc-200 bg-zinc-50 dark:border-zinc-800/80 dark:bg-[#0E1014] md:flex">
          {content}
        </aside>
      )}
    </>
  );
}

function GitField({
  label,
  value,
  mono,
  truncate,
}: {
  label: string;
  value: string;
  mono?: boolean;
  truncate?: boolean;
}) {
  return (
    <div className="flex items-center gap-2">
      <span className="w-11 shrink-0 font-mono text-[9.5px] uppercase text-zinc-500">
        {label}
      </span>
      <span
        className={`flex-1 ${truncate ? "truncate" : ""} ${mono ? "font-mono" : ""} text-[11px] text-zinc-800 dark:text-zinc-200`}
      >
        {value}
      </span>
    </div>
  );
}

export { Dropdown } from "./Dropdown";
