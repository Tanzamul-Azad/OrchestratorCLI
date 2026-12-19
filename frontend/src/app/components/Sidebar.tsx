import { useState, useEffect, useRef } from "react";
import {
  ChevronDown,
  Folder,
  FolderOpen,
  FolderPlus,
  Pencil,
  GitBranch,
  Loader2,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Search,
  Settings as SettingsIcon,
  Terminal as TerminalIcon,
  Trash2,
  X,
} from "lucide-react";
import { OrchestratorLogo } from "./OrchestratorLogo";
import { FolderPickerModal } from "./FolderPickerModal";
import { toast } from "sonner";
import { notifySessionsChanged } from "../lib/sessionsBus";
import { apiFetch } from "../lib/api";
import { parseApiError } from "../lib/apiErrors";
import {
  engineHealthPoller,
  gitStatusPoller,
  projectsPoller,
  type Project,
} from "../lib/appPollers";
import { useSharedPoller } from "../lib/sharedPoller";
import { type View } from "./TopBar";
import { buttonClass } from "./ui/button";
import { fieldShellClass } from "./ui/field";
import { Truncate } from "./ui/tooltip";
import { cn } from "./ui/utils";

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
  onOpenSettingsTab,
  onNewSession,
  onSessionDeleted,
  mobileOpen = false,
  onCloseMobile,
  activeSessionId = null,
  onProject,
  projectId,
  activeAgents = [],
  onFocusAgent,
  collapsed = false,
  onCollapsedChange,
  width = 260,
}: {
  view?: View;
  onView?: (v: View) => void;
  onOpenSettings?: () => void;
  onOpenSettingsTab?: (tab: string) => void;
  onNewSession?: () => void;
  onSessionDeleted?: (id: number) => void;
  mobileOpen?: boolean;
  onCloseMobile?: () => void;
  activeSessionId?: number | null;
  onProject: OpenProject;
  projectId?: number;
  activeAgents?: { id: string; name: string; live: boolean; executing: boolean }[];
  onFocusAgent?: (slug: string) => void;
  collapsed?: boolean;
  onCollapsedChange?: (collapsed: boolean) => void;
  width?: number;
}) {
  const onCollapsedChangeRef = useRef(onCollapsedChange);
  onCollapsedChangeRef.current = onCollapsedChange;
  const setCollapsed = (value: boolean) => onCollapsedChangeRef.current?.(value);
  const [folded, setFolded] = useState<Record<number, boolean>>({});
  const [pickerOpen, setPickerOpen] = useState(false);
  const [editing, setEditing] = useState<number | null>(null);
  const [title, setTitle] = useState("");
  const editingOriginalTitleRef = useRef("");
  const escapeRenameRef = useRef(false);
  const renameInFlightRef = useRef(false);
  const [gitOpen, setGitOpen] = useState(false);
  const [q, setQ] = useState("");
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
    "merge",
    "rebase",
    "reset",
  ]);

  const catalog = useSharedPoller(projectsPoller);
  const gitStatus = useSharedPoller(gitStatusPoller);
  const engineHealth = useSharedPoller(engineHealthPoller);
  const backendHealthy = engineHealth === true;
  const git: any = backendHealthy ? gitStatus.snap : null;

  const openSettingsForTab = (tab: string) => {
    if (onOpenSettingsTab) onOpenSettingsTab(tab);
    else onOpenSettings?.();
    onCloseMobile?.();
  };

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
      if (needsConfirm) {
        gitStatusPoller.refresh();
      }
    } catch (err) {
      setGitOutput(`error: ${err}`);
    }
  };

  // Only react to viewport breakpoint transitions — never overwrite persisted
  // sidebarCollapsed preference on initial mount.
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 1120px)");
    const onChange = (e: MediaQueryListEvent) => setCollapsed(e.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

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
      setPickerOpen(false);
      setQ("");
      onCloseMobile?.();
    }
  }

  async function addProject() {
    const pick = window.electronAPI?.selectWorkspaceFolder;
    if (!pick) {
      setPickerOpen(true);
      return;
    }
    try {
      const path = await pick();
      if (path) await open({path, name: ""});
    } catch {
      setPickerOpen(true);
    }
  }

  async function rename(id: number) {
    if (renameInFlightRef.current) return;
    const trimmed = title.trim();
    if (!trimmed || trimmed === editingOriginalTitleRef.current) {
      setEditing(null);
      return;
    }
    renameInFlightRef.current = true;
    try {
      const res = await apiFetch("/sessions/" + id, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: trimmed }),
      });
      if (!res.ok) throw new Error();
      setEditing(null);
      notifySessionsChanged();
    } catch {
      toast.error("Could not rename this chat.");
    } finally {
      renameInFlightRef.current = false;
    }
  }

  async function deleteChat(id: number, chatTitle: string) {
    if (!confirm(`Delete "${chatTitle}" and its attachments? This also closes its terminals and cannot be undone.`)) return;
    try {
      const res = await apiFetch("/sessions/" + id, { method: "DELETE" });
      if (!res.ok) {
        toast.error(await parseApiError(res));
        if (res.status === 409) projectsPoller.refresh();
        return;
      }
      notifySessionsChanged();
      onSessionDeleted?.(id);
      toast.success("Chat deleted.");
    } catch {
      toast.error("Could not delete this chat.");
    }
  }

  const content = (
    <>
      {/* Brand + Collapse */}
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-line px-3">
        <OrchestratorLogo size={24} />
        <span className="flex-1 text-sm font-semibold tracking-tight text-fg">
          Orchestrator
        </span>
        <button
          type="button"
          onClick={() => (mobileOpen ? onCloseMobile?.() : setCollapsed(true))}
          title={mobileOpen ? "Close sidebar" : "Collapse sidebar (Ctrl+B)"}
          aria-label={mobileOpen ? "Close sidebar" : "Collapse sidebar"}
          className={buttonClass("ghost", "icon-sm")}
        >
          {mobileOpen ? <X className="size-4" /> : <PanelLeftClose className="size-4" />}
        </button>
      </div>

      {/* Primary action: New chat */}
      <div className="shrink-0 space-y-2 border-b border-line p-3">
        <button
          type="button"
          onClick={() => {
            onNewSession?.();
            onCloseMobile?.();
          }}
          className={buttonClass("inverse", "md", "w-full")}
        >
          <Plus className="h-3.5 w-3.5" />
          New chat
        </button>

        <div className={cn(fieldShellClass, "h-8")}>
          <Search className="size-3.5 shrink-0 text-fg-subtle" />
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search projects and chats…"
            aria-label="Search projects and chats"
            className="w-full min-w-0 bg-transparent text-xs text-fg outline-none placeholder:text-fg-subtle"
          />
        </div>
      </div>

      {/* Scrollable middle: Agents + Sessions + Git */}
      <div className="flex-1 space-y-3 overflow-y-auto p-3">
        <nav aria-label="Projects" className="mb-6">
          <div className="mb-1.5 flex items-center justify-between pl-1 text-2xs font-semibold uppercase tracking-wider text-fg-subtle">
            Projects
            <button type="button" title="Open project folder" onClick={() => void addProject()}
              className={buttonClass("ghost", "xs", "normal-case tracking-normal text-accent-fg hover:text-accent-fg")}>
              <FolderPlus className="size-3.5" /> Open
            </button>
          </div>
          {!visible.length && (
            <p className="p-2 text-xs text-fg-subtle">
              {catalog
                ? catalog.error
                  ? "Could not load projects"
                  : "No matching projects or chats"
                : "Loading projects…"}
            </p>
          )}
          {visible.map(({project: p, items}) => {
            const selected = projectId === p.id;
            const show = query || !(folded[p.id] ?? !selected);
            return <div key={p.id} className="mb-2">
              <div className="flex h-8 items-center gap-1 rounded-md px-1 hover:bg-surface-hover">
                <button aria-label={"Toggle " + p.name} aria-expanded={Boolean(show)} className="rounded-xs p-0.5"
                  onClick={() => setFolded({...folded, [p.id]: Boolean(show)})}>
                  <ChevronDown size={14} className={show ? "text-fg-subtle" : "-rotate-90 text-fg-subtle"} />
                </button>
                <button title={p.path || "Assign an older chat to this project"} type="button"
                  className="flex min-w-0 flex-1 items-center gap-2 rounded-xs py-0.5 text-left text-ui font-semibold text-fg"
                  onClick={() => {
                    setFolded({...folded, [p.id]: !p.id && Boolean(show)});
                    if (p.id) void open(p, items[0]?.id);
                  }}>
                  {selected ? <FolderOpen size={15} className="shrink-0 text-accent-fg" /> : <Folder size={15} className="shrink-0 text-fg-subtle" />}
                  <span className="truncate">{p.name}</span>
                </button>
                {items.some(c => c.busy) && <Loader2 aria-label="Running" size={12} className="animate-spin text-emerald-700 dark:text-emerald-400" />}
                {!!p.id && <button title={"New chat in " + p.name} aria-label={"New chat in " + p.name} className={buttonClass("ghost", "icon-sm", "size-6")}
                  onClick={() => {setFolded({...folded,[p.id]:false}); void open(p, 0);}}><Plus size={14}/></button>}
              </div>
              {show && <div className="ml-3 space-y-px border-l border-line pl-2">
                {!items.length && <p className="p-2 text-xs text-fg-subtle">No chats yet</p>}
                {items.map(c => editing === c.id ?
                  <form key={c.id} onSubmit={e => { e.preventDefault(); void rename(c.id); }}>
                    <input autoFocus aria-label="Chat title" maxLength={120} value={title} onChange={e => setTitle(e.target.value)}
                      onKeyDown={e => {
                        if (e.key === "Escape") {
                          escapeRenameRef.current = true;
                          setEditing(null);
                        }
                      }}
                      onBlur={() => {
                        if (escapeRenameRef.current) {
                          escapeRenameRef.current = false;
                          return;
                        }
                        void rename(c.id);
                      }}
                      className="w-full rounded-md border border-focus-ring bg-surface-raised px-2 py-1.5 text-xs"/>
                  </form> :
                  <div key={c.id} className={"group flex h-8 items-center rounded-md px-2 transition-colors " +
                    (c.id === activeSessionId ? "bg-surface-selected font-semibold text-fg" : "text-fg-muted hover:bg-surface-hover hover:text-fg")}>
                    <button title={c.title} aria-current={c.id === activeSessionId ? "page" : undefined}
                      className="flex h-full min-w-0 flex-1 items-center gap-2 rounded-xs text-left text-xs font-[inherit]"
                      onClick={() => {
                        if (p.id) void open(p, c.id);
                        else if (current && confirm("File this older chat under " + current.path + "? Future tasks will use this folder.")) void open(current,c.id,true);
                      }}>
                      {!!c.busy && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500 motion-safe:animate-pulse"/>}
                      <span className="truncate">{c.title}</span>
                    </button>
                    <span className="ml-2 shrink-0 text-2xs font-normal tabular-nums text-fg-subtle group-hover:hidden group-focus-within:hidden">{fmtWhen(Date.parse(c.updated_at))}</span>
                    <button
                      type="button"
                      title="Rename chat"
                      aria-label={"Rename " + c.title}
                      className="flex w-0 shrink-0 justify-center overflow-hidden rounded-xs text-fg-subtle hover:text-fg focus-visible:w-5 group-hover:w-5 group-focus-within:w-5"
                      onClick={() => {
                        escapeRenameRef.current = false;
                        editingOriginalTitleRef.current = c.title;
                        setEditing(c.id);
                        setTitle(c.title);
                      }}
                    >
                      <Pencil size={13} />
                    </button>
                    <button
                      type="button"
                      title="Delete chat"
                      aria-label={"Delete " + c.title}
                      className="flex w-0 shrink-0 justify-center overflow-hidden rounded-xs text-fg-subtle hover:text-rose-600 focus-visible:w-5 group-hover:w-5 group-focus-within:w-5 dark:hover:text-rose-400"
                      onClick={() => void deleteChat(c.id, c.title)}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>)}
              </div>}
            </div>;
          })}
        </nav>
        {/* Active CLI Agents quick-focus list */}
        <div>
          <div className="mb-1.5 flex items-center justify-between px-1">
            <span className="text-2xs font-semibold uppercase tracking-wider text-fg-subtle">
              CLI panels
            </span>
            <button
              type="button"
              onClick={() => openSettingsForTab("providers")}
              className={buttonClass("ghost", "xs")}
            >
              Manage
            </button>
          </div>
          <div className="space-y-1">
            {activeAgents.length === 0 ? (
              <div className="rounded-md border border-dashed border-line px-2.5 py-2 text-xs text-fg-subtle">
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
                  className="flex h-8 w-full items-center justify-between gap-2 rounded-md border border-line bg-surface-raised px-2.5 text-left transition-colors hover:border-line-strong"
                >
                  <div className="flex items-center gap-2">
                    <span
                      className={`size-1.5 shrink-0 rounded-full ${
                        a.executing
                          ? "bg-emerald-500 motion-safe:animate-pulse"
                          : a.live
                          ? "bg-emerald-500"
                          : "bg-zinc-400"
                      }`}
                    />
                    <span className="truncate text-xs font-medium text-fg">
                      {a.name}
                    </span>
                  </div>
                  <span className="shrink-0 text-2xs text-fg-subtle">
                    {a.executing ? "agent working" : a.live ? "shell open" : "shell closed"}
                  </span>
                </button>
              ))
            )}
          </div>
        </div>

        {/* Git quick control */}
        <div className="overflow-hidden rounded-lg border border-line bg-surface-raised">
          <button
            type="button"
            onClick={() => setGitOpen((o) => !o)}
            aria-expanded={gitOpen}
            className="flex h-8 w-full items-center justify-between px-2.5"
          >
            <div className="flex items-center gap-1.5">
              <GitBranch className="h-3 w-3 text-fg-subtle" />
              <span className="text-2xs font-semibold uppercase tracking-wider text-fg-subtle">
                Git
              </span>
              {git?.is_repo && (
                <span className="font-mono text-2xs text-fg-subtle">
                  · {(git.files_changed ?? 0) === 0 ? "clean" : `${git.files_changed} dirty`}
                </span>
              )}
            </div>
            <ChevronDown
              className={`h-3.5 w-3.5 text-fg-subtle transition ${gitOpen ? "rotate-0" : "-rotate-90"}`}
            />
          </button>
          {gitOpen && (
            <div className="space-y-2 border-t border-line p-2.5">
              {backendHealthy && git?.error ? (
                <button
                  type="button"
                  onClick={() => openSettingsForTab("general")}
                  className="w-full rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-1.5 text-xs font-medium text-amber-700 dark:text-amber-300"
                >
                  Set workspace folder
                </button>
              ) : (
                <>
                  <GitField label="Branch" value={git?.branch ?? "—"} mono />
                  <GitField label="HEAD" value={git?.head_short ?? "—"} mono />
                  {git?.head_subject && <GitField label="Last" value={git.head_subject} truncate />}
                  {git?.github_url && (
                    <div className="flex flex-wrap gap-2 text-xs text-blue-700 dark:text-blue-300">
                      <a href={git.github_url} target="_blank" rel="noreferrer" className="hover:underline">GitHub repository</a>
                      <a href={git.github_url + "/pulls"} target="_blank" rel="noreferrer" className="hover:underline">Pull requests</a>
                    </div>
                  )}
                  <div className={cn(fieldShellClass, "h-7 gap-1 bg-surface-sunken px-2")}>
                    <span className="font-mono text-xs text-fg-subtle">$</span>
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
                      aria-label="Git command"
                      className="min-w-0 flex-1 bg-transparent font-mono text-2xs text-fg outline-none placeholder:text-fg-subtle"
                    />
                  </div>
                  {gitOutput && (
                    <pre className="max-h-28 overflow-auto rounded border border-zinc-200 bg-[#0B0D11] p-2 font-mono text-2xs leading-snug text-zinc-200 dark:border-zinc-800">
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
      <div className="shrink-0 border-t border-line p-3">
        <div role="status" className="flex h-8 items-center justify-between rounded-md border border-line bg-surface-raised px-2.5">
          <div className="flex items-center gap-2">
            <span
              className={`h-2 w-2 rounded-full ${
                engineHealth === null
                  ? "bg-amber-500 motion-safe:animate-pulse"
                  : backendHealthy
                  ? "bg-emerald-500"
                  : "bg-rose-500"
              }`}
            />
            <span className="text-xs font-medium text-fg">
              {engineHealth === null
                ? "Checking engine…"
                : backendHealthy
                ? "Local engine ready"
                : "Backend offline"}
            </span>
          </div>
          <span className="font-mono text-2xs text-fg-subtle">
            {engineHealth === null ? "…" : backendHealthy ? "online" : "offline"}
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
            className="fixed inset-0 z-40 bg-black/50 md:hidden"
          />
          <aside className="fixed inset-y-0 left-0 z-50 flex w-[280px] flex-col border-r border-line bg-surface-panel md:hidden">
            {content}
          </aside>
        </>
      )}

      {collapsed ? (
        <aside className="hidden h-full w-[56px] shrink-0 flex-col items-center gap-2 border-r border-line bg-surface-panel py-2.5 md:flex">
          <OrchestratorLogo size={26} />
          <button
            type="button"
            onClick={() => setCollapsed(false)}
            title="Expand sidebar (Ctrl+B)"
            aria-label="Expand sidebar" className={buttonClass("ghost", "icon")}
          >
            <PanelLeftOpen className="size-4" />
          </button>
          <button
            type="button"
            onClick={() => onNewSession?.()}
            title="New session"
            aria-label="New chat" className={buttonClass("inverse", "icon")}
          >
            <Plus className="size-4" />
          </button>
          <div className="mt-1 flex flex-1 flex-col items-center gap-1.5 overflow-y-auto">
            {activeAgents.map((a) => (
              <button
                key={a.id}
                type="button"
                onClick={() => onFocusAgent?.(a.id)}
                title={`${a.name} (${a.executing ? "agent working" : a.live ? "shell open" : "shell closed"})`}
                aria-label={`${a.name} (${a.executing ? "agent working" : a.live ? "shell open" : "shell closed"})`} className="relative flex size-8 items-center justify-center rounded-md border border-line bg-surface-raised text-xs font-semibold text-fg-muted transition-colors hover:border-line-strong hover:text-fg"
              >
                {a.name.slice(0, 1)}
                <span
                  className={`absolute -bottom-0.5 -right-0.5 h-2 w-2 rounded-full ring-2 ring-surface-panel ${
                    a.executing
                      ? "bg-emerald-500 motion-safe:animate-pulse"
                      : a.live
                      ? "bg-emerald-500"
                      : "bg-zinc-400"
                  }`}
                />
              </button>
            ))}
          </div>
          <span
            role="status"
            title={
              engineHealth === null
                ? "Checking engine…"
                : backendHealthy
                ? "Local engine ready"
                : "Backend offline"
            }
            aria-label={
              engineHealth === null
                ? "Checking engine"
                : backendHealthy
                ? "Local engine ready"
                : "Backend offline"
            }
            className={`h-2.5 w-2.5 rounded-full ${
              engineHealth === null
                ? "bg-amber-500 motion-safe:animate-pulse"
                : backendHealthy
                ? "bg-emerald-500"
                : "bg-rose-500"
            }`}
          />
          <button
            type="button"
            onClick={() => onView?.(view === "processes" ? "split" : "processes")}
            title="Monitor view" aria-label="Monitor view"
            className={buttonClass("ghost", "icon")}
          >
            <TerminalIcon className="h-3.5 w-3.5" />
          </button>
          {onOpenSettings && (
            <button
              type="button"
              onClick={onOpenSettings}
              className={buttonClass("ghost", "icon")}
              title="Settings"
              aria-label="Settings"
            >
              <SettingsIcon className="h-3.5 w-3.5" />
            </button>
          )}
        </aside>
      ) : (
        <aside style={{ width }} className="hidden h-full shrink-0 flex-col border-r border-line bg-surface-panel md:flex">
          {content}
        </aside>
      )}
      <FolderPickerModal
        open={pickerOpen}
        initialPath={current?.path}
        onSelect={(picked) => void open({ path: picked, name: "" })}
        onClose={() => setPickerOpen(false)}
      />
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
      <span className="w-12 shrink-0 text-2xs font-medium uppercase tracking-wide text-fg-subtle">
        {label}
      </span>
      <Truncate className={`flex-1 ${mono ? "font-mono" : ""} text-xs text-fg`}>{value}</Truncate>
    </div>
  );
}

export { Dropdown } from "./Dropdown";
