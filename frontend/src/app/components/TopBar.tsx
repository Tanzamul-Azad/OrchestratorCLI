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
  PanelRightClose,
  PanelRightOpen,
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
import { formatShortcut, isMacPlatform } from "../lib/shortcuts";
import { Button, buttonClass } from "./ui/button";
import { Kbd, badgeClass } from "./ui/badge";
import { Segmented } from "./ui/surface";
import { Tooltip } from "./ui/tooltip";
import { cn } from "./ui/utils";

export type View = "split" | "chat" | "processes" | "settings";

type NotifRow = { id: number; event_type: string; created_at: string; cost_estimate?: number | null };

function UpdateBanner({ version, onInstall }: { version: string; onInstall: () => void }) {
  const [dismissed, setDismissed] = useState(false);
  if (dismissed) return null;
  return (
    <div className="flex items-center justify-between gap-2 border-b border-zinc-800 bg-zinc-900 px-4 py-1.5 text-xs text-zinc-100">
      <div className="flex items-center gap-1.5">
        <ArrowDownToLine className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
        <span>
          Orchestrator <strong>v{version}</strong> is ready. Restart to update, or it installs when you close the app.
        </span>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <button
          onClick={onInstall}
          className="flex items-center gap-1 rounded bg-white/15 px-2 py-0.5 text-2xs font-medium hover:bg-white/25"
        >
          <RefreshCw className="h-3 w-3" /> Restart to update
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
  onOpenSettingsTab,
  activeAgents,
  onOpenPalette,
  onToggleSidebar,
  onDraft,
  canDraft,
  onOpenChanges,
  workspaceOpen = true,
  onToggleWorkspace,
}: {
  workspaceOpen?: boolean;
  onToggleWorkspace?: () => void;
  onDraft: (prompt: string) => void;
  canDraft: boolean;
  view: View;
  onView: (v: View) => void;
  onOpenSettingsTab?: (tab: string) => void;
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

  usePolling(
    async (signal) => {
      try {
        const r = await apiFetch("/analytics/events/recent?limit=15", {
          timeoutMs: 12_000,
          signal,
        });
        if (r.ok && !signal.aborted) setNotifs(await r.json());
      } catch {}
    },
    20000,
    notifOpen,
  );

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

  const openGeneralSettings = () => {
    if (onOpenSettingsTab) onOpenSettingsTab("general");
    else onView("settings");
  };

  const iconBtn = buttonClass("ghost", "icon-sm");

  return (
    <div className="shrink-0">
      <div
        className={cn(
          "flex h-12 items-center justify-between gap-3 border-b border-line bg-surface-panel px-3 sm:px-4",
          isWinDesktop && "select-none pl-3",
        )}
        style={barStyle}
      >
        {/* Left: workspace, branch and Git state */}
        <div className="flex min-w-0 flex-1 items-center gap-1.5" style={noDrag}>
          {onToggleSidebar && (
            <button type="button" onClick={onToggleSidebar} aria-label="Toggle sidebar" title="Toggle sidebar" className={cn(iconBtn, "md:hidden")}>
              <Menu className="size-4" />
            </button>
          )}
          <div className="hidden min-w-0 items-center gap-1.5 text-xs text-fg-muted sm:flex">
            {workspace ? (
              <Tooltip content={workspace.path}>
                <button
                  type="button"
                  onClick={openGeneralSettings}
                  aria-label={`Workspace: ${workspace.path}`}
                  className="flex h-7 min-w-0 items-center gap-1.5 rounded-md px-1.5 transition-colors hover:bg-surface-hover"
                >
                  <FolderGit2 className="size-3.5 shrink-0 text-fg-subtle" />
                  <span className="max-w-[140px] truncate text-ui font-semibold text-fg">{workspace.name}</span>
                </button>
              </Tooltip>
            ) : (
              <Button size="sm" variant="secondary" onClick={openGeneralSettings} className="border-amber-500/35 bg-amber-500/10 text-amber-800 dark:text-amber-300">
                <FolderGit2 className="size-3.5" />
                Set workspace
              </Button>
            )}
            {git?.is_repo && (
              <>
                <span aria-hidden className="text-fg-subtle/60">/</span>
                <Tooltip content={`Branch: ${branch}`}>
                  <span tabIndex={0} className="min-w-0 max-w-40 truncate rounded-xs font-mono text-xs text-fg-muted">{branch}</span>
                </Tooltip>
              </>
            )}
            <Tooltip content={git?.is_repo ? "Inspect Git diffs, revert changes, or commit" : "Not a Git repository"}>
              <button
                type="button"
                disabled={!git?.is_repo || !onOpenChanges}
                onClick={() => onOpenChanges?.()}
                className={cn(
                  badgeClass(!git?.is_repo ? "neutral" : dirty ? "warning" : "success"),
                  "transition-colors disabled:cursor-default",
                  git?.is_repo && "hover:brightness-95 dark:hover:brightness-125",
                )}
              >
                {!git?.is_repo ? "no repo" : dirty ? `${git.files_changed} changes` : "clean"}
              </button>
            </Tooltip>
          </div>
        </div>

        {/* Center: view switcher */}
        <div style={noDrag} className="shrink-0">
          <Segmented
            label="View"
            compactLabels
            value={view}
            onChange={onView}
            items={[
              { id: "split", label: "Workspace", icon: Columns2, title: `Workspace (${formatShortcut("⌘ ⇧ 2")})` },
              { id: "chat", label: "Chat", icon: MessageSquare, title: `Chat (${formatShortcut("⌘ ⇧ 1")})` },
              { id: "processes", label: "Monitor", icon: Activity, title: `Monitor (${formatShortcut("⌘ ⇧ 3")})` },
            ]}
          />
        </div>

        {/* Right: guide, search, terminals, settings, theme, notifications */}
        <div className="flex shrink-0 items-center justify-end gap-1" style={noDrag}>
          <ProjectGuide onDraft={onDraft} canDraft={canDraft} />
          <button
            type="button"
            onClick={onOpenPalette}
            aria-label={`Command palette (${formatShortcut("⌘ K")})`}
            title={`Command palette (${formatShortcut("⌘ K")})`}
            className={cn(iconBtn, "lg:hidden")}
          >
            <Search className="size-4" />
          </button>
          <button
            type="button"
            onClick={onOpenPalette}
            className={cn(buttonClass("secondary", "sm"), "hidden text-fg-subtle hover:text-fg lg:inline-flex")}
            title={`Command palette (${formatShortcut("⌘ K")})`}
          >
            <Search className="size-3.5" />
            <span>Search</span>
            <Kbd className="ml-1 h-[18px]">
              {isMacPlatform() ? <Command className="size-2.5" /> : "Ctrl+"}K
            </Kbd>
          </button>

          {onToggleWorkspace && (
            <button
              type="button"
              onClick={onToggleWorkspace}
              aria-pressed={workspaceOpen}
              aria-label={workspaceOpen ? "Hide workspace pane" : "Show workspace pane"}
              title={`${workspaceOpen ? "Hide" : "Show"} workspace pane (Ctrl+J)${activeAgents > 0 ? ` · ${activeAgents} running` : ""}`}
              className={cn(iconBtn, "relative")}
            >
              {workspaceOpen ? <PanelRightClose className="size-4" /> : <PanelRightOpen className="size-4" />}
              {activeAgents > 0 && (
                <span className="absolute right-1 top-1 size-1.5 rounded-full bg-emerald-500 ring-2 ring-surface-panel" />
              )}
            </button>
          )}

          <span aria-hidden className="mx-0.5 hidden h-5 w-px bg-line sm:block" />

          <button
            type="button"
            onClick={() => onView(view === "settings" ? "split" : "settings")}
            aria-pressed={view === "settings"}
            aria-label="Settings"
            className={cn(iconBtn, view === "settings" && "bg-surface-selected text-accent-fg hover:bg-surface-selected")}
            title={`Settings (${formatShortcut("⌘ ,")})`}
          >
            <SettingsIcon className="size-4" />
          </button>

          <button type="button" onClick={toggle} aria-label="Toggle light/dark theme" title="Toggle light/dark theme" className={iconBtn}>
            {theme === "dark" ? <Sun className="size-4" /> : <Moon className="size-4" />}
          </button>

          <div className="relative hidden sm:block" ref={notifRef}>
            <button
              type="button"
              onClick={() => setNotifOpen((o) => !o)}
              aria-label="Recent activity"
              aria-expanded={notifOpen}
              title="Recent activity"
              className={cn(iconBtn, "relative")}
            >
              <Bell className="size-4" />
              {notifs.length > 0 && (
                <span className="absolute right-1.5 top-1.5 size-1.5 rounded-full bg-emerald-500 ring-2 ring-surface-panel" />
              )}
            </button>
            {notifOpen && (
              <div className="absolute right-0 z-50 mt-1.5 w-[320px] overflow-hidden rounded-lg border border-line bg-surface-raised shadow-popover">
                <div className="border-b border-line px-3 py-2 text-xs font-semibold text-fg">
                  Recent activity
                </div>
                <div className="max-h-72 overflow-y-auto">
                  {notifs.length === 0 ? (
                    <div className="px-3 py-8 text-center text-xs text-fg-subtle">
                      No events recorded yet.
                    </div>
                  ) : (
                    notifs.map((n) => (
                      <div key={n.id} className="border-b border-line px-3 py-2 last:border-b-0">
                        <div className="truncate font-mono text-2xs text-fg-muted" title={n.event_type}>{n.event_type}</div>
                        <div className="text-xs text-fg-subtle">{new Date(n.created_at).toLocaleString()}</div>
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
        <div role="alert" className="flex items-center justify-center gap-2 border-b border-rose-500/30 bg-rose-600 px-4 py-1.5 text-xs font-medium text-white">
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
