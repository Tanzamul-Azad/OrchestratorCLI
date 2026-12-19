import { AccountProfiles } from "./AccountProfiles";
import { FolderPickerModal } from "./FolderPickerModal";
import { activateProject } from "../lib/appPollers";
import { notifySessionsChanged } from "../lib/sessionsBus";
import { createContext, useCallback, useContext, useState, useEffect, useMemo, useRef } from "react";
import { motion } from "motion/react";
import { toast } from "sonner";
import {
  ArrowLeft,
  Bell,
  Check,
  CircleAlert,
  Cpu,
  Eye,
  EyeOff,
  Folder,
  History,
  Info,
  Keyboard,
  Layers,
  Moon,
  Plug,
  RefreshCw,
  Save,
  ShieldCheck,
  Sun,
  Terminal as TerminalIcon,
  Trash2,
  Type,
  Wrench,
} from "lucide-react";
import { ACCENT_COLORS, useStore, type AuthMethod, type Provider, type SyncState } from "./store";
import { OrchestratorLogo } from "./OrchestratorLogo";
import { useTheme } from "./theme";
import { Dropdown } from "./Sidebar";
import { TerminalCard, type CliRuntime } from "./TerminalCard";
import { ContextDropzone, type CtxFile } from "./ContextDropzone";
import { apiFetch, readSseJsonStream } from "../lib/api";
import { parseApiError } from "../lib/apiErrors";
import { usePolling } from "../lib/usePolling";
import { writeSettings } from "../lib/settingsWrites";
import { mapSharedFilesToCtx, type SharedContextResponse } from "../lib/workspaceContext";
import { orchestratorToApiPayload } from "../lib/orchestratorConfig";
import { CliInstallHint } from "./CliInstallHint";
import { SessionHistory } from "./SessionHistory";
import { CustomCliPanel } from "./CustomCliPanel";
import { listCustomClis } from "../lib/customCli";
import { sortProvidersByHealth } from "../lib/providerSort";
import { formatShortcut } from "../lib/shortcuts";

type Tab =
  | "general"
  | "providers"
  | "cli-setup"
  | "custom-cli"
  | "terminals"
  | "orchestrator"
  | "context"
  | "notifications"
  | "shortcuts"
  | "sessions"
  | "privacy"
  | "about";

const TABS: { id: Tab; label: string; icon: typeof Folder; desc: string }[] = [
  { id: "general", label: "General", icon: Folder, desc: "Workspace · appearance · font" },
  { id: "providers", label: "Providers", icon: Plug, desc: "Accounts and models" },
  { id: "cli-setup", label: "Set up CLIs", icon: Wrench, desc: "Install and verify" },
  { id: "custom-cli", label: "Custom CLIs", icon: TerminalIcon, desc: "User-registered executables" },
  { id: "terminals", label: "Terminals", icon: TerminalIcon, desc: "Live per-agent terminals" },
  { id: "orchestrator", label: "Orchestrator", icon: Cpu, desc: "Model · routing · caps" },
  { id: "context", label: "Context", icon: Layers, desc: "Sync · auto-generated files" },
  { id: "notifications", label: "Notifications", icon: Bell, desc: "Sound · desktop alerts" },
  { id: "shortcuts", label: "Shortcuts", icon: Keyboard, desc: "Keyboard map" },
  { id: "sessions", label: "Sessions", icon: History, desc: "History · spend · artifacts" },
  { id: "privacy", label: "Privacy", icon: ShieldCheck, desc: "Telemetry · local data" },
  { id: "about", label: "About", icon: Info, desc: "Version · license · credits" },
];

const TAB_IDS = new Set<string>(TABS.map((t) => t.id));

function isValidTab(value?: string): value is Tab {
  return typeof value === "string" && TAB_IDS.has(value);
}

function SyncIndicator({
  syncState,
  retrySync,
}: {
  syncState: SyncState;
  retrySync: () => void;
}) {
  if (syncState === "synced") {
    return (
      <span className="flex items-center gap-1.5 text-2xs font-medium normal-case tracking-normal text-fg-subtle">
        <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
        Saved
      </span>
    );
  }
  if (syncState === "saving") {
    return (
      <span className="flex items-center gap-1.5 text-2xs font-medium normal-case tracking-normal text-fg-subtle">
        <span className="h-1.5 w-1.5 rounded-full bg-amber-500 motion-safe:animate-pulse" />
        Saving...
      </span>
    );
  }
  return (
    <button
      type="button"
      onClick={retrySync}
      className="flex items-center gap-1.5 rounded-xs text-2xs font-semibold normal-case tracking-normal text-red-700 hover:underline dark:text-red-300"
      title="Settings sync failed. Click to retry."
    >
      <span className="h-1.5 w-1.5 rounded-full bg-red-500" />
      Not saved — Retry
    </button>
  );
}

export function Settings({
  onClose,
  clis = [],
  initialTab,
  onRuntime,
  activeSessionId = null,
  parallelism,
  onSessionsCleared,
}: {
  onClose: () => void;
  clis?: CliRuntime[];
  initialTab?: string;
  onRuntime?: (providerId: number | undefined, runtimeId: number | undefined) => void;
  activeSessionId?: number | null;
  parallelism?: number;
  onSessionsCleared?: () => void;
}) {
  const [tab, setTab] = useState<Tab>(() => (isValidTab(initialTab) ? initialTab : "providers"));
  const { syncState, retrySync, orchestrator } = useStore();
  const effectiveParallelism = parallelism ?? orchestrator.parallelism;

  useEffect(() => {
    if (isValidTab(initialTab)) {
      setTab(initialTab);
    }
  }, [initialTab]);

  return (
    <div className="h-full min-h-0 overflow-hidden">
      <div className="mx-auto flex h-full max-w-[1200px] flex-col md:flex-row">
        {/* Mobile: horizontal scrollable tab bar */}
        <div className="flex w-full shrink-0 items-center justify-between border-b border-line bg-surface-panel px-3 py-2 md:hidden">
          <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto scrollbar-hide">
            <button
              onClick={onClose}
              aria-label="Back"
              className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-fg-subtle hover:bg-surface-hover hover:text-fg"
            >
              <ArrowLeft className="size-4" />
            </button>
            {TABS.map((t) => (
              <button
                key={t.id}
                onClick={() => setTab(t.id)}
                aria-current={tab === t.id ? "page" : undefined}
                className={`flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-xs transition-colors ${
                  tab === t.id
                    ? "bg-surface-selected font-semibold text-accent-fg"
                    : "text-fg-muted hover:bg-surface-hover hover:text-fg"
                }`}
              >
                <t.icon className="h-3 w-3" />
                {t.label}
              </button>
            ))}
          </div>
          <div className="pl-2 shrink-0">
            <SyncIndicator syncState={syncState} retrySync={retrySync} />
          </div>
        </div>

        {/* Desktop sidebar */}
        <aside className="hidden w-[248px] shrink-0 overflow-y-auto border-r border-line bg-surface-panel px-3 py-4 md:block">
          <button
            onClick={onClose}
            className="mb-4 inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs text-fg-subtle hover:bg-surface-hover hover:text-fg"
          >
            <ArrowLeft className="h-3 w-3" /> Back
          </button>
          <div className="flex items-center justify-between px-2 text-2xs font-semibold uppercase tracking-wider text-fg-subtle">
            <span>Settings</span>
            <SyncIndicator syncState={syncState} retrySync={retrySync} />
          </div>
          <div className="mt-3 space-y-0.5">
            {TABS.map((t) => (
              <button
                key={t.id}
                onClick={() => setTab(t.id)}
                aria-current={tab === t.id ? "page" : undefined}
                className={`flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left transition-colors ${
                  tab === t.id
                    ? "bg-surface-selected text-accent-fg"
                    : "text-fg-muted hover:bg-surface-hover hover:text-fg"
                }`}
              >
                <t.icon className="h-3.5 w-3.5" />
                <div className="flex-1 leading-tight">
                  <div className={`text-ui ${tab === t.id ? "font-semibold" : ""}`}>{t.label}</div>
                  <div
                    className="truncate text-2xs font-normal text-fg-subtle"
                  >
                    {t.desc}
                  </div>
                </div>
              </button>
            ))}
          </div>
        </aside>

        <div className="scrollbar-thin min-w-0 flex-1 overflow-y-auto px-4 pb-12 pt-5 sm:px-6 md:px-8 md:pt-7">
          <motion.div
            key={tab}
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.18 }}
          >
            {tab === "general" && <GeneralPanel />}
            {tab === "providers" && <ProvidersPanel />}
            {tab === "cli-setup" && <CliSetupPanel />}
            {tab === "custom-cli" && <CustomCliPanel />}
            {tab === "terminals" && (
              <TerminalsPanel
                clis={clis}
                onRuntime={onRuntime}
                sessionId={activeSessionId}
                parallelism={effectiveParallelism}
              />
            )}
            {tab === "orchestrator" && <OrchestratorPanel />}
            {tab === "context" && <ContextPanel agentCount={clis.length} />}
            {tab === "notifications" && <NotificationsPanel />}
            {tab === "shortcuts" && <ShortcutsPanel />}
            {tab === "sessions" && <SessionsPanel onSessionsCleared={onSessionsCleared} />}
            {tab === "privacy" && <PrivacyPanel />}
            {tab === "about" && <AboutPanel />}
          </motion.div>
        </div>
      </div>
    </div>
  );
}

function SectionTitle({ title, sub }: { title: string; sub: string }) {
  return (
    <div className="mb-6">
      <h2 className="text-xl font-semibold tracking-tight text-fg">{title}</h2>
      <p className="mt-1 text-ui text-fg-muted">{sub}</p>
    </div>
  );
}

// Gives a Toggle inside a Row the row's title as its accessible name.
const RowLabel = createContext<string | undefined>(undefined);

function Row({
  title,
  desc,
  children,
}: {
  title: string;
  desc?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col items-start justify-between gap-3 border-b border-line px-1 py-4 sm:flex-row sm:items-center sm:gap-6">
      <div className="min-w-0">
        <div className="text-ui font-medium text-fg">{title}</div>
        {desc && <div className="mt-0.5 text-xs leading-relaxed text-fg-subtle">{desc}</div>}
      </div>
      <div className="w-full shrink-0 sm:w-auto"><RowLabel.Provider value={title}>{children}</RowLabel.Provider></div>
    </div>
  );
}

function Toggle({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label?: string }) {
  const rowLabel = useContext(RowLabel);
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label ?? rowLabel}
      onClick={() => onChange(!on)}
      className={`relative h-5 w-9 shrink-0 rounded-full transition-colors ${
        on ? "" : "bg-zinc-300 dark:bg-white/20"
      }`}
      style={on ? { backgroundColor: "var(--app-accent)" } : undefined}
    >
      <motion.span
        layout
        transition={{ type: "spring", stiffness: 600, damping: 35 }}
        className={`absolute top-0.5 h-4 w-4 rounded-full bg-white shadow ${
          on ? "right-0.5" : "left-0.5"
        }`}
      />
    </button>
  );
}

async function saveSettingsPreferences(
  preferences: Record<string, unknown>,
  successMessage: string,
) {
  try {
    const res = await writeSettings("/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ preferences }),
    });
    if (!res.ok) throw new Error(await res.text());
    toast.success(successMessage);
    return true;
  } catch (err) {
    console.error(err);
    toast.error("Could not save settings.");
    return false;
  }
}

function ApplyButton({
  onClick,
  label = "Apply changes",
}: {
  onClick: () => Promise<unknown> | unknown;
  label?: string;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <div className="mt-4 flex justify-end">
      <button
        type="button"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          try {
            await onClick();
          } finally {
            setBusy(false);
          }
        }}
        className="inline-flex h-8 items-center gap-1.5 rounded-md bg-accent-solid px-3 text-ui font-medium text-white shadow-xs transition-colors hover:bg-accent-solid-hover disabled:opacity-50"
      >
        <Save className="size-3.5" />
        {busy ? "Saving..." : label}
      </button>
    </div>
  );
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value >= 10 || index === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[index]}`;
}

function GeneralPanel() {
  const { workspace, setWorkspace, prefs, setPrefs, setOnboarded } = useStore();
  const { theme, toggle } = useTheme();

  // WS-2: workspace state for the inline editor
  const [editingPath, setEditingPath] = useState(workspace?.path || "");
  const [pathValid, setPathValid] = useState<boolean | null>(workspace?.path ? true : null);
  const [pathValidating, setPathValidating] = useState(false);
  const [pathError, setPathError] = useState<string | null>(null);
  const [browseOpen, setBrowseOpen] = useState(false);
  const validationRequest = useRef(0);
  const applyingPath = useRef(false);

  useEffect(() => {
    validationRequest.current++;
    setPathValidating(false);
    setEditingPath(workspace?.path || "");
    setPathValid(workspace?.path ? true : null);
    setPathError(null);
  }, [workspace?.path]);

  const handleValidatePath = async (path: string) => {
    const request = ++validationRequest.current;
    const trimmed = path.trim();
    if (!trimmed) { setPathValid(null); setPathError(null); return; }
    setPathValidating(true);
    try {
      const res = await apiFetch(
        `/workspace/validate-path?path=${encodeURIComponent(trimmed)}&require_existing=true`,
        { timeoutMs: 10_000 },
      );
      if (request !== validationRequest.current) return;
      if (res.ok) {
        const data = await res.json();
        if (request !== validationRequest.current) return;
        setPathValid(!!data.valid);
        setPathError(data.error || null);
        if (data.valid) {
          toast.success("Workspace path is valid.");
        } else {
          toast.error(data.error || "Invalid workspace path.");
        }
      } else {
        setPathValid(false);
        setPathError("Validation service error.");
        toast.error("Validation service error.");
      }
    } catch {
      if (request !== validationRequest.current) return;
      setPathValid(false);
      setPathError("Validation service offline.");
      toast.error("Validation service offline.");
    } finally {
      if (request === validationRequest.current) setPathValidating(false);
    }
  };

  const saveFolder = async (path: string) => {
    if (applyingPath.current) return;
    applyingPath.current = true;
    validationRequest.current++;
    setPathValidating(false);
    try {
      const project = await activateProject(path, "");
      setWorkspace({path: project.path, name: project.name});
      setEditingPath(project.path);
      setPathValid(true);
      setPathError(null);
      notifySessionsChanged();
      toast.success("Project opened.");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Cannot open project.");
    } finally {
      applyingPath.current = false;
    }
  };

  const handlePickFolder = async () => {
    const pick = window.electronAPI?.selectWorkspaceFolder;
    if (pick) {
      try {
        const path = await pick();
        if (path?.trim()) await saveFolder(path.trim());
      } catch {
        setBrowseOpen(true);
      }
      return;
    }
    setBrowseOpen(true);
  };

  const handleApplyPath = () => {
    if (editingPath.trim() && pathValid) void saveFolder(editingPath.trim());
  };

  return (
    <>
      <SectionTitle title="General" sub="Workspace location, appearance, and typography." />

      <div className="rounded-xl border border-zinc-200/70 bg-white/60 px-4 dark:border-white/[0.06] dark:bg-zinc-950/40">
        {/* WS-2: Full workspace row with text input + Validate + optional picker */}
        <div className="flex flex-col gap-3 border-b border-zinc-200/70 px-1 py-4 dark:border-white/[0.05]">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="text-ui text-fg">Workspace folder</div>
              {workspace?.path ? (
                <div className="mt-0.5 font-mono text-2xs text-emerald-600 dark:text-emerald-400">
                  Active workspace: {workspace.path}
                </div>
              ) : (
                <div className="mt-0.5 font-mono text-2xs text-amber-600 dark:text-amber-400">
                  No active workspace configured.
                </div>
              )}
            </div>
            <button
              onClick={() => void handlePickFolder()}
              className="shrink-0 rounded-md border border-zinc-200/70 bg-white px-3 py-1.5 text-xs text-zinc-700 hover:bg-zinc-50 dark:border-white/[0.07] dark:bg-white/[0.02] dark:text-zinc-200 dark:hover:bg-white/[0.06]"
            >
              Browse…
            </button>
          </div>
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center gap-2">
              <input
                value={editingPath}
                aria-label="Workspace folder"
                onChange={(e) => {
                  validationRequest.current++;
                  setPathValidating(false);
                  setEditingPath(e.target.value);
                  setPathValid(null);
                  setPathError(null);
                }}
                placeholder="~/projects/your-app or C:\Projects\app"
                className="flex-1 rounded-lg border border-zinc-200/70 bg-white px-3 py-1.5 font-mono text-xs text-zinc-800 outline-none focus:border-violet-400 dark:border-white/[0.06] dark:bg-white/[0.02] dark:text-zinc-200"
              />
              <button
                type="button"
                disabled={!editingPath.trim() || pathValidating}
                onClick={() => void handleValidatePath(editingPath)}
                className="shrink-0 rounded-md border border-zinc-200/70 bg-white px-2.5 py-1.5 text-xs text-zinc-700 hover:bg-zinc-50 disabled:opacity-40 dark:border-white/[0.07] dark:bg-white/[0.02] dark:text-zinc-200 dark:hover:bg-white/[0.06]"
              >
                {pathValidating ? "Checking…" : "Validate"}
              </button>
              <button
                type="button"
                disabled={pathValid !== true || !editingPath.trim()}
                onClick={handleApplyPath}
                className="shrink-0 rounded-md bg-zinc-900 px-2.5 py-1.5 text-xs text-white disabled:opacity-40 dark:bg-white dark:text-zinc-900"
              >
                Apply
              </button>
            </div>
            {pathValid === true && (
              <p className="font-mono text-2xs text-emerald-700 dark:text-emerald-400">✓ Valid path</p>
            )}
            {pathValid === false && (
              <p className="font-mono text-2xs text-rose-600 dark:text-rose-300">
                ✗ {pathError || "Invalid path."}
              </p>
            )}
          </div>
        </div>
        <Row title="Setup wizard" desc="Re-run the 3-step workspace & subscription sign-in wizard">
          <button
            type="button"
            onClick={() => setOnboarded(false)}
            className="rounded-md border border-zinc-200/70 bg-white px-3 py-1.5 text-xs font-medium text-zinc-700 hover:bg-zinc-50 dark:border-white/[0.07] dark:bg-white/[0.02] dark:text-zinc-200 dark:hover:bg-white/[0.06]"
          >
            Open setup wizard
          </button>
        </Row>
        <Row title="Theme" desc="Dark or light">
          <button
            onClick={toggle}
            className="flex items-center gap-1.5 rounded-md border border-zinc-200/70 bg-white px-3 py-1.5 text-xs text-zinc-700 hover:bg-zinc-50 dark:border-white/[0.07] dark:bg-white/[0.02] dark:text-zinc-200"
          >
            {theme === "dark" ? <Moon className="h-3 w-3" /> : <Sun className="h-3 w-3" />}
            {theme === "dark" ? "Dark" : "Light"}
          </button>
        </Row>
        <Row title="Font size" desc="Density of chat & terminal text">
          <div className="flex items-center gap-1">
            {(["sm", "md", "lg"] as const).map((s) => (
              <button
                key={s}
                type="button"
                aria-pressed={prefs.fontSize === s}
                onClick={() => setPrefs((p) => ({ ...p, fontSize: s }))}
                className={`rounded-md px-2 py-1 text-2xs font-medium ${
                  prefs.fontSize === s
                    ? "bg-zinc-900 text-white dark:bg-white dark:text-zinc-900"
                    : "border border-zinc-200/70 bg-white text-zinc-600 dark:border-white/[0.06] dark:bg-white/[0.02] dark:text-zinc-300"
                }`}
              >
                <Type className="mr-1 inline h-2.5 w-2.5" aria-hidden="true" />
                {{ sm: "Small", md: "Medium", lg: "Large" }[s]}
              </button>
            ))}
          </div>
        </Row>
        <Row title="Editor accent" desc="Used for primary buttons & highlights">
          <div className="flex items-center gap-1.5">
            {ACCENT_COLORS.map((c) => {
              const active = prefs.accentColor === c;
              return (
              <button
                key={c}
                type="button"
                aria-pressed={active}
                aria-label={`Use ${c} accent`}
                title={`Use ${c} accent`}
                onClick={() => setPrefs((p) => ({ ...p, accentColor: c }))}
                className={`flex h-5 w-5 items-center justify-center rounded-full transition ${
                  active
                    ? "ring-2 ring-fg ring-offset-2 ring-offset-surface-panel"
                    : "ring-1 ring-black/15 hover:scale-110 dark:ring-white/20"
                }`}
                style={{ background: c }}
              >
                {active && <Check className="h-3 w-3 text-white" />}
              </button>
              );
            })}
          </div>
        </Row>
      </div>
      <ApplyButton
        onClick={() => {
          const payload: Record<string, unknown> = {
            "ui.prefs.fontSize": prefs.fontSize,
            "ui.prefs.accentColor": prefs.accentColor,
          };
          if (workspace?.path && workspace?.name) {
            payload["ui.workspace.path"] = workspace.path;
            payload["ui.workspace.name"] = workspace.name;
          }
          return saveSettingsPreferences(payload, "General settings saved.");
        }}
      />
      <FolderPickerModal
        open={browseOpen}
        initialPath={editingPath}
        onSelect={(picked) => void saveFolder(picked)}
        onClose={() => setBrowseOpen(false)}
      />
    </>
  );
}

// Where to obtain an API key for each provider (shown inline next to the key field).
const KEY_HELP: Record<string, { url: string; label: string }> = {
  grok: { url: "https://console.x.ai/", label: "console.x.ai → API Keys" },
  gemini: { url: "https://aistudio.google.com/apikey", label: "aistudio.google.com → Get API key" },
  "gemini-api": { url: "https://aistudio.google.com/apikey", label: "aistudio.google.com → Get API key" },
  deepseek: { url: "https://platform.deepseek.com/api_keys", label: "platform.deepseek.com → API keys" },
  "deepseek-api": { url: "https://platform.deepseek.com/api_keys", label: "platform.deepseek.com → API keys" },
  claude: { url: "https://console.anthropic.com/settings/keys", label: "console.anthropic.com → API keys" },
  codex: { url: "https://platform.openai.com/api-keys", label: "platform.openai.com → API keys" },
  kimi: { url: "https://platform.moonshot.ai/console/api-keys", label: "platform.moonshot.ai → API keys" },
  cline: { url: "https://console.anthropic.com/settings/keys", label: "BYOK — paste any Anthropic/OpenAI key" },
};

type CliAuthStatus = { loggedIn: boolean; detail: string; plan: string };

function ProvidersPanel() {
  const { providers, setProviders, setOnboarded } = useStore();
  const [customCount, setCustomCount] = useState<number | null>(null);
  const [cliAuthMap, setCliAuthMap] = useState<Record<string, CliAuthStatus>>({});

  const sortedProviders = useMemo(
    () => sortProvidersByHealth(providers),
    [providers],
  );

  useEffect(() => {
    let cancelled = false;
    listCustomClis()
      .then((rows) => {
        if (!cancelled) setCustomCount(rows.length);
      })
      .catch(() => {
        if (!cancelled) setCustomCount(null);
      });
    void apiFetch("/onboarding/cli-auth-status", { timeoutMs: 50_000 })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (cancelled || !data?.clis) return;
        const map: Record<string, CliAuthStatus> = {};
        for (const c of data.clis) {
          map[c.id] = {
            loggedIn: Boolean(c.logged_in),
            detail: String(c.auth_detail || ""),
            plan: String(c.plan_label || ""),
          };
        }
        setCliAuthMap(map);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <>
      <SectionTitle title="Accounts" sub="Choose which signed-in account each agent uses." />
      <AccountProfiles />
      <SectionTitle title="Providers" sub="Enabled agents, API keys and model preferences." />
      <div className="space-y-2">
        {sortedProviders.map((p) => (
          <ProviderRow
            key={p.id}
            p={p}
            cliAuth={cliAuthMap[p.id]}
            onOpenWizard={() => setOnboarded(false)}
            onChange={(np) =>
              setProviders((prev) => prev.map((x) => (x.id === p.id ? { ...x, ...np } : x)))
            }
          />
        ))}
      </div>

      {customCount !== null && customCount > 0 && (
        <div className="mt-6 rounded-xl border border-dashed border-violet-200 bg-violet-50/40 px-4 py-3 text-xs text-violet-700 dark:border-violet-500/30 dark:bg-violet-500/10 dark:text-violet-200">
          {customCount} custom {customCount === 1 ? "CLI is" : "CLIs are"} also available —
          registered executables that surface alongside the bundled providers.
          Manage them in the <span className="font-medium">Custom CLIs</span> tab.
        </div>
      )}
    </>
  );
}

function ProviderRow({
  p,
  cliAuth,
  onOpenWizard,
  onChange,
}: {
  p: Provider;
  cliAuth?: CliAuthStatus;
  onOpenWizard?: () => void;
  onChange: (p: Partial<Provider>) => void;
}) {
  const [open, setOpen] = useState(false);
  const [show, setShow] = useState(false);
  const [secret, setSecret] = useState("");
  const [hasStoredCredential, setHasStoredCredential] = useState(false);
  const [credentialError, setCredentialError] = useState(false);
  const toggling = useRef(false);
  const [busy, setBusy] = useState(false);
  // B-HIGH-04: loading state while credentials are being fetched from backend.
  const [credLoading, setCredLoading] = useState(false);

  useEffect(() => {
    setSecret("");
    setShow(false);
    if (!open || !p.dbId) return;
    let cancelled = false;
    setCredLoading(true);
    setCredentialError(false);
    setHasStoredCredential(false);
    void (async () => {
      try {
        const r = await apiFetch(`/providers/${p.dbId}/credentials?credential_name=default`);
        if (r.status === 404) return;
        if (!r.ok) throw new Error();
        if (!cancelled) {
          const j = await r.json();
          if (!cancelled) setHasStoredCredential(Boolean(j.has_credentials));
        }
      } catch {
        if (!cancelled) setCredentialError(true);
      } finally {
        if (!cancelled) setCredLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, p.dbId]);


  const persistEnabled = async (v: boolean) => {
    if (toggling.current || busy) return;
    if (!p.dbId) return toast.error("Provider unavailable. Reconnect to the local engine.");
    toggling.current = true;
    onChange({ enabled: v });
    try {
      const r = await apiFetch(`/providers/${p.dbId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ is_enabled: v }),
      });
      if (!r.ok) throw new Error();
    } catch {
      toast.error(`Could not update ${p.name}. Please retry.`);
      onChange({ enabled: !v });
    } finally {
      toggling.current = false;
    }
  };

  const save = async () => {
    if (!p.dbId) return;
    setBusy(true);
    try {
      const providerRes = await apiFetch(`/providers/${p.dbId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ is_enabled: p.enabled, default_model: p.model }),
      });
      if (!providerRes.ok) {
        throw new Error(await providerRes.text());
      }

      let nextConfigured = p.configured;
      if (
        (p.authMethod === "api_key" || p.authMethod === "bearer") &&
        secret.trim() &&
        secret !== "***" &&
        !secret.includes("***")
      ) {
        const r = await apiFetch(`/providers/${p.dbId}/credentials`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            credential_name: "default",
            api_key: secret.trim(),
          }),
        });
        if (!r.ok) {
          throw new Error(await r.text());
        }
        nextConfigured = true;
        setSecret("");
        setShow(false);
        setCredentialError(false);
        setHasStoredCredential(true);
      } else if (p.authMethod === "account") {
        nextConfigured = Boolean(cliAuth?.loggedIn);
      } else if (p.authMethod === "api_key" || p.authMethod === "bearer") {
        nextConfigured = credentialError ? p.configured : hasStoredCredential;
      } else if (p.authMethod === "ssh") {
        nextConfigured = Boolean(p.endpoint?.trim()) || p.configured;
      } else if (p.authMethod === "oauth") {
        nextConfigured = p.configured;
      }
      const prefRes = await writeSettings("/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          preferences: {
            [`cli.${p.id}.dailyCap`]: p.dailyCap,
            [`cli.${p.id}.authMethod`]: p.authMethod,
            [`cli.${p.id}.model`]: p.model,
            [`cli.${p.id}.configured`]: nextConfigured,
          },
        }),
      });
      if (!prefRes.ok) {
        throw new Error(await parseApiError(prefRes));
      }
      onChange({ configured: nextConfigured });
      toast.success(`${p.name} settings saved.`);
    } catch (e) {
      console.error(e);
      toast.error(`Could not save ${p.name} settings.`);
    } finally {
      setBusy(false);
    }
  };

  const revoke = async () => {
    if (!p.dbId) return;
    if (!confirm(`Delete the saved default API key for ${p.name}?`)) {
      return;
    }
    setBusy(true);
    try {
      const res = await apiFetch(`/providers/${p.dbId}/credentials?credential_name=default`, { method: "DELETE" });
      if (!res.ok) {
        throw new Error(await parseApiError(res));
      }
      setSecret("");
      setHasStoredCredential(false);
      onChange({ configured: false });
      toast.success(`${p.name} default key removed from this app.`);
    } catch (e) {
      console.error(e);
      toast.error(`Could not revoke ${p.name} credentials.`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="overflow-hidden rounded-xl border border-zinc-200/70 bg-white/60 dark:border-white/[0.06] dark:bg-zinc-950/40">
      <div className="flex w-full items-center gap-3 pr-4">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
          className="flex min-w-0 flex-1 items-center gap-3 px-4 py-3 text-left"
        >
          <span className={`${p.color} font-mono text-lg leading-none`}>{p.glyph}</span>
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-2">
              <span className="truncate text-ui text-fg">{p.name}</span>
              <span
                className={`shrink-0 rounded-md border px-1.5 py-0.5 text-2xs font-medium ${
                  p.configured
                    ? "border-emerald-300/40 bg-emerald-50 text-emerald-700 dark:border-emerald-400/20 dark:bg-emerald-400/[0.08] dark:text-emerald-300"
                    : "border-amber-300/40 bg-amber-50 text-amber-700 dark:border-amber-400/20 dark:bg-amber-400/[0.08] dark:text-amber-300"
                }`}
              >
                {p.configured ? "Configured" : "Needs setup"}
              </span>
            </span>
            <span className="mt-0.5 block truncate font-mono text-2xs text-fg-subtle">
              {p.authMethod === "api_key" ? `API key · ${p.model} · $${p.dailyCap}/day cap` : "CLI account · provider limits apply"}
            </span>
          </span>
        </button>
        <Toggle on={p.enabled} onChange={persistEnabled} label={`Use ${p.name}`} />
      </div>
      {open && (
        <div className="space-y-3 border-t border-zinc-200/70 bg-zinc-50/40 px-4 py-4 dark:border-white/[0.05] dark:bg-black/30">
          {/* B-HIGH-04: Show spinner while credentials are loading from backend */}
          {credLoading && (
            <div className="flex items-center gap-2 py-6 text-xs text-fg-subtle">
              <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-zinc-300 border-t-zinc-600 dark:border-white/20 dark:border-t-white/60" />
              Loading credentials…
            </div>
          )}
          {!credLoading && (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="font-medium mb-1 block text-2xs tracking-[0.2em] text-fg-subtle">
                Auth method
              </label>
              <Dropdown
                value={p.authMethod}
                options={p.authMethods}
                onChange={(v) => onChange({ ...p, authMethod: v as AuthMethod })}
                mono={false}
              />
            </div>
            <div>
              <label className="font-medium mb-1 block text-2xs tracking-[0.2em] text-fg-subtle">
                Model
              </label>
              <Dropdown
                value={p.model}
                options={p.models}
                onChange={(m) => onChange({ ...p, model: m })}
              />
            </div>
          </div>
          )}
          {!credLoading && (p.authMethod === "ssh" ? (
            <div>
              <label className="font-medium mb-1 block text-2xs tracking-[0.2em] text-fg-subtle">
                Host
              </label>
              <input
                value={p.endpoint || ""}
                onChange={(e) => onChange({ ...p, endpoint: e.target.value })}
                className={inp + " font-mono w-full"}
              />
            </div>
          ) : p.authMethod === "oauth" || p.authMethod === "account" ? (
            <div className="rounded-lg border border-zinc-200 bg-white p-3 dark:border-zinc-800 dark:bg-[#111318]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="text-xs font-medium text-fg">
                    {cliAuth?.plan || `${p.accountProvider || p.name} account`}
                  </div>
                  <div className="mt-0.5 font-mono text-2xs text-fg-subtle">
                    {cliAuth
                      ? cliAuth.detail
                      : "Checks sign-in through the local CLI."}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => onOpenWizard?.()}
                  className="rounded-md bg-zinc-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
                >
                  {cliAuth?.loggedIn ? "Manage sign-in" : "Sign in via Setup Wizard"}
                </button>
              </div>
            </div>
          ) : (
            <div>
              <label className="font-medium mb-1 block text-2xs tracking-[0.2em] text-fg-subtle">
                Secret
              </label>
              <div className="flex items-center gap-1">
                <input
                  type={show ? "text" : "password"}
                  value={secret}
                  onChange={(e) => setSecret(e.target.value)}
                  aria-label={`${p.name} API key`}
                  placeholder={hasStoredCredential ? "Key saved. Enter a replacement" : "Enter API key"}
                  className={inp + " font-mono flex-1"}
                />
                <button
                  type="button"
                  aria-label={show ? "Hide API key" : "Show API key"}
                  onClick={() => setShow((s) => !s)}
                  className="rounded-md border border-zinc-200/70 bg-white p-2 text-fg-subtle dark:border-white/[0.06] dark:bg-white/[0.02] dark:text-zinc-300"
                >
                  {show ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                </button>
              </div>
              {credentialError && <p role="alert" className="mt-1 text-xs text-amber-700 dark:text-amber-300">Could not check for a saved key. Reopen this provider to retry.</p>}
              {KEY_HELP[p.id] && (
                <a
                  href={KEY_HELP[p.id].url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="mt-1.5 inline-flex items-center gap-1 text-2xs text-fg-subtle hover:text-zinc-700 dark:hover:text-zinc-300"
                >
                  Get an API key: {KEY_HELP[p.id].label} ↗
                </a>
              )}
            </div>
          ))}
          {!credLoading && <CliInstallHint providerId={p.id} />}
          {!credLoading && (
          <div>
            <label className="font-medium mb-1 block text-2xs tracking-[0.2em] text-fg-subtle">
              Daily cap (USD)
            </label>
            <input
              type="number"
              min={0}
              value={p.dailyCap}
              onChange={(e) => onChange({ ...p, dailyCap: Math.max(0, Number(e.target.value) || 0) })}
              className={inp + " font-mono w-full"}
            />
          </div>
          )}
          {!credLoading && (
          <div className="flex justify-end gap-2">
            {p.authMethod !== "account" && p.authMethod !== "oauth" && (
              <button
                type="button"
                disabled={busy || !p.dbId || !hasStoredCredential}
                onClick={() => void revoke()}
                className="flex items-center gap-1 rounded-md border border-rose-300/40 bg-rose-50 px-2 py-1 text-xs text-rose-700 hover:bg-rose-100 disabled:opacity-40 dark:border-rose-400/20 dark:bg-rose-400/[0.08] dark:text-rose-300"
              >
                <Trash2 className="h-3 w-3" /> Remove saved key
              </button>
            )}
            <button
              type="button"
              disabled={busy || !p.dbId}
              onClick={() => void save()}
              className="flex items-center gap-1 rounded-md bg-zinc-900 px-2 py-1 text-xs text-white disabled:opacity-40 dark:bg-white dark:text-zinc-900"
            >
              <Save className="h-3 w-3" /> Save
            </button>
          </div>
          )}
        </div>
      )}


    </div>
  );
}

function TerminalsPanel({
  clis,
  onRuntime,
  sessionId = null,
  parallelism = 4,
}: {
  clis: CliRuntime[];
  onRuntime?: (providerId: number | undefined, runtimeId: number | undefined) => void;
  sessionId?: number | null;
  parallelism?: number;
}) {
  const [filter, setFilter] = useState<"all" | "executing" | "idle" | "limited" | "permission">("all");
  const filtered = clis.filter((c) => (filter === "all" ? true : c.state === filter));
  const activeRuntimes = clis.filter((c) => c.runtimeId != null).length;

  return (
    <>
      <SectionTitle title="Terminals" sub="Live per-CLI terminals — output, quotas, and pending approvals." />
      <div className="mb-3 flex flex-wrap items-center gap-1.5">
        {(
          [
            ["all", "All"],
            ["executing", "Active"],
            ["idle", "Idle"],
            ["limited", "Limited"],
            ["permission", "Approval"],
          ] as const
        ).map(([k, l]) => (
          <button
            key={k}
            onClick={() => setFilter(k)}
            className={`rounded-md px-2.5 py-1 font-mono text-2xs transition ${
              filter === k
                ? "bg-zinc-900 text-white dark:bg-white dark:text-zinc-900"
                : "border border-zinc-200/70 bg-white text-zinc-600 hover:bg-zinc-50 dark:border-white/[0.07] dark:bg-white/[0.02] dark:text-zinc-300 dark:hover:bg-white/[0.06]"
            }`}
          >
            {l}
          </button>
        ))}
      </div>
      <div className="grid gap-3 lg:grid-cols-2">
        {filtered.map((c) => (
          // lazyConnect: opening this tab must not spawn a PTY per provider —
          // each card offers "Connect terminal" on demand instead.
          <TerminalCard
            key={c.id}
            cli={c}
            defaultMenuOpen={false}
            lazyConnect
            onRuntime={onRuntime}
            sessionId={sessionId}
            spawnAllowed={activeRuntimes < parallelism || c.runtimeId != null}
          />
        ))}
        {filtered.length === 0 && (
          <div className="col-span-full rounded-xl border border-dashed border-zinc-300/70 bg-zinc-50/50 px-6 py-10 text-center text-xs text-fg-subtle dark:border-white/10 dark:bg-white/[0.02]">
            No agents match this filter.
          </div>
        )}
      </div>
    </>
  );
}

const ORCH_MODELS = [
  "auto",
  "claude-cli",
  "gemini-cli",
  "codex-cli",
  "grok-3",
  "gemini-api",
  "deepseek-chat",
] as const;
const ORCH_MODEL_LABELS: Record<string, string> = {
  auto: "Auto (eligible CLI accounts)",
  "claude-cli": "Claude Code",
  "gemini-cli": "Antigravity CLI",
  "codex-cli": "Codex CLI",
  "grok-3": "Grok 3 (API Key)",
  "gemini-api": "Gemini API (API key)",
  "deepseek-chat": "DeepSeek Chat (API Key)",
};
const ROUTING = ["specialty", "round_robin", "cheapest"] as const;
const ROUTING_LABELS: Record<string, string> = {
  specialty: "Specialty-based (recommended)",
  round_robin: "Round-robin",
  cheapest: "Cheapest first",
};

function OrchestratorPanel() {
  const { orchestrator, setOrchestrator } = useStore();
  const [brains, setBrains] = useState<
    {
      provider_id: string;
      display_name: string;
      auth_type: string;
      ready: boolean;
      default_model: string;
      models: string[];
      status_detail?: string;
      capacity?: { band: string; remaining: number | null; retry_at: number | null; source: string };
    }[]
  >([]);

  useEffect(() => {
    let cancelled = false;
    void apiFetch("/orchestrator/brains", { timeoutMs: 25_000 })
      .then((r) => (r.ok ? r.json() : []))
      .then((rows) => {
        if (!cancelled && Array.isArray(rows)) setBrains(rows);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <>
      <SectionTitle
        title="Orchestrator"
        sub="Planner, worker models, and provider quota."
      />
      <div className="mb-4 rounded-xl border border-zinc-200 bg-white px-4 py-3.5 text-xs leading-relaxed text-zinc-600 dark:border-zinc-800 dark:bg-[#111318] dark:text-zinc-300">
        <h3 className="font-medium text-fg">Subscription capacity</h3>
        <div className="mt-2 grid gap-2 sm:grid-cols-3">
          {brains.filter((brain) => brain.auth_type === "subscription_cli").map((brain) => (
            <div key={brain.provider_id} title={brain.status_detail} className="rounded-lg border border-zinc-200 p-2.5 dark:border-zinc-800">
              <div className="font-medium text-fg">{brain.display_name}</div>
              <div className="mt-0.5">
                {brain.ready
                  ? brain.capacity?.remaining != null
                    ? Math.round(brain.capacity.remaining * 100) + "% remaining"
                    : "Quota unknown"
                  : "Sign-in unverified or disabled"}
              </div>
              {brain.ready && brain.capacity && (
                <div className="mt-0.5 text-2xs capitalize text-fg-subtle">
                  {brain.capacity.band} · {brain.capacity.source}
                  {brain.capacity.retry_at ? " · " + new Date(brain.capacity.retry_at * 1000).toLocaleTimeString() : ""}
                </div>
              )}
            </div>
          ))}
          {brains.length === 0 && <span className="text-fg-subtle">Checking providers…</span>}
        </div>
      </div>
      <div className="rounded-xl border border-zinc-200/70 bg-white/60 px-4 dark:border-white/[0.06] dark:bg-zinc-950/40">
        <Row title="Orchestrator brain" desc="Preferred planner brain (falls back automatically if unavailable)">
          <div className="w-full sm:w-[280px]">
            <Dropdown
              value={orchestrator.model}
              options={ORCH_MODELS}
              labels={ORCH_MODEL_LABELS}
              onChange={(m) => setOrchestrator((o) => ({ ...o, model: m }))}
              mono={false}
            />
          </div>
        </Row>
        {brains.filter((brain) => brain.auth_type === "subscription_cli" && brain.ready && brain.models.length).map((brain) => {
          const slug = brain.provider_id.replace(/-cli$/, "");
          const current = orchestrator.workerModels?.[slug] || "auto";
          const critical = orchestrator.criticalModels?.[slug] || "auto";
          return (
            <Row key={slug} title={brain.display_name} desc="Standard and critical assignment models">
              <div className="grid w-full grid-cols-1 gap-2 sm:w-[280px]">
                <div>
                  <p className="mb-0.5 text-2xs text-fg-subtle">Standard</p>
                  <Dropdown
                    value={current}
                    options={Array.from(new Set(["auto", current, ...brain.models]))}
                    labels={{ auto: "CLI default" }}
                    onChange={(model) => setOrchestrator((previous) => ({
                      ...previous,
                      workerModels: { ...previous.workerModels, [slug]: model === "auto" ? "" : model },
                    }))}
                  />
                </div>
                <div>
                  <p className="mb-0.5 text-2xs text-fg-subtle">Critical</p>
                  <Dropdown
                    value={critical}
                    options={Array.from(new Set(["auto", critical, ...brain.models]))}
                    labels={{ auto: "Same as standard" }}
                    onChange={(model) => setOrchestrator((previous) => ({
                      ...previous,
                      criticalModels: { ...previous.criticalModels, [slug]: model === "auto" ? "" : model },
                    }))}
                  />
                </div>
              </div>
            </Row>
          );
        })}
        <Row title="Planner routing" desc="How the app chooses the provider that writes the plan">
          <div className="w-full sm:w-[240px]">
            <Dropdown
              value={orchestrator.routingStrategy}
              options={ROUTING}
              labels={ROUTING_LABELS}
              onChange={(v) => setOrchestrator((o) => ({ ...o, routingStrategy: v as any }))}
              mono={false}
            />
          </div>
        </Row>
        <Row title="Terminal limit" desc="Maximum number of open terminal panels">
          <input
            type="number"
            min={1}
            max={12}
            value={orchestrator.parallelism}
            onChange={(e) => {
              const n = Number(e.target.value) || 1;
              setOrchestrator((o) => ({ ...o, parallelism: Math.min(12, Math.max(1, n)) }));
            }}
            className={inp + " w-full font-mono sm:w-[120px]"}
          />
        </Row>
        <Row title="Automatic handoff" desc="Continue on another eligible provider when quota is reached">
          <Toggle
            on={orchestrator.autoFailover}
            onChange={(v) => setOrchestrator((o) => ({ ...o, autoFailover: v }))}
          />
        </Row>
        <Row title="Reset defaults" desc="Restore orchestrator routing configuration">
          <button
            type="button"
            onClick={async () => {
              if (!confirm("Reset the orchestrator model, routing, and caps to defaults?")) return;
              try {
                const res = await writeSettings("/orchestrator/config/reset", { method: "POST" });
                if (!res.ok) throw new Error(await parseApiError(res));
                setOrchestrator({
                  model: "auto", routingStrategy: "specialty", parallelism: 4,
                  autoFailover: true, globalDailyCap: 80,
                });
                const saved = await writeSettings("/settings", {
                  method: "PUT",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    preferences: {
                      "ui.orchestrator.model": "auto",
                      "ui.orchestrator.routingStrategy": "specialty",
                      "ui.orchestrator.parallelism": 4,
                      "ui.orchestrator.autoFailover": true,
                      "ui.orchestrator.globalDailyCap": 80,
                    },
                  }),
                });
                if (!saved.ok) throw new Error(await parseApiError(saved));
                toast.success("Orchestrator defaults restored.");
              } catch (err) {
                toast.error(
                  err instanceof Error ? err.message : "Could not reset orchestrator settings.",
                );
              }
            }}
            className="rounded-md border border-zinc-300 px-3 py-1 font-mono text-2xs hover:bg-zinc-50 dark:border-white/10 dark:hover:bg-white/5"
          >
            Reset orchestrator
          </button>
        </Row>
      </div>
      <ApplyButton
        onClick={async () => {
          try {
            const res = await writeSettings("/orchestrator/config", {
              method: "PUT",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(orchestratorToApiPayload(orchestrator)),
            });
            if (!res.ok) throw new Error(await res.text());
            await saveSettingsPreferences(
              {
                "ui.orchestrator.model": orchestrator.model,
                "ui.orchestrator.routingStrategy": orchestrator.routingStrategy,
                "ui.orchestrator.parallelism": orchestrator.parallelism,
                "ui.orchestrator.autoFailover": orchestrator.autoFailover,
                "ui.orchestrator.globalDailyCap": orchestrator.globalDailyCap,
              },
              "Orchestrator settings saved.",
            );
          } catch (err) {
            console.error(err);
            toast.error("Could not save orchestrator settings.");
          }
        }}
      />
    </>
  );
}

function ContextPanel({ agentCount = 0 }: { agentCount?: number }) {
  const { prefs, setPrefs, workspace } = useStore();
  const [files, setFiles] = useState<CtxFile[]>([]);
  const [loadError, setLoadError] = useState(false);
  const requestRef = useRef(0);

  const loadSharedFiles = useCallback(async (signal?: AbortSignal) => {
    const request = ++requestRef.current;
    try {
      const r = await apiFetch("/workspace/shared", { cache: "no-store", signal });
      if (!r.ok) throw new Error();
      const data = (await r.json()) as SharedContextResponse;
      if (request !== requestRef.current || signal?.aborted) return;
      if (data.workspace_path !== workspace?.path) throw new Error();
      setLoadError(false);
      setFiles(mapSharedFilesToCtx(data.files ?? [], Math.max(1, agentCount)));
    } catch {
      if (request === requestRef.current && !signal?.aborted) setLoadError(true);
    }
  }, [agentCount, workspace?.path]);

  const deleteContextFile = async (file: CtxFile) => {
    if (!file.id || !workspace?.path) return false;
    const query = new URLSearchParams({ path: file.id, workspace_path: workspace.path });
    const res = await apiFetch(`/workspace/shared?${query}`, {
      method: "DELETE",
    });
    if (!res.ok) return false;
    void loadSharedFiles();
    return true;
  };

  useEffect(() => {
    setFiles([]);
  }, [workspace?.path]);
  useEffect(() => {
    if (!prefs.autoSync) void loadSharedFiles();
  }, [loadSharedFiles, prefs.autoSync]);
  usePolling(loadSharedFiles, 30_000, prefs.autoSync, loadSharedFiles);

  return (
    <>
      <SectionTitle title="Context" sub="Shared files and instructions available to agents in this workspace." />
      <div className="mb-4 rounded-xl border border-zinc-200/70 bg-white/60 px-4 dark:border-white/[0.06] dark:bg-zinc-950/40">
        <Row title="Auto-refresh context" desc="Refresh the shared file list every 30 seconds while this view is open. This does not change agent access.">
          <Toggle
            on={prefs.autoSync}
            onChange={(v) => setPrefs((p) => ({ ...p, autoSync: v }))}
          />
        </Row>
        <Row title="Shared folder" desc="Files placed in your workspace's shared/ folder (such as skill.md and plan.md) are automatically shared with connected agents">
          <span className="inline-flex items-center gap-1 rounded-md border border-emerald-300/40 bg-emerald-50 px-1.5 py-0.5 font-mono text-2xs text-emerald-700 dark:border-emerald-400/20 dark:bg-emerald-400/[0.08] dark:text-emerald-300">
            <Check className="h-2.5 w-2.5" /> Always on
          </span>
        </Row>
      </div>
      {loadError && <p role="alert" className="mb-2 text-xs text-amber-700 dark:text-amber-300">Could not refresh shared files. Use Resync to try again.</p>}
      <div className="h-[420px] overflow-hidden rounded-xl border border-zinc-200/70 bg-white/60 dark:border-white/[0.06] dark:bg-zinc-950/40">
        <ContextDropzone
          files={files}
          setFiles={setFiles}
          agentCount={agentCount}
          onResync={() => void loadSharedFiles()}
          onDeleteFile={deleteContextFile}
        />
      </div>
      <ApplyButton
        onClick={() =>
          saveSettingsPreferences(
            {
              "ui.prefs.autoSync": prefs.autoSync,
            },
            "Context settings saved.",
          )
        }
      />
    </>
  );
}

function NotificationsPanel() {
  const { prefs, setPrefs } = useStore();
  return (
    <>
      <SectionTitle title="Notifications" sub="Stay in flow without losing alerts." />
      <div className="rounded-xl border border-zinc-200/70 bg-white/60 px-4 dark:border-white/[0.06] dark:bg-zinc-950/40">
        <Row title="Sound alerts" desc="Chime when a task completes or needs approval">
          <Toggle on={prefs.sound} onChange={(v) => setPrefs((p) => ({ ...p, sound: v }))} />
        </Row>
        <Row title="Desktop notifications" desc="OS-level toasts for permission requests">
          <Toggle
            on={prefs.desktopNotifs}
            onChange={async (v) => {
              const allowed = v && typeof Notification !== "undefined" && (
                Notification.permission === "granted" ||
                (Notification.permission === "default" &&
                  await Notification.requestPermission().catch(() => "denied") === "granted")
              );
              if (v && !allowed) toast.error("Notifications are blocked. Allow them in your system or browser settings first.");
              setPrefs((p) => ({ ...p, desktopNotifs: allowed }));
            }}
          />
        </Row>
        <Row title="Rate-limit warnings" desc="Quota bars flag providers at 85% burn and reroute at 90%">
          <span className="inline-flex items-center gap-1 rounded-md border border-emerald-300/40 bg-emerald-50 px-1.5 py-0.5 font-mono text-2xs text-emerald-700 dark:border-emerald-400/20 dark:bg-emerald-400/[0.08] dark:text-emerald-300">
            <Check className="h-2.5 w-2.5" /> Always on
          </span>
        </Row>
      </div>
      <ApplyButton
        onClick={() =>
          saveSettingsPreferences(
            {
              "ui.prefs.sound": prefs.sound,
              "ui.prefs.desktopNotifs": prefs.desktopNotifs,
            },
            "Notification settings saved.",
          )
        }
      />
    </>
  );
}

const KEYS: { combo: string; action: string }[] = [
  { combo: "⌘ ⇧ 1 / 2 / 3", action: "Chat / Workspace / Monitor" },
  { combo: "⌘ B", action: "Toggle sidebar" },
  { combo: "⌘ J", action: "Toggle workspace pane" },
  { combo: "⌘ ⇧ L", action: "Toggle Plan only" },
  { combo: "⌘ K", action: "Open command palette" },
  { combo: "⌘ ⇧ P", action: "Toggle Monitor" },
  { combo: "⌘ ,", action: "Open settings" },
  { combo: "⌘ /", action: "Focus chat input" },
  { combo: "⌘ ⇧ V", action: "Toggle voice dictation" },
  { combo: "⌘ ⇧ N", action: "New session" },
  { combo: "F1", action: "Open project guide" },
  { combo: "Enter", action: "Send message (Shift + Enter for a new line)" },
  { combo: "Esc", action: "Close palette or return from Settings" },
];

function ShortcutsPanel() {
  return (
    <>
      <SectionTitle title="Keyboard shortcuts" sub="Use these shortcuts while the app is focused." />
      <div className="overflow-hidden rounded-xl border border-zinc-200/70 bg-white/60 dark:border-white/[0.06] dark:bg-zinc-950/40">
        {KEYS.map((k, i) => (
          <div
            key={k.combo}
            className={`flex items-center justify-between px-4 py-3 ${
              i !== KEYS.length - 1 ? "border-b border-line" : ""
            }`}
          >
            <span className="text-ui text-fg">{k.action}</span>
            <kbd className="rounded-md border border-zinc-200/70 bg-zinc-50 px-2 py-0.5 font-mono text-2xs text-zinc-700 dark:border-white/[0.07] dark:bg-white/[0.04] dark:text-zinc-200">
              {formatShortcut(k.combo)}
            </kbd>
          </div>
        ))}
      </div>
    </>
  );
}

function SessionsPanel({ onSessionsCleared }: { onSessionsCleared?: () => void }) {
  return (
    <>
      <SectionTitle title="Session history" sub="Past orchestrator runs from the backend." />
      <SessionHistory onSessionsCleared={onSessionsCleared} />
    </>
  );
}

function PrivacyPanel() {
  const { reset } = useStore();
  const [storage, setStorage] = useState<{
    areas: { name: string; path: string; files: number; size_bytes: number; clearable: boolean }[];
  } | null>(null);
  const [clearing, setClearing] = useState(false);

  const loadStorage = async () => {
    try {
      const res = await apiFetch("/settings/storage", { cache: "no-store" });
      if (res.ok) setStorage(await res.json());
    } catch {
      /* optional maintenance summary */
    }
  };

  useEffect(() => {
    void loadStorage();
  }, []);

  const clearableAreas = storage?.areas.filter((area) => area.clearable) ?? [];
  const clearableBytes = clearableAreas.reduce((sum, area) => sum + area.size_bytes, 0);
  const clearableFiles = clearableAreas.reduce((sum, area) => sum + area.files, 0);

  const clearCache = async () => {
    if (!confirm("Clear generated cache and temporary files? Sessions, settings, credentials, and the database will be kept.")) {
      return;
    }
    setClearing(true);
    try {
      const res = await apiFetch("/settings/storage/clear-cache?confirm=true", {
        method: "POST",
        timeoutMs: 30_000,
      });
      if (!res.ok) throw new Error(await res.text());
      const data = await res.json();
      toast.success(`Cleared ${formatBytes(data.cleared_bytes ?? 0)} from cache/temp.`);
      await loadStorage();
    } catch (err) {
      console.error(err);
      toast.error("Could not clear generated cache.");
    } finally {
      setClearing(false);
    }
  };

  return (
    <>
      <SectionTitle title="Privacy" sub="Orchestrator runs entirely on your machine." />
      <div className="rounded-xl border border-zinc-200/70 bg-white/60 px-4 dark:border-white/[0.06] dark:bg-zinc-950/40">
        <Row title="Telemetry" desc="We never collect any usage data">
          <span className="inline-flex items-center gap-1 rounded-md border border-emerald-300/40 bg-emerald-50 px-1.5 py-0.5 font-mono text-2xs text-emerald-700 dark:border-emerald-400/20 dark:bg-emerald-400/[0.08] dark:text-emerald-300">
            <Check className="h-2.5 w-2.5" /> Disabled by design
          </span>
        </Row>
        <Row title="Credential storage" desc="Encrypted at rest (Fernet) in the local database; the key never leaves this device">
          <span className="font-mono text-2xs text-fg-subtle">encrypted · on-device</span>
        </Row>
        <Row title="Session storage" desc="Chat history and runs live in the local SQLite database">
          <span className="font-mono text-2xs text-fg-subtle">local sqlite</span>
        </Row>
        <Row
          title="Generated cache"
          desc={`${clearableFiles} files in cache/temp (${formatBytes(clearableBytes)})`}
        >
          <button
            type="button"
            disabled={clearing}
            onClick={() => void clearCache()}
            className="flex items-center gap-1 rounded-md border border-zinc-300/70 bg-white px-2.5 py-1.5 text-xs text-zinc-700 hover:bg-zinc-50 disabled:opacity-50 dark:border-white/10 dark:bg-white/[0.03] dark:text-zinc-200 dark:hover:bg-white/[0.07]"
          >
            <Trash2 className="h-3 w-3" /> {clearing ? "Clearing..." : "Clear cache"}
          </button>
        </Row>
        <Row title="Reset preferences" desc="Reset preferences and layout, then run setup again. Chat history and credentials are kept.">
          <button
            onClick={() => {
              if (confirm("Reset preferences and layout and run setup again?")) void reset();
            }}
            className="flex items-center gap-1 rounded-md border border-rose-300/40 bg-rose-50 px-2.5 py-1.5 text-xs text-rose-700 hover:bg-rose-100 dark:border-rose-400/20 dark:bg-rose-400/[0.08] dark:text-rose-300"
          >
            <CircleAlert className="h-3 w-3" /> Reset
          </button>
        </Row>
      </div>
    </>
  );
}

function CliSetupPanel() {
  const [status, setStatus] = useState<any>(null);
  const [loading, setLoading] = useState(false);
  const [installingSlug, setInstallingSlug] = useState<string | null>(null);
  const [progress, setProgress] = useState(0);
  const [currentMessage, setCurrentMessage] = useState("");
  const [logs, setLogs] = useState<string[]>([]);
  const [showLogs, setShowLogs] = useState(false);

  const fetchStatus = async () => {
    setLoading(true);
    try {
      const res = await apiFetch("/installer/status");
      if (res.ok) {
        const data = await res.json();
        setStatus(data);
      } else {
        toast.error("Failed to load CLI status");
      }
    } catch (err) {
      toast.error("Failed to connect to installer API");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void fetchStatus();
  }, []);

  const runInstall = async (slug: string | null) => {
    setLogs([]);
    setProgress(0);
    setCurrentMessage(slug ? `Initializing install for ${slug}...` : "Initializing all CLI installs...");
    setInstallingSlug(slug || "all");
    setShowLogs(true);

    try {
      const url = slug ? `/installer/install/${slug}` : "/installer/install";
      const body = slug ? undefined : { slugs: null };
      const res = await apiFetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
        timeoutMs: 1200000,
      });

      if (!res.ok) {
        const text = await res.text();
        setLogs((prev) => [...prev, `[ERROR] Failed to start install: ${text}`]);
        setCurrentMessage("Installation failed to start.");
        return;
      }

      await readSseJsonStream(res, (event) => {
        const { slug: evSlug, status: evStatus, message, progress_pct } = event as any;
        if (evStatus === "stream_end") {
          return;
        }
        if (evStatus === "done") {
          toast.success(`${evSlug} installation completed!`);
        } else if (evStatus === "error") {
          toast.error(`${evSlug} installation failed: ${message}`);
        }
        setProgress(progress_pct || 0);
        setCurrentMessage(message || "");
        setLogs((prev) => [...prev, `[${evSlug.toUpperCase()}] ${message}`]);
      });
    } catch (err: any) {
      setLogs((prev) => [...prev, `[ERROR] ${err.message || err}`]);
      setCurrentMessage("Installation interrupted by an error.");
      toast.error("Install failed");
    } finally {
      setInstallingSlug(null);
      void fetchStatus();
    }
  };

  const runVerify = async (slug: string) => {
    try {
      const res = await apiFetch(`/installer/verify/${slug}`);
      if (res.ok) {
        const info = await res.json();
        toast.success(`${info.name} status: ${info.installed ? "Available (" + info.version + ")" : "Not found"}`);
        void fetchStatus();
      } else {
        toast.error(`Verification failed for ${slug}`);
      }
    } catch {
      toast.error("Network error verifying CLI");
    }
  };

  if (!status && loading) {
    return (
      <div className="flex h-64 items-center justify-center">
        <RefreshCw className="h-6 w-6 animate-spin text-fg-subtle" />
      </div>
    );
  }

  const isInstalling = installingSlug !== null;
  const nodeReady = Boolean(status?.node?.installed && status?.node?.meets_requirement);

  return (
    <>
      <div className="flex items-center justify-between mb-4">
        <SectionTitle title="CLI Setup" sub="Check, install, and update local coding CLI tools." />
        <div className="flex items-center gap-2">
          <button
            onClick={() => void fetchStatus()}
            disabled={loading || isInstalling}
            className="flex items-center gap-1.5 rounded-md border border-zinc-200/70 bg-white px-2.5 py-1.5 text-xs text-zinc-700 hover:bg-zinc-50 disabled:opacity-50 dark:border-white/[0.06] dark:bg-white/[0.02] dark:text-zinc-200"
          >
            <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
            Refresh
          </button>
          <button
            onClick={() => void runInstall(null)}
            disabled={isInstalling || !nodeReady}
            title={!nodeReady ? "Node.js 18+ is required before installing CLIs" : undefined}
            className="flex items-center gap-1.5 rounded-md bg-violet-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-violet-700 disabled:opacity-50 dark:bg-violet-500 dark:hover:bg-violet-600"
          >
            Install All
          </button>
        </div>
      </div>

      {status?.node && (
        <div className={`mb-6 rounded-2xl border p-4 ${status.node.installed && status.node.meets_requirement ? "border-zinc-200/70 bg-zinc-50/50 dark:border-white/[0.06] dark:bg-white/[0.01]" : "border-amber-300/40 bg-amber-500/[0.04] dark:border-amber-500/25 dark:bg-amber-500/[0.02]"}`}>
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-3">
              <div className={`flex h-8 w-8 items-center justify-center rounded-lg ${status.node.installed && status.node.meets_requirement ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-400" : "bg-amber-100 text-amber-700 dark:bg-amber-500/10 dark:text-amber-400"}`}>
                <TerminalIcon className="h-4 w-4" />
              </div>
              <div>
                <h3 className="text-ui font-medium text-fg">Node.js Runtime</h3>
                <p className="text-xs text-fg-subtle">
                  {status.node.installed
                    ? status.node.meets_requirement
                      ? `Found version ${status.node.version} (npm ${status.node.npm_version})`
                      : `Found version ${status.node.version}, but Node.js 18+ is required.`
                    : "Node.js 18+ is required to install and run CLI tools."}
                </p>
              </div>
            </div>
            {(!status.node.installed || !status.node.meets_requirement) && (
              <button
                onClick={() => void runInstall("node")}
                disabled={isInstalling}
                className="rounded-md bg-amber-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-amber-700 dark:bg-amber-500 dark:hover:bg-amber-600"
              >
                {status.node.installed ? "Upgrade Node.js" : "Install Node.js"}
              </button>
            )}
          </div>
        </div>
      )}

      {showLogs && (
        <div className="mb-6 rounded-xl border border-line bg-zinc-950 p-4 font-mono text-xs text-zinc-300">
          <div className="flex items-center justify-between border-b border-zinc-800 pb-2 mb-2">
            <div className="flex items-center gap-2">
              <span className={`inline-block h-2 w-2 rounded-full ${isInstalling ? "bg-amber-500 motion-safe:animate-pulse" : "bg-emerald-500"}`} />
              <span className="font-semibold text-zinc-300">Installation Console</span>
            </div>
            <button
              onClick={() => setShowLogs(false)}
              disabled={isInstalling}
              className="text-zinc-400 hover:text-zinc-200 disabled:opacity-30"
            >
              Hide
            </button>
          </div>
          <div className="mb-2 font-medium text-zinc-400">{currentMessage}</div>
          {isInstalling && (
            <div className="w-full bg-zinc-800 h-1.5 rounded-full overflow-hidden mb-3">
              <div
                className="bg-violet-500 h-full transition-all duration-300"
                style={{ width: `${progress}%` }}
              />
            </div>
          )}
          <div className="max-h-48 overflow-y-auto space-y-1 pr-2">
            {logs.map((log, index) => (
              <div key={index} className={log.includes("[ERROR]") ? "text-rose-400" : log.includes("[SYSTEM]") ? "text-violet-400" : ""}>
                {log}
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="space-y-3">
        {status?.clis?.map((cli: any) => (
          <div
            key={cli.slug}
            className="flex items-center justify-between rounded-xl border border-zinc-200/70 bg-white p-4 transition hover:bg-zinc-50/50 dark:border-white/[0.06] dark:bg-white/[0.01] dark:hover:bg-white/[0.02]"
          >
            <div className="flex-1 pr-4">
              <div className="flex flex-wrap items-center gap-2.5">
                <span className="text-ui font-semibold text-fg">{cli.name}</span>
                {cli.api_only ? (
                  <span className="rounded bg-sky-50 px-1.5 py-0.5 text-2xs font-medium text-sky-700 dark:bg-sky-500/10 dark:text-sky-400">
                    API-Key only
                  </span>
                ) : cli.installed ? (
                  <span
                    title={cli.version || undefined}
                    className="max-w-[260px] truncate rounded bg-emerald-50 px-1.5 py-0.5 text-2xs font-medium text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-400"
                  >
                    Installed {cli.version && `(${cli.version})`}
                  </span>
                ) : (
                  <span className="rounded bg-zinc-100 px-1.5 py-0.5 text-2xs font-medium text-zinc-600 dark:bg-white/10 dark:text-zinc-400">
                    Not Installed
                  </span>
                )}
              </div>
              <p className="mt-1 text-xs text-fg-subtle leading-normal">{cli.description}</p>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {cli.specialties?.map((tag: string) => (
                  <span
                    key={tag}
                    className="rounded-md border border-zinc-200/50 px-1.5 py-0.5 text-2xs text-fg-subtle dark:border-white/[0.05]"
                  >
                    {tag}
                  </span>
                ))}
              </div>
            </div>
            <div className="flex items-center gap-2">
              {cli.fallback_doc_url && (
                <a
                  href={cli.fallback_doc_url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="rounded-md border border-zinc-200/70 bg-white px-2.5 py-1.5 text-xs text-zinc-700 hover:bg-zinc-50 dark:border-white/[0.06] dark:bg-white/[0.02] dark:text-zinc-200"
                >
                  Docs
                </a>
              )}
              {!cli.api_only && (
                <>
                  {cli.installed && (
                    <button
                      onClick={() => void runVerify(cli.slug)}
                      disabled={loading || isInstalling}
                      className="rounded-md border border-zinc-200/70 bg-white px-2.5 py-1.5 text-xs text-zinc-700 hover:bg-zinc-50 dark:border-white/[0.06] dark:bg-white/[0.02] dark:text-zinc-200"
                    >
                      Verify
                    </button>
                  )}
                  <button
                    onClick={() => void runInstall(cli.slug)}
                    disabled={isInstalling || !nodeReady}
                    className={`rounded-md px-2.5 py-1.5 text-xs font-medium transition disabled:opacity-50 ${cli.installed ? "border border-zinc-200 text-zinc-600 hover:bg-zinc-50 dark:border-white/[0.06] dark:text-zinc-400" : "bg-violet-600 text-white hover:bg-violet-700 dark:bg-violet-500 dark:hover:bg-violet-600"}`}
                  >
                    {cli.installed ? "Reinstall" : "Install"}
                  </button>
                </>
              )}
            </div>
          </div>
        ))}
      </div>
    </>
  );
}

function AboutPanel() {
  const [updateStatus, setUpdateStatus] = useState<
    "idle" | "checking" | "up-to-date" | "available" | "ready" | "failed"
  >("idle");
  const [availableVersion, setAvailableVersion] = useState<string | null>(null);
  const [percent, setPercent] = useState<number | null>(null);
  const isDesktop = Boolean(window.orchestratorDesktop?.isDesktop);
  const appVersion = window.electronAPI?.appVersion ?? "1.0.0-rc.4";

  useEffect(() => {
    const api = window.electronAPI;
    if (!api) return;
    // preload subscribe returns an off() handle — capture both so HMR
    // remounts and unmounts don't stack duplicate listeners (otherwise update
    // events would fire 2x, 3x, ... per actual emit).
    const offAvailable = api.onUpdateAvailable?.((info) => {
      setAvailableVersion(info.version);
      setUpdateStatus("available");
    });
    const offNotAvailable = api.onUpdateNotAvailable?.(() =>
      setUpdateStatus("up-to-date"),
    );
    const offFailed = api.onUpdateCheckFailed?.(() =>
      setUpdateStatus((s) => (s === "ready" ? s : "failed")),
    );
    const offProgress = api.onUpdateProgress?.((p) => setPercent(p.percent));
    const offDownloaded = api.onUpdateDownloaded?.((info) => {
      setAvailableVersion(info.version);
      setUpdateStatus("ready");
    });
    return () => {
      offAvailable?.();
      offNotAvailable?.();
      offFailed?.();
      offProgress?.();
      offDownloaded?.();
    };
  }, []);

  const checkForUpdates = () => {
    setUpdateStatus("checking");
    window.electronAPI?.checkForUpdates?.();
    // Fallback if the updater never answers (e.g. offline, unpacked build);
    // functional update so we read the CURRENT status, not a stale closure.
    window.setTimeout(
      () => setUpdateStatus((s) => (s === "checking" ? "failed" : s)),
      15_000,
    );
  };

  return (
    <>
      <SectionTitle title="About" sub="One project. Your team of agents." />
      <div className="rounded-xl border border-line bg-surface-raised px-6 py-6">
        <div className="flex items-center gap-3">
          <OrchestratorLogo size={40} />
          <div>
            <div className="text-sm font-semibold tracking-tight text-fg">
              Orchestrator
            </div>
            <div className="text-xs text-fg-subtle">
              Version <span className="font-mono">{appVersion}</span>, single-user desktop app
            </div>
          </div>
        </div>
        <p className="mt-4 max-w-md text-ui leading-relaxed text-fg-muted">
          Windows beta by <a href="https://tanzamul.dev/" target="_blank" rel="noopener noreferrer"
            className="font-medium text-violet-700 underline underline-offset-4 dark:text-violet-300">Tanzamul Azad ↗</a>
          <span className="mt-2 block">Choose models for each role, share project instructions and track work across Claude Code, Codex and Antigravity.</span>
        </p>
        <div className="mt-4 flex items-center gap-3">
          {window.electronAPI?.isMicrosoftStore ? (
            <span className="text-xs text-fg-subtle">Updates are installed by Microsoft Store.</span>
          ) : updateStatus === "ready" ? (
            <button
              type="button"
              onClick={() => window.electronAPI?.installUpdate?.()}
              className="flex items-center gap-1.5 rounded-md bg-violet-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-violet-700"
            >
              <RefreshCw className="h-3 w-3" /> Restart to update
            </button>
          ) : isDesktop ? (
            <button
              type="button"
              onClick={checkForUpdates}
              disabled={updateStatus === "checking"}
              className="flex items-center gap-1.5 rounded-md border border-zinc-200/70 bg-white px-2.5 py-1.5 text-xs text-zinc-700 hover:bg-zinc-50 disabled:opacity-60 dark:border-white/[0.06] dark:bg-white/[0.02] dark:text-zinc-200"
            >
              <RefreshCw className={`h-3 w-3 ${updateStatus === "checking" ? "animate-spin" : ""}`} />
              {updateStatus === "checking" ? "Checking…" : "Check for updates"}
            </button>
          ) : (
            <span className="font-mono text-2xs text-fg-subtle">
              auto-update available in the desktop app
            </span>
          )}
          {updateStatus === "up-to-date" && (
            <span className="flex items-center gap-1 rounded-md border border-emerald-300/40 bg-emerald-50 px-1.5 py-0.5 font-mono text-2xs text-emerald-700 dark:border-emerald-400/20 dark:bg-emerald-400/[0.08] dark:text-emerald-300">
              <Check className="h-2.5 w-2.5" /> Up to date
            </span>
          )}
          {updateStatus === "available" && availableVersion && (
            <span className="flex items-center gap-1 rounded-md border border-violet-300/40 bg-violet-50 px-1.5 py-0.5 font-mono text-2xs text-violet-700 dark:border-violet-400/20 dark:bg-violet-400/[0.08] dark:text-violet-300">
              v{availableVersion} · Downloading{percent !== null ? ` ${percent}%` : "…"}
            </span>
          )}
          {updateStatus === "ready" && availableVersion && (
            <span role="status" className="text-xs text-fg-muted">
              v{availableVersion} is downloaded. It installs when you restart or close the app.
            </span>
          )}
          {updateStatus === "failed" && (
            <span role="status" className="text-xs text-amber-700 dark:text-amber-300">Could not check for updates.</span>
          )}
        </div>
        <div className="mt-4 flex flex-wrap gap-2">
          {[
            { href: "https://getorchestrator.tech/", label: "Download page" },
            { href: "https://github.com/Tanzamul-Azad/OrchestratorCLI/releases", label: "Release notes" },
            { href: "https://github.com/Tanzamul-Azad/OrchestratorCLI/issues/new", label: "Report an issue" },
            { href: "https://github.com/Tanzamul-Azad/OrchestratorCLI#credits", label: "Credits & license" },
            { href: "https://github.com/Tanzamul-Azad/OrchestratorCLI", label: "GitHub" },
            { href: "https://github.com/Tanzamul-Azad/OrchestratorCLI/blob/main/CHANGELOG.md", label: "Changelog" },
          ].map((link) => (
            <a
              key={link.href}
              href={link.href}
              target="_blank"
              rel="noopener noreferrer"
              className="rounded-md border border-line bg-surface-raised px-2.5 py-1 text-xs text-fg-muted transition-colors hover:bg-surface-hover hover:text-fg"
            >
              {link.label}
            </a>
          ))}
        </div>
      </div>
    </>
  );
}

const inp =
  "rounded-md border border-zinc-200/70 bg-white px-2 py-1.5 text-xs text-zinc-800 outline-none focus:border-violet-400 dark:border-white/[0.06] dark:bg-white/[0.02] dark:text-zinc-200";
