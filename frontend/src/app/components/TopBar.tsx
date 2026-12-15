import {
  Activity,
  ArrowDownToLine,
  Bell,
  Columns2,
  Command,
  FolderGit2,
  Menu,
  MessageSquare,
  Moon,
  RefreshCw,
  Search,
  Settings as SettingsIcon,
  Sun,
  WifiOff,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { ProjectGuide } from "./ProjectGuide";
import { useTheme } from "./theme";
import { useStore } from "./store";
import { apiFetch } from "../lib/api";
import { engineHealthPoller, gitStatusPoller } from "../lib/appPollers";
import { useSharedPoller } from "../lib/sharedPoller";
import { usePolling } from "../lib/usePolling";

export type View = "split" | "chat" | "processes" | "settings";

type NotifRow = { id: number; event_type: string; created_at: string; cost_estimate?: number | null };

function UpdateBanner({ version, onInstall }: { version: string; onInstall: () => void }) {
  const [dismissed, setDismissed] = useState(false);
  if (dismissed) return null;
  return (
    <div className="flex items-center justify-between gap-2 border-b border-zinc-800 bg-zinc-900 px-4 py-1.5 text-[11.5px] text-zinc-100">
      <div className="flex items-center gap-1.5">
        <ArrowDownToLine className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
        <span>
          Update <strong>v{version}</strong> ready — restart to apply.
        </span>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <button
          onClick={onInstall}
          className="flex items-center gap-1 rounded bg-white/15 px-2 py-0.5 text-[10.5px] font-medium hover:bg-white/25"
        >
          <RefreshCw className="h-3 w-3" /> Restart
        </button>
        <button
          onClick={() => setDismissed(true)}
          className="text-zinc-400 hover:text-white"
          aria-label="Dismiss update banner"
        >
          ×
        </button>
      </div>
    </div>
  );
}

export function TopBar({
  view,
  onView,
  activeAgents,
  onOpenPalette,
  onToggleSidebar,
  onDraft,
  canDraft,
  onOpenChanges,
}: {
  onDraft: (prompt: string) => void;
  canDraft: boolean;
  view: View;
  onView: (v: View) => void;
  activeAgents: number;
  onOpenPalette: () => void;
  onToggleSidebar?: () => void;
  onOpenChanges?: () => void;
}) {
  const { theme, toggle } = useTheme();
  const { workspace } = useStore();
  const [notifs, setNotifs] = useState<NotifRow[]>([]);
  const [notifOpen, setNotifOpen] = useState(false);
  const notifRef = useRef<HTMLDivElement | null>(null);
  const [updateVersion, setUpdateVersion] = useState<string | null>(null);

  const { snap: git } = useSharedPoller(gitStatusPoller);
  const backendOffline = useSharedPoller(engineHealthPoller) === false;

  useEffect(() => {
    const api = (window as unknown as { electronAPI?: Record<string, unknown> }).electronAPI as
      | {
          onUpdateDownloaded?: (cb: (info: { version: string }) => void) => () => void;
          installUpdate?: () => void;
        }
      | undefined;
    if (!api?.onUpdateDownloaded) return;
    const off = api.onUpdateDownloaded((info) => setUpdateVersion(info.version));
    return () => {
      off?.();
    };
  }, []);

  usePolling(async (signal) => {
    try {
      const r = await apiFetch("/analytics/events/recent?limit=15", {
        timeoutMs: 12_000,
        signal,
      });
      if (r.ok && !signal.aborted) setNotifs(await r.json());
    } catch {}
  }, 20000);

  useEffect(() => {
    const close = (e: MouseEvent) => {
      if (notifRef.current && !notifRef.current.contains(e.target as Node)) {
        setNotifOpen(false);
      }
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, []);

  const branch = git?.branch || "main";
  const dirty = git?.is_repo && (git.files_changed ?? 0) > 0;
  const isDesktop = Boolean(window.orchestratorDesktop?.isDesktop);
  const isWinDesktop = isDesktop && window.orchestratorDesktop?.platform === "win32";
  const barStyle = isWinDesktop
    ? ({
        WebkitAppRegion: "drag",
        paddingRight:
          "calc(100vw - env(titlebar-area-x, 0px) - env(titlebar-area-width, 100vw) + 0.75rem)",
      } as React.CSSProperties)
    : undefined;
  const noDrag = isDesktop ? ({ WebkitAppRegion: "no-drag" } as React.CSSProperties) : undefined;

  const handleInstallUpdate = () => {
    const api = (window as unknown as { electronAPI?: Record<string, unknown> }).electronAPI as
      | { installUpdate?: () => void }
      | undefined;
    api?.installUpdate?.();
  };

  return (
    <div className="shrink-0">
      <div
        className={`flex h-12 items-center justify-between gap-2 border-b border-zinc-200 bg-white px-3 dark:border-zinc-800/80 dark:bg-[#0E1014] sm:px-4 ${
          isWinDesktop ? "select-none pl-3" : ""
        }`}
        style={barStyle}
      >
        {/* Left: Workspace + Git */}
        <div className="flex min-w-0 items-center gap-2" style={noDrag}>
          {onToggleSidebar && (
            <button
              onClick={onToggleSidebar}
              className="rounded-md border border-zinc-200 bg-white p-1.5 text-zinc-600 hover:bg-zinc-50 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800 md:hidden"
              title="Toggle sidebar"
            >
              <Menu className="h-3.5 w-3.5" />
            </button>
          )}
          <div className="hidden min-w-0 items-center gap-1.5 text-[12px] text-zinc-600 dark:text-zinc-400 sm:flex">
            {workspace ? (
              <button
                onClick={() => onView("settings")}
                title={`Workspace: ${workspace.path}`}
                className="flex min-w-0 items-center gap-1.5 rounded-md px-1.5 py-1 transition hover:bg-zinc-100 dark:hover:bg-zinc-800/70"
              >
                <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
                <span className="max-w-[140px] truncate font-medium text-zinc-900 dark:text-zinc-100">
                  {workspace.name}
                </span>
              </button>
            ) : (
              <button
                onClick={() => onView("settings")}
                className="flex items-center gap-1.5 rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-1 text-[11px] font-medium text-amber-700 dark:text-amber-300"
              >
                <FolderGit2 className="h-3.5 w-3.5" />
                Set workspace
              </button>
            )}
            <span className="text-zinc-300 dark:text-zinc-700">/</span>
            <span className="max-w-40 truncate font-mono text-[11px]" title={branch}>{branch}</span>
            <button
              type="button"
              disabled={!git?.is_repo || !onOpenChanges}
              onClick={() => onOpenChanges?.()}
              title={git?.is_repo ? "Inspect Git diffs, revert changes, or commit" : "Not a Git repository"}
              className={`rounded border px-1.5 py-0.5 font-mono text-[9.5px] transition ${
                !git?.is_repo
                  ? "border-zinc-200 bg-zinc-50 text-zinc-500 dark:border-zinc-800 dark:bg-zinc-900"
                  : dirty
                  ? "cursor-pointer border-amber-500/30 bg-amber-500/10 text-amber-700 hover:bg-amber-500/20 dark:text-amber-300"
                  : "cursor-pointer border-emerald-500/30 bg-emerald-500/10 text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300"
              }`}
            >
              {!git?.is_repo ? "no repo" : dirty ? `${git.files_changed} changes` : "clean"}
            </button>
          </div>
        </div>

        {/* Center: Clean segmented mode switcher */}
        <div
          className="flex items-center rounded-lg border border-zinc-200 bg-zinc-100/80 p-0.5 dark:border-zinc-800 dark:bg-zinc-900"
          style={noDrag}
        >
          {(
            [
              ["split", "Workspace", Columns2],
              ["chat", "Chat", MessageSquare],
              ["processes", "Monitor", Activity],
            ] as const
          ).map(([id, label, Icon]) => {
            const active = view === id;
            return (
              <button
                key={id}
                type="button"
                aria-label={label} aria-pressed={active} title={label}
                onClick={() => onView(id)}
                className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[11.5px] transition ${
                  active
                    ? "bg-white font-medium text-zinc-900 shadow-xs dark:bg-zinc-800 dark:text-zinc-100"
                    : "text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-200"
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">{label}</span>
              </button>
            );
          })}
        </div>

        {/* Right: Quick search, active count, settings, theme, notifications */}
        <div className="flex items-center gap-1.5" style={noDrag}>
          <ProjectGuide onDraft={onDraft} canDraft={canDraft} />
          <button
            onClick={onOpenPalette}
            className="hidden items-center gap-1.5 rounded-md border border-zinc-200 bg-zinc-50 px-2.5 py-1 text-[11.5px] text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-800 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-200 lg:flex"
            title={/Mac/.test(navigator.platform)?"Command palette (⌘K)":"Command palette (Ctrl+K)"}
          >
            <Search className="h-3 w-3" />
            <span>Search</span>
            <span className="ml-1 inline-flex items-center font-mono text-[9.5px] text-zinc-400">
              {/Mac/.test(navigator.platform)?<Command className="h-2.5 w-2.5" />:"Ctrl+"}K
            </span>
          </button>

          <div
            className="hidden items-center gap-1.5 rounded-md border border-zinc-200 bg-zinc-50 px-2 py-1 font-mono text-[10.5px] tabular-nums text-zinc-600 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-400 xl:flex"
            title="Live terminal processes"
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                activeAgents > 0 ? "bg-emerald-500" : "bg-zinc-400"
              }`}
            />
            {activeAgents} terminals
          </div>

          <button
            onClick={() => onView(view === "settings" ? "split" : "settings")}
            className={`rounded-md border p-1.5 transition ${
              view === "settings"
                ? "border-zinc-900 bg-zinc-900 text-white dark:border-zinc-100 dark:bg-zinc-100 dark:text-zinc-900"
                : "border-zinc-200 bg-white text-zinc-600 hover:bg-zinc-50 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800"
            }`}
            title={/Mac/.test(navigator.platform)?"Settings (⌘,)":"Settings (Ctrl+,)"}
          >
            <SettingsIcon className="h-3.5 w-3.5" />
          </button>

          <button
            onClick={toggle}
            title="Toggle light/dark theme"
            className="rounded-md border border-zinc-200 bg-white p-1.5 text-zinc-600 hover:bg-zinc-50 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800"
          >
            {theme === "dark" ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
          </button>

          <div className="relative hidden sm:block" ref={notifRef}>
            <button
              type="button"
              onClick={() => setNotifOpen((o) => !o)}
              className="relative rounded-md border border-zinc-200 bg-white p-1.5 text-zinc-600 hover:bg-zinc-50 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800"
            >
              <Bell className="h-3.5 w-3.5" />
              {notifs.length > 0 && (
                <span className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-emerald-500" />
              )}
            </button>
            {notifOpen && (
              <div className="absolute right-0 z-50 mt-1 w-[300px] overflow-hidden rounded-lg border border-zinc-200 bg-white shadow-xl dark:border-zinc-800 dark:bg-[#14171F]">
                <div className="border-b border-zinc-200 px-3 py-2 font-mono text-[10px] uppercase tracking-wider text-zinc-500 dark:border-zinc-800">
                  Recent activity
                </div>
                <div className="max-h-72 overflow-y-auto">
                  {notifs.length === 0 ? (
                    <div className="px-3 py-6 text-center text-[11.5px] text-zinc-500">
                      No events recorded yet.
                    </div>
                  ) : (
                    notifs.map((n) => (
                      <div
                        key={n.id}
                        className="border-b border-zinc-100 px-3 py-2 text-[11px] dark:border-zinc-800/60"
                      >
                        <div className="font-mono text-[10px] text-zinc-500">{n.event_type}</div>
                        <div className="text-zinc-700 dark:text-zinc-300">
                          {new Date(n.created_at).toLocaleString()}
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {backendOffline && (
        <div className="flex items-center justify-center gap-2 border-b border-rose-500/30 bg-rose-600 px-4 py-1.5 text-[11.5px] font-medium text-white">
          <WifiOff className="h-3.5 w-3.5" />
          Local engine disconnected.
          <button type="button" className="ml-1 underline" onClick={() => engineHealthPoller.refresh()}>
            Retry connection
          </button>
        </div>
      )}
      {updateVersion && (
        <UpdateBanner version={updateVersion} onInstall={handleInstallUpdate} />
      )}
    </div>
  );
}
