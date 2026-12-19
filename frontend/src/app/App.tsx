import { TaskActivity } from "./components/TaskActivity";
import {
  Component,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { BrowserRouter, Route, Routes } from "react-router";
import { AlertTriangle, FileCode2, GitCompareArrows, Globe, RotateCw, Terminal as TerminalIcon } from "lucide-react";
import { MotionConfig } from "motion/react";
import { Button } from "./components/ui/button";
import { Badge } from "./components/ui/badge";
import { EmptyState, Segmented, Spinner } from "./components/ui/surface";
import { Loader } from "./components/Loader";
import { Sidebar } from "./components/Sidebar";
import { ResizeHandle, useStoredState } from "./components/ui/resize";
import { TopBar, type View } from "./components/TopBar";
import { ChatView, INITIAL_MSGS, type Division, type Msg } from "./components/ChatView";
import { AgentPanelsPane } from "./components/AgentPanelsPane";
import { Toaster } from "./components/ui/sonner";
import { toast } from "sonner";
import { ThemeProvider } from "./components/theme";
import { StoreProvider, useStore } from "./components/store";
import { CommandPalette } from "./components/CommandPalette";
import { GlobalChatBar, type ChatMode, type UploadedAttachmentMeta } from "./components/GlobalChatBar";
import { type CliRuntime } from "./components/TerminalCard";
import { type CtxFile } from "./components/ContextDropzone";
import { apiFetch, isAbortError, readSseJsonStream } from "./lib/api";
import { activateProject, gitStatusPoller, loadProjects, type Project } from "./lib/appPollers";
import { useSharedPoller } from "./lib/sharedPoller";
import { usePolling } from "./lib/usePolling";
import { parseApiError } from "./lib/apiErrors";
import {
  mapSharedFilesToCtx,
  type SharedContextResponse,
} from "./lib/workspaceContext";
import { trackAnalyticsEvent } from "./lib/analyticsClient";
import { notifyUser } from "./lib/notifications";
import {
  loadLastSessionId,
  notifySessionsChanged,
  saveLastSessionId,
  SESSIONS_CHANGED,
} from "./lib/sessionsBus";

const ProcessesView = lazy(() =>
  import("./components/ProcessesView").then((m) => ({ default: m.ProcessesView })),
);
const Settings = lazy(() =>
  import("./components/Settings").then((m) => ({ default: m.Settings })),
);
const Onboarding = lazy(() =>
  import("./components/Onboarding").then((m) => ({ default: m.Onboarding })),
);
const TerminalFullscreen = lazy(() =>
  import("./components/TerminalFullscreen").then((m) => ({ default: m.TerminalFullscreen })),
);
const GitChangesPanel = lazy(() =>
  import("./components/GitChangesPanel").then((m) => ({ default: m.GitChangesPanel })),
);
const FileBrowserPanel = lazy(() =>
  import("./components/FileBrowserPanel").then((m) => ({ default: m.FileBrowserPanel })),
);
const PreviewPanel = lazy(() =>
  import("./components/PreviewPanel").then((m) => ({ default: m.PreviewPanel })),
);

type WorkspaceTab = "terminals" | "changes" | "files" | "preview";

const PROVIDER_LOOK: Record<string, { glyph: string; color: string; accent: string }> = {
  claude:   { glyph: "C", color: "text-amber-500",   accent: "#f59e0b" },
  gemini:   { glyph: "G", color: "text-blue-500",    accent: "#3b82f6" },
  codex:    { glyph: "X", color: "text-emerald-700 dark:text-emerald-400", accent: "#10b981" },
  deepseek: { glyph: "D", color: "text-sky-500",     accent: "#0ea5e9" },
  copilot:  { glyph: "H", color: "text-fg-subtle dark:text-zinc-300", accent: "#71717a" },
  kimi:     { glyph: "K", color: "text-rose-600 dark:text-rose-300",    accent: "#f43f5e" },
  cline:    { glyph: "L", color: "text-cyan-500",    accent: "#06b6d4" },
  grok:     { glyph: "X", color: "text-fg-subtle",    accent: "#71717a" },
};

function providerLook(id: string) {
  return (
    PROVIDER_LOOK[id] ?? {
      glyph: id.slice(0, 1).toUpperCase() || "A",
      color: "text-fg-subtle",
      accent: "#71717a",
    }
  );
}

const ORCHESTRATOR_LLM_NAMES = new Set(["grok", "gemini-api", "deepseek-api"]);
const INFRA_LLM_NAMES = new Set(["openai", "anthropic", "google", "ollama", "bob"]);

function isCliAgentProvider(p: {
  is_enabled?: boolean | number;
  provider_type?: string;
  name?: string;
  config_schema?: { role?: string } | null;
}) {
  if (!p.is_enabled || p.provider_type !== "llm") return false;
  if (p.config_schema?.role === "orchestrator") return false;
  if (p.name && ORCHESTRATOR_LLM_NAMES.has(p.name)) return false;
  if (p.name && INFRA_LLM_NAMES.has(p.name)) return false;
  return true;
}

type BrainInfo = {
  provider_id: string;
  display_name: string;
  auth_type: "subscription_cli" | "api_key";
  default_model: string;
  models?: string[];
  ready: boolean;
  priority: number;
};

function Shell() {
  const {
    onboarded,
    backendHydrated,
    setOnboarded,
    orchestrator,
    providers: prefProviders,
    workspace, setWorkspace,
    createSession,
    prefs,
  } = useStore();

  const prefProvidersRef = useRef(prefProviders);
  useEffect(() => {
    prefProvidersRef.current = prefProviders;
  }, [prefProviders]);

  const [view, setView] = useState<View>("split");
  const [prevView, setPrevView] = useState<View>("split");
  const [settingsTab, setSettingsTab] = useState<string | undefined>(undefined);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [clis, setClis] = useState<CliRuntime[]>([]);
  const [msgs, setMsgs] = useState<Msg[]>(INITIAL_MSGS);
  const [chatInput, setChatInput] = useState("");
  const [sending, setSending] = useState<Record<string, number>>({});
  const [chatLoading, setChatLoading] = useState(false);
  const [chatLoadError, setChatLoadError] = useState<string | null>(null);
  const [chatMountKey, setChatMountKey] = useState(0);
  const [reviewing, setReviewing] = useState(false);
  const [selectedTarget, setSelectedTarget] = useState<string>("auto");
  const [chatMode, setChatMode] = useState<ChatMode>("auto");
  const [modelSelections, setModelSelections] = useState<Record<string, string>>({});
  const [effortSelections, setEffortSelections] = useState<Record<string, string>>({});
  const [selectedSkills, setSelectedSkills] = useState<string[]>([]);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  // Pane layout, kept across restarts: sidebar rail or full, its width, the chat width
  // in the workspace view, and whether the workspace pane is shown.
  const [sidebarCollapsed, setSidebarCollapsed] = useStoredState("layout.sidebarCollapsed", false);
  const [sidebarWidth, setSidebarWidth] = useStoredState("layout.sidebarWidth", 260);
  const [chatWidth, setChatWidth] = useStoredState("layout.chatWidth", 520);
  const [workspaceOpen, setWorkspaceOpen] = useStoredState("layout.workspaceOpen", true);
  const [activeSessionId, setActiveSessionId] = useState<number | null>(null);
  const [ctxFiles, setCtxFiles] = useState<CtxFile[]>([]);
  const [contextFilePaths, setContextFilePaths] = useState<string[]>([]);
  const [attachedMeta, setAttachedMeta] = useState<Record<string, UploadedAttachmentMeta>>({});
  const [brains, setBrains] = useState<BrainInfo[]>([]);
  const sendKey = activeSessionId == null ? "draft-" + workspace?.path : "chat-" + activeSessionId;
  const chatSending = Boolean(sending[sendKey]);
  const selectedChatRef = useRef<number | null>(null);
  const selectionVersionRef = useRef(0);
  const renderedSelection = selectionVersionRef.current;
  const historyRequestRef = useRef(0);
  const processesRef = useRef<HTMLDivElement | null>(null);
  const chatInputRef = useRef<HTMLTextAreaElement | null>(null);
  const abortControllersRef = useRef<Map<string, AbortController>>(new Map());
  const priorDivisionStatusRef = useRef<
    Map<string, { status: Division["status"]; hasQuestion: boolean }>
  >(new Map());
  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;
  const [highlightAgentId, setHighlightAgentId] = useState<string | null>(null);
  const [workspaceTab, setWorkspaceTab] = useState<WorkspaceTab>("terminals");
  const [editorRequest, setEditorRequest] = useState<{ path: string; workspace?: string; line?: number } | null>(null);
  const { snap: gitSnap } = useSharedPoller(gitStatusPoller);

  // Abort any in-flight chat requests on unmount.
  useEffect(() => {
    return () => {
      for (const ctrl of abortControllersRef.current.values()) {
        ctrl.abort();
      }
      abortControllersRef.current.clear();
    };
  }, []);

  const navigateView = useCallback(
    (next: View) => {
      setView((current) => {
        if (next === "settings" && current !== "settings") {
          setPrevView(current);
        }
        return next;
      });
      if (next === "processes") {
        setWorkspaceOpen(true);
      }
    },
    [setWorkspaceOpen],
  );

  const openSettings = useCallback((tab?: string) => {
    setSettingsTab(tab);
    setView((current) => {
      if (current !== "settings") setPrevView(current);
      return "settings";
    });
    setSidebarOpen(false);
  }, []);

  const closeSettings = useCallback(() => {
    setSettingsTab(undefined);
    setView(prevView === "settings" ? "split" : prevView);
  }, [prevView]);

  const enabledAgentIds = useMemo(
    () => new Set(clis.map((c) => c.id.toLowerCase())),
    [clis],
  );

  // Discover active orchestrator brain (subscription CLIs + optional API keys).
  usePolling(
    async (signal) => {
      try {
        const res = await apiFetch("/orchestrator/brains", { signal, timeoutMs: 25_000 });
        if (res.ok && !signal.aborted) {
          const rows = (await res.json()) as BrainInfo[];
          if (Array.isArray(rows)) setBrains(rows);
        }
      } catch {}
    },
    30_000,
    onboarded,
    view === "settings",
  );

  const modelKey = selectedTarget === "auto" && chatMode === "ask" ? "ask" : selectedTarget;
  const modelChoice = modelSelections[modelKey] || "";
  const [chosenProvider, chosenModel] = modelChoice.split("|");
  const effortKey = selectedTarget + "|" + modelChoice;
  const selectedEffort = effortSelections[effortKey] || "";
  const effortProvider = chosenProvider || (selectedTarget === "auto" ? "" : selectedTarget + "-cli");
  const effortOptions = effortProvider === "codex-cli"
    ? ["none", "minimal", "low", "medium", "high", "xhigh", "max"]
    : effortProvider === "claude-cli"
    ? ["low", "medium", "high", "xhigh", "max"]
    : effortProvider === "gemini-cli"
    ? (() => {
        const suffix = /-(low|medium|high|xhigh|max)$/;
        const family = chosenModel?.replace(suffix, "");
        if (!family) return ["low", "medium", "high", "xhigh", "max"];
        const group = brains.find((brain) => brain.provider_id === "gemini-cli");
        return Array.from(new Set((group?.models || []).flatMap((model) =>
          model.replace(suffix, "") === family ? [model.match(suffix)?.[1] || ""] : [],
        ).filter(Boolean)));
      })()
    : [];
  const modelGroups = brains
    .filter((brain) => (
      brain.ready && brain.auth_type === "subscription_cli" && (selectedTarget === "auto" || brain.provider_id === selectedTarget + "-cli")
    ) || (selectedTarget === "auto" && chatMode !== "ask" && brain.auth_type === "api_key" && brain.ready))
    .map((brain) => ({
      provider: brain.provider_id, label: brain.display_name,
      models: Array.from(new Set(brain.models ?? [])),
    }));

  const workingAgents = useMemo(
    () =>
      new Set(
        msgs.flatMap((message) =>
          (message.divisions ?? [])
            .filter((division) => division.status === "running" && division.execution_id)
            .map((division) => (division.active_agent ?? division.short).toLowerCase()),
        ),
      ),
    [msgs],
  );

  const agentsWithModels = useMemo(() => clis.map((agent) => {
    const catalog = brains.find((brain) => brain.ready && brain.provider_id === `${agent.id}-cli`);
    const models = catalog?.models;
    const model = models?.length ? (models.includes(agent.model) ? agent.model : models[0]) : agent.model;
    const state: CliRuntime["state"] = workingAgents.has(agent.id.toLowerCase())
      ? "executing"
      : agent.state === "limited" || agent.state === "permission"
      ? agent.state
      : "idle";
    return {
      ...agent,
      ...(models?.length ? { models, model } : {}),
      state,
    };
  }), [brains, clis, workingAgents]);

  usePolling(
    async (signal) => {
      try {
        const response = await apiFetch(
          "/orchestrator/sessions/" + activeSessionId + "/runs",
          { signal, timeoutMs: 3500 },
        );
        if (!response.ok) return;
        const rows = (await response.json()) as (Pick<Division, "status" | "error" | "output" | "live_output" | "pending_question" | "model" | "attempts" | "wait_reason" | "wait_until" | "reported_tokens" | "budget"> & {
          execution_id: string;
          agent: string;
        })[];
        if (signal.aborted) return;

        // Compute status transitions synchronously from priorDivisionStatusRef BEFORE
        // calling setMsgs so React 18 batching never delays newlySettled / notifications.
        let newlySettled = false;
        const newlyDone: string[] = [];
        const newlyWaiting: string[] = [];
        for (const run of rows) {
          const prev = priorDivisionStatusRef.current.get(run.execution_id);
          const hasQuestion = Boolean(run.pending_question);
          if (prev) {
            if (prev.status !== "done" && run.status === "done") {
              newlySettled = true;
              newlyDone.push(run.agent);
            } else if (prev.status !== "failed" && run.status === "failed") {
              newlySettled = true;
            }
            if (
              (prev.status !== "waiting" && run.status === "waiting") ||
              (!prev.hasQuestion && hasQuestion)
            ) {
              newlyWaiting.push(run.agent);
            }
          } else if (run.status === "done") {
            newlySettled = true;
          }
          priorDivisionStatusRef.current.set(run.execution_id, {
            status: run.status,
            hasQuestion,
          });
        }

        const byId = new Map(rows.map((row) => [row.execution_id, row]));
        setMsgs((messages) => {
          let changed = false;
          const next = messages.map((message) => {
            let changedDivisions = false;
            const divisions = message.divisions?.map((division) => {
              const run = byId.get(division.execution_id ?? "");
              if (!run || (
                division.status === run.status && division.output === run.output &&
                division.live_output === run.live_output &&
                JSON.stringify(division.pending_question ?? null) === JSON.stringify(run.pending_question ?? null) &&
                division.error === run.error && division.model === run.model &&
                division.active_agent === run.agent && division.wait_until === run.wait_until &&
                division.reported_tokens === run.reported_tokens && division.budget === run.budget &&
                division.wait_reason === run.wait_reason &&
                JSON.stringify(division.attempts) === JSON.stringify(run.attempts)
              )) return division;
              changedDivisions = true;
              return {
                ...division, status: run.status, output: run.output, live_output: run.live_output, pending_question: run.pending_question, error: run.error, model: run.model,
                active_agent: run.agent, budget: run.budget, reported_tokens: run.reported_tokens, attempts: run.attempts, wait_until: run.wait_until, wait_reason: run.wait_reason,
              };
            });
            if (!changedDivisions) return message;
            changed = true;
            return { ...message, divisions };
          });
          return changed ? next : messages;
        });

        if (newlySettled) gitStatusPoller.refresh();
        const away = document.hidden || !document.hasFocus();
        if (away && newlyWaiting.length > 0) {
          notifyUser(
            "Input needed",
            `${newlyWaiting.join(", ")} paused for your input or approval.`,
            prefsRef.current,
          );
        } else if (away && newlyDone.length > 0) {
          notifyUser(
            "Agent finished",
            `${newlyDone.join(", ")} completed its task.`,
            prefsRef.current,
          );
        }
      } catch {
        // The backend keeps running jobs while this status request is unavailable.
      }
    },
    850,
    activeSessionId !== null && msgs.some((message) =>
      message.divisions?.some((division) => division.execution_id && (division.status === "queued" || division.status === "running" || division.status === "waiting" || division.output === undefined)),
    ),
    activeSessionId,
  );

  async function loadMessagesForSession(sid: number) {
    const requestId = ++historyRequestRef.current;
    const isCurrent = () => selectedChatRef.current === sid && historyRequestRef.current === requestId;
    setChatLoadError(null);
    try {
      const msgRes = await apiFetch(`/sessions/${sid}/messages`, { timeoutMs: 8000 });
      if (!msgRes.ok) {
        const detail = await parseApiError(msgRes);
        throw new Error(detail || `Failed to load messages (${msgRes.status}).`);
      }
      const msgData = await msgRes.json();
      if (!isCurrent()) return;
      const raw = msgData.messages ?? [];
      if (raw.length === 0) {
        setMsgs([]);
        setChatLoadError(null);
        return;
      }
      const mapped: Msg[] = raw.map((m: any) => {
        const createdDate = new Date(m.created_at);
        const ts = createdDate.toTimeString().slice(0, 5);
        let meta = m.metadata;
        if (meta && typeof meta === "string") {
          try {
            meta = JSON.parse(meta);
          } catch {
            meta = {};
          }
        }
        return {
          id: m.id.toString(),
          role: m.role === "user" ? "user" : "orchestrator",
          content: m.content,
          ts,
          thinking: meta?.thinking || [],
          divisions: meta?.divisions || [],
          artifacts: meta?.artifacts || [],
          mode: meta?.mode,
          model: meta?.model,
          provider_id: meta?.provider_id,
          reported_tokens: meta?.reported_tokens,
          effort: meta?.effort,
          auto_decision: meta?.auto_decision,
          plan_quality: meta?.plan_quality,
          plan_quality_reason: meta?.plan_quality_reason,
          repo_url: meta?.repo_url,
          account: meta?.account,
          auth_source: meta?.auth_source,
          cli_usage: meta?.cli_usage, rejected_planners: meta?.rejected_planners,
          resumed: meta?.resumed,
          attachments: meta?.attachments,
        };
      });
      // Seed prior division statuses from persisted history so already-done tasks never notify.
      priorDivisionStatusRef.current.clear();
      for (const msg of mapped) {
        for (const div of msg.divisions ?? []) {
          if (div.execution_id) {
            priorDivisionStatusRef.current.set(div.execution_id, {
              status: div.status,
              hasQuestion: Boolean(div.pending_question),
            });
          }
        }
      }
      setMsgs(mapped);
      setChatLoadError(null);
    } catch (err) {
      console.error("Failed to load session messages:", err);
      if (isCurrent()) {
        setChatLoadError(
          err instanceof Error ? err.message : "Could not load conversation history.",
        );
      }
    } finally {
      if (isCurrent()) setChatLoading(false);
    }
  }

  function selectChat(sid: number | null, loadHistory: boolean) {
    selectedChatRef.current = sid;
    selectionVersionRef.current++;
    priorDivisionStatusRef.current.clear();
    setActiveSessionId(sid);
    setChatMountKey((k) => k + 1);
    setChatLoadError(null);
    if (sid != null) saveLastSessionId(sid);
    setMsgs([]);
    setChatInput("");
    setContextFilePaths([]);
    setAttachedMeta({});
    setSelectedSkills([]);
    setChatLoading(loadHistory);
    if (loadHistory && sid != null) void loadMessagesForSession(sid);
  }

  const [project, setProject] = useState<Project>();
  const switching = useRef(false);
  const [projectError, setProjectError] = useState(false);
  const [reloadProjects, setReloadProjects] = useState(0);

  useEffect(() => {
    if (!backendHydrated || !onboarded || (project && workspace?.path === project.path)) return;
    let ignore = false;
    void loadProjects().then(({projects, chats}) => {
      if (ignore) return;
      const active = projects.find(p => p.is_active);
      if (!active) throw new Error("Select a project folder to continue.");
      const recent = chats.filter(c => c.workspace_id === active.id);
      const last = recent.find(c => c.id === loadLastSessionId()) ?? recent[0];
      setProject(active);
      setWorkspace({name: active.name, path: active.path});
      setProjectError(false);
      setClis([]);
      selectChat(last?.id ?? null, Boolean(last));
    }).catch(() => { if (!ignore) setProjectError(true); });
    return () => {ignore = true;};
  }, [backendHydrated, onboarded, workspace?.path, project, reloadProjects]);

  async function openProject(folder: Pick<Project,"path"|"name">, chat?: number, fileChat = false) {
    if (switching.current) return false;
    switching.current = true;
    try {
      const changed = !project || project.path !== folder.path;
      const target = changed || fileChat
        ? await activateProject(folder.path, folder.name, fileChat ? chat : undefined)
        : project;
      // Activation commits on the server. Switch the UI even if the following
      // chat request fails, so file operations always target the displayed folder.
      if (changed) {
        setProject(target);
        setWorkspace({path: target.path, name: target.name});
        setProjectError(false);
        setClis([]);
        setCtxFiles([]);
        setHighlightAgentId(null);
        selectChat(null, false);
      }
      let sid = chat ?? null;
      if (chat === 0) {
        sid = await createSession("New chat", target.id);
        if (!sid) throw new Error("Unable to start chat.");
      } else if (!chat) {
        const {chats} = await loadProjects();
        sid = chats.find(c => c.workspace_id === target.id)?.id ?? null;
      }
      if (sid !== selectedChatRef.current) selectChat(sid, sid != null && chat !== 0);
      if (view !== "split") setView("chat");
      notifySessionsChanged();
      return true;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not open project.");
      return false;
    } finally {
      switching.current = false;
    }
  }

  const handleNewSession = useCallback(async () => {
    if (project) await openProject(project, 0);
    else toast.info("Open a project folder first.");
  }, [project, createSession, view]);

  const send = async (rawText: string) => {
    const trimmed = rawText.trim();
    if (!trimmed || chatSending || chatLoading || switching.current || abortControllersRef.current.has(sendKey)) return;
    if (!project || workspace?.path !== project.path) return toast.info("Open a project first.");
    const v =
      selectedTarget !== "auto" && !trimmed.startsWith("@")
        ? `@${selectedTarget} ${trimmed}`
        : trimmed;

    if (view === "settings") setView("split");
    const ts = new Date().toTimeString().slice(0, 5);
    const sentContextFiles = contextFilePaths.length ? [...contextFilePaths] : undefined;
    const sentAttachedMeta = sentContextFiles ? { ...attachedMeta } : undefined;
    const optimisticAttachments = sentContextFiles
      ?.map((fp) => attachedMeta[fp])
      .filter((a): a is UploadedAttachmentMeta => Boolean(a));
    const restoreDraft = () => {
      setChatInput((prev) => (prev.trim() ? prev : trimmed));
      if (sentContextFiles?.length) {
        setContextFilePaths((prev) => Array.from(new Set([...sentContextFiles, ...prev])));
      }
      if (sentAttachedMeta) {
        setAttachedMeta((prev) => ({ ...sentAttachedMeta, ...prev }));
      }
    };
    const userMsg: Msg = {
      id: `u${Date.now()}`,
      role: "user",
      content: v,
      ts,
      attachments: optimisticAttachments?.length ? optimisticAttachments : undefined,
    };
    const sessionAtSend = selectedChatRef.current;
    const selectionVersion = selectionVersionRef.current;
    const isVisible = () => selectionVersionRef.current === selectionVersion;
    let replySessionId = sessionAtSend;
    let busyKey = sendKey;
    const started = Date.now();
    let streamedText = "";
    let preview = "";

    const controller = new AbortController();
    abortControllersRef.current.set(busyKey, controller);

    function acceptReplySession(sid: number) {
      replySessionId = sid;
      const nextKey = "chat-" + sid;
      if (busyKey !== nextKey) {
        const previous = busyKey;
        busyKey = nextKey;
        const activeCtrl = abortControllersRef.current.get(previous);
        if (activeCtrl) {
          abortControllersRef.current.set(nextKey, activeCtrl);
          abortControllersRef.current.delete(previous);
        }
        setSending(current => {
          const next = {...current, [nextKey]: started};
          delete next[previous];
          return next;
        });
      }
      if (!isVisible() || selectedChatRef.current != null) return;
      selectedChatRef.current = sid;
      setActiveSessionId(sid);
      saveLastSessionId(sid);
    }
    setMsgs((m) => [...m, userMsg]);
    setChatInput("");
    if (sentContextFiles) {
      setContextFilePaths([]);
      setAttachedMeta({});
    }
    setSending(current => ({...current, [sendKey]: started}));

    const [manualProvider, manualModel] = modelChoice.split("|");
    const workerModels = { ...orchestrator.workerModels };
    const effortModel = manualProvider === "gemini-cli" && manualModel && selectedEffort
      ? manualModel.replace(/-(low|medium|high|xhigh|max)$/, "-" + selectedEffort)
      : manualModel;
    if (manualProvider && selectedTarget !== "auto" && selectedTarget !== "all") {
      workerModels[selectedTarget] = effortModel || "";
    }

    try {
      const res = await apiFetch("/orchestrator/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          session_id: sessionAtSend,
          workspace_id: project.id,
          parallelism: orchestrator.parallelism,
          message: v,
          model_name: selectedTarget === "auto" && manualProvider
            ? (effortModel || undefined)
            : (orchestrator.model === "auto" ? undefined : orchestrator.model),
          planner_provider: selectedTarget === "auto" ? manualProvider || undefined : undefined,
          effort: selectedTarget === "auto" ? selectedEffort || undefined : undefined,
          worker_efforts: selectedTarget !== "auto" && selectedTarget !== "all" && selectedEffort
            ? { [selectedTarget]: selectedEffort } : undefined,
          mode: selectedTarget === "auto" ? chatMode : "auto",
          skill_paths: selectedSkills,
          stream: true,
          context_files: sentContextFiles,
          context_file_ids: sentContextFiles && Object.fromEntries(
            sentContextFiles.map((name) => [name, sentAttachedMeta?.[name]?.context_file_id]),
          ),
          worker_models: workerModels,
          critical_models: orchestrator.criticalModels,
        }),
        timeoutMs: 300_000,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;

      const isStream =
        res.ok &&
        (res.headers.get("content-type")?.includes("text/event-stream") ?? false);

      if (res.ok && isStream) {
        const streamMsgId = `stream-${Date.now()}`;
        if (isVisible()) setMsgs((m) => [
          ...m,
          {
            id: streamMsgId,
            role: "orchestrator",
            ts: new Date().toTimeString().slice(0, 5),
            content: "Checking your request and workspace…",
            pending: true,
            thinking: [],
            divisions: [],
            artifacts: [],
          },
        ]);

        let finalSessionId = sessionAtSend;
        let finalMetadata: Record<string, unknown> = {};
        let finalMessageId = streamMsgId;
        let tokensUsed = 0;
        let finished = false;
        let streamError: string | null = null;

        await readSseJsonStream(res, (event) => {
          if (event.type === "start" && typeof event.session_id === "number") {
            finalSessionId = event.session_id;
            acceptReplySession(event.session_id);
          } else if (event.type === "answer_delta" && typeof event.content === "string") {
            preview += event.content;
            const content = preview;
            if (isVisible()) setMsgs(messages => messages.map(row =>
              row.id === streamMsgId ? { ...row, content } : row,
            ));
          } else if (event.type === "activity" && typeof event.content === "string") {
            if (event.content.startsWith("Contacting ")) preview = "";
            if (preview) return;
            if (isVisible()) setMsgs((messages) => messages.map((row) =>
              row.id === streamMsgId ? { ...row, content: String(event.content) } : row,
            ));
          } else if (event.type === "token" && typeof event.content === "string") {
            streamedText += event.content;
            // Avoid wiping already-streamed answer_delta preview back to the first 80-char chunk.
            if (!preview || streamedText.length >= preview.length) {
              const content = streamedText;
              if (isVisible()) setMsgs((m) =>
                m.map((row) =>
                  row.id === streamMsgId
                    ? { ...row, content, pending: false }
                    : row,
                ),
              );
            }
          } else if (event.type === "error" && typeof event.message === "string") {
            streamError = event.message;
          } else if (event.type === "done") {
            finished = true;
            if (typeof event.session_id === "number") finalSessionId = event.session_id;
            if (typeof event.message_id === "number") finalMessageId = String(event.message_id);
            if (typeof event.tokens_used === "number") tokensUsed = event.tokens_used;
            if (event.metadata && typeof event.metadata === "object") {
              finalMetadata = event.metadata as Record<string, unknown>;
            }
          }
        });

        if (!finished && !streamError) streamError = "The connection ended before the response was confirmed. Reopen this chat to check whether the run was saved.";
        if (finished) {
          notifySessionsChanged();
          gitStatusPoller.refresh();
        }
        if (!isVisible()) return;
        if (streamError) {
          toast.error(`Stream error: ${streamError}`);
          setMsgs((m) =>
            m.map((row) =>
              row.id === streamMsgId
                ? {
                    ...row,
                    id: `err-${Date.now()}`,
                    content: streamError!,
                    pending: false,
                    error: true,
                    retryPrompt: trimmed,
                  }
                : row,
            ),
          );
          restoreDraft();
        } else {
          const meta = finalMetadata as {
            mode?: string;
            thinking?: string[];
            divisions?: Division[];
            artifacts?: Msg["artifacts"];
            model?: string;
            provider_id?: string;
            reported_tokens?: number | null;
            effort?: string | null;
            auto_decision?: Msg["auto_decision"];
            plan_quality?: string;
            plan_quality_reason?: string;
            repo_url?: Msg["repo_url"];
            account?: string | null;
            auth_source?: Msg["auth_source"];
            cli_usage?: Msg["cli_usage"];
            rejected_planners?: Msg["rejected_planners"];
            resumed?: boolean;
          };
          const divisions = (meta.divisions || []) as Division[];
          for (const div of divisions) {
            if (div.execution_id) {
              priorDivisionStatusRef.current.set(div.execution_id, {
                status: div.status,
                hasQuestion: Boolean(div.pending_question),
              });
            }
          }
          setMsgs((m) =>
            m.map((row) =>
              row.id === streamMsgId
                ? {
                    ...row,
                    id: finalMessageId,
                    content: streamedText || preview || "The response completed without any text.",
                    pending: false,
                    thinking: meta.thinking || [],
                    divisions,
                    artifacts: meta.artifacts || [],
                    mode: meta.mode,
                    model: meta.model,
                    provider_id: meta.provider_id,
                    reported_tokens: meta.reported_tokens,
                    effort: meta.effort,
                    auto_decision: meta.auto_decision,
                    plan_quality: meta.plan_quality,
                    plan_quality_reason: meta.plan_quality_reason,
                    repo_url: meta.repo_url,
                    account: meta.account,
                    auth_source: meta.auth_source,
                    cli_usage: meta.cli_usage, rejected_planners: meta.rejected_planners,
                    resumed: meta.resumed,
                  }
                : row,
            ),
          );
          if ((document.hidden || !document.hasFocus()) && divisions.length === 0) {
            notifyUser("Orchestrator finished", "Your response is ready.", prefsRef.current);
          }
          void trackAnalyticsEvent("message_received", {
            sessionId: finalSessionId,
            tokensUsed,
          });
        }
      } else if (res.ok) {
        const data = await res.json();
        acceptReplySession(data.session_id);
        notifySessionsChanged();
        gitStatusPoller.refresh();
        if (!isVisible()) return;
        const divisions = (data.metadata?.divisions || []) as Division[];
        for (const div of divisions) {
          if (div.execution_id) {
            priorDivisionStatusRef.current.set(div.execution_id, {
              status: div.status,
              hasQuestion: Boolean(div.pending_question),
            });
          }
        }
        const reply: Msg = {
          id: data.message_id.toString(),
          role: "orchestrator",
          ts: new Date().toTimeString().slice(0, 5),
          content: data.content,
          thinking: data.metadata?.thinking || [],
          divisions,
          artifacts: data.metadata?.artifacts || [],
          mode: data.metadata?.mode,
          model: data.metadata?.model,
          provider_id: data.metadata?.provider_id,
          reported_tokens: data.metadata?.reported_tokens,
          effort: data.metadata?.effort,
          auto_decision: data.metadata?.auto_decision,
          plan_quality: data.metadata?.plan_quality,
          plan_quality_reason: data.metadata?.plan_quality_reason,
          repo_url: data.metadata?.repo_url,
          account: data.metadata?.account,
          auth_source: data.metadata?.auth_source,
          cli_usage: data.metadata?.cli_usage, rejected_planners: data.metadata?.rejected_planners,
        };
        setMsgs((m) => [...m, reply]);
      } else {
        const detail = await parseApiError(res);
        if (!isVisible()) return;
        toast.error(`Orchestrator error: ${detail}`);
        setMsgs((m) => [
          ...m,
          {
            id: `err-${Date.now()}`,
            role: "orchestrator",
            ts: new Date().toTimeString().slice(0, 5),
            content: `Orchestrator error: ${detail}`,
            error: true,
            retryPrompt: trimmed,
          },
        ]);
        restoreDraft();
      }
    } catch (err) {
      if (!isVisible()) return;
      if (controller.signal.aborted) {
        const partial = (streamedText || preview).trim();
        setMsgs((m) =>
          m.flatMap((row) => {
            if (!row.id.startsWith("stream-")) return [row];
            if (!partial) return [];
            return [
              {
                ...row,
                id: `stopped-${Date.now()}`,
                content: `${partial}\n\n*(Stopped)*`,
                pending: false,
              },
            ];
          }),
        );
        return;
      }
      const timedOut = err instanceof DOMException && err.name === "TimeoutError";
      const errMsg = timedOut
        ? "Orchestrator timed out waiting for response."
        : "Cannot reach backend server. Ensure `python run.py` is running.";
      toast.error(errMsg);
      setMsgs((m) => [
        ...m.filter((row) => !row.id.startsWith("stream-")),
        {
          id: `err-${Date.now()}`,
          role: "orchestrator",
          ts: new Date().toTimeString().slice(0, 5),
          content: errMsg,
          error: true,
          retryPrompt: trimmed,
        },
      ]);
      restoreDraft();
    } finally {
      if (abortControllersRef.current.get(busyKey) === controller) {
        abortControllersRef.current.delete(busyKey);
      }
      setSending(current => {
        const next = {...current};
        delete next[busyKey];
        return next;
      });
      if (!isVisible() && replySessionId != null && selectedChatRef.current === replySessionId) {
        void loadMessagesForSession(replySessionId);
      }
    }
  };

  const handleCancelChat = useCallback(() => {
    const controller = abortControllersRef.current.get(sendKey);
    if (controller) {
      controller.abort();
      abortControllersRef.current.delete(sendKey);
      toast.info("Stopped current request.");
    }
  }, [sendKey]);

  const handleAnswerRun = useCallback(async (executionId: string, answer: string) => {
    try {
      const res = await apiFetch(
        `/orchestrator/runs/${encodeURIComponent(executionId)}/answer`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ answer }),
          timeoutMs: 8000,
        },
      );
      if (!res.ok) {
        const detail = await parseApiError(res);
        toast.error(detail);
        return;
      }
      setMsgs((messages) =>
        messages.map((message) => {
          if (!message.divisions?.some((d) => d.execution_id === executionId)) return message;
          return {
            ...message,
            divisions: message.divisions.map((d) =>
              d.execution_id === executionId
                ? { ...d, status: "queued", pending_question: null, wait_reason: null }
                : d,
            ),
          };
        }),
      );
      toast.success("Answer sent — resuming agent.");
    } catch {
      toast.error("Could not send answer to worker.");
    }
  }, []);

  const handleCancelRun = useCallback(async (executionId: string) => {
    try {
      const res = await apiFetch(
        `/orchestrator/runs/${encodeURIComponent(executionId)}/cancel`,
        { method: "POST", timeoutMs: 8000 },
      );
      if (!res.ok) {
        const detail = await parseApiError(res);
        toast.error(detail);
        return;
      }
      toast.info("Stopped worker task.");
      setMsgs((messages) =>
        messages.map((message) => {
          if (!message.divisions?.some((d) => d.execution_id === executionId)) return message;
          return {
            ...message,
            divisions: message.divisions.map((d) =>
              d.execution_id === executionId
                ? { ...d, status: "failed", error: "Cancelled by user.", wait_reason: null }
                : d,
            ),
          };
        }),
      );
    } catch {
      toast.error("Could not stop worker task.");
    }
  }, []);

  const handleReviewOutputs = useCallback(
    async (agentSlugs?: string[]) => {
      if (reviewing || activeSessionId == null) {
        if (activeSessionId == null) toast.info("Start a chat session first to synthesize outputs.");
        return;
      }
      const selectionVersion = selectionVersionRef.current;
      setReviewing(true);
      try {
        const res = await apiFetch("/orchestrator/review", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            session_id: activeSessionId,
            model_name: orchestrator.model === "auto" ? undefined : orchestrator.model,
            agent_slugs: agentSlugs?.length ? agentSlugs : undefined,
          }),
          timeoutMs: 135_000,
        });
        if (!res.ok) {
          const detail = await parseApiError(res);
          if (selectionVersionRef.current === selectionVersion) toast.error(detail);
          return;
        }
        const data = await res.json();
        if (selectionVersionRef.current !== selectionVersion) {
          if (selectedChatRef.current === activeSessionId) void loadMessagesForSession(activeSessionId);
          return;
        }
        const reply: Msg = {
          id: String(data.message_id ?? Date.now()),
          role: "orchestrator",
          ts: new Date().toTimeString().slice(0, 5),
          content: data.content,
          thinking: data.metadata?.thinking || [],
          divisions: data.metadata?.divisions || [],
          artifacts: data.metadata?.artifacts || [],
          model: data.metadata?.model,
          provider_id: data.metadata?.provider_id,
          reported_tokens: data.metadata?.reported_tokens,
          effort: data.metadata?.effort,
          auto_decision: data.metadata?.auto_decision,
          plan_quality: data.metadata?.plan_quality,
          plan_quality_reason: data.metadata?.plan_quality_reason,
        };
        setMsgs((prev) => [...prev, reply]);
        toast.success("Synthesized agent outputs into chat");
      } catch (err) {
        if (selectionVersionRef.current === selectionVersion) toast.error(`Review failed: ${err}`);
      } finally {
        setReviewing(false);
      }
    },
    [activeSessionId, orchestrator.model, reviewing],
  );

  const handleOpenProcesses = useCallback((divisions?: Division[]) => {
    const first = divisions?.[0]?.short;
    if (first) setHighlightAgentId(first.toLowerCase());
    setWorkspaceOpen(true);
    setWorkspaceTab("terminals");
    setView("split");
  }, [setWorkspaceOpen]);

  const handleFocusAgent = useCallback((slug: string) => {
    setHighlightAgentId(slug.toLowerCase());
    setWorkspaceOpen(true);
    setWorkspaceTab("terminals");
    if (view !== "split") setView("split");
  }, [view, setWorkspaceOpen]);

  const handleOpenChanges = useCallback(() => {
    setWorkspaceOpen(true);
    setWorkspaceTab("changes");
    if (view !== "split") setView("split");
  }, [view, setWorkspaceOpen]);

  const handleOpenFile = useCallback((relPath: string, line?: number) => {
    setEditorRequest({ path: relPath, workspace: project?.path, line });
    setWorkspaceOpen(true);
    setWorkspaceTab("files");
    if (view !== "split") setView("split");
  }, [view, project?.path, setWorkspaceOpen]);

  const handleAskAboutFile = useCallback((relPath: string) => {
    setChatInput((prev) => {
      const prefix = prev.trim() ? `${prev.trim()} ` : "";
      return `${prefix}Regarding ${relPath}: `;
    });
    requestAnimationFrame(() => chatInputRef.current?.focus());
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || !onboarded) return;
      if (document.querySelector("dialog[data-guide][open]")) return;
      const mod = e.metaKey || e.ctrlKey;
      // Terminals keep their own Ctrl / Escape shortcuts.
      const inTerminal = e.target instanceof Element && Boolean(e.target.closest(".xterm"));
      if (inTerminal) return;
      if (mod && !e.shiftKey && e.key.toLowerCase() === "b") {
        e.preventDefault();
        setSidebarCollapsed((c) => !c);
      } else if (mod && !e.shiftKey && e.key.toLowerCase() === "j") {
        e.preventDefault();
        setWorkspaceOpen((o) => !o);
      } else if (mod && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((o) => !o);
      } else if (mod && e.key === ",") {
        e.preventDefault();
        openSettings();
      } else if (mod && e.shiftKey && e.key.toLowerCase() === "n") {
        e.preventDefault();
        void handleNewSession();
      } else if (mod && e.shiftKey && e.key.toLowerCase() === "p") {
        e.preventDefault();
        navigateView(view === "processes" ? "split" : "processes");
      } else if (mod && e.shiftKey && ["1","2","3"].includes(e.code.replace("Digit",""))) {
        e.preventDefault();
        navigateView(e.code==="Digit1" ? "chat" : e.code==="Digit2" ? "split" : "processes");
      } else if (mod && e.shiftKey && e.key.toLowerCase()==="l") {
        e.preventDefault();
        navigateView("chat");
        setSelectedTarget("auto");
        setChatMode(m=>m==="plan"?"auto":"plan");
        requestAnimationFrame(()=>chatInputRef.current?.focus());
      } else if (mod && e.key === "/") {
        e.preventDefault();
        if (!chatInputRef.current) navigateView("chat");
        requestAnimationFrame(()=>chatInputRef.current?.focus());
      } else if (e.key === "Escape") {
        if (!paletteOpen && view === "settings" && !document.querySelector("dialog[open]")) {
          closeSettings();
        }
        setPaletteOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [handleNewSession, paletteOpen, view, navigateView, openSettings, closeSettings, setSidebarCollapsed, setWorkspaceOpen, onboarded]);

  usePolling(
    async (signal) => {
      try {
        const [provRes, activeRes, usageRes] = await Promise.all([
          apiFetch("/providers?enabled_only=true", { signal }),
          apiFetch("/runtimes/live", { signal }).catch(() => null),
          apiFetch("/analytics/usage?days=1", { signal }).catch(() => null),
        ]);
        if (signal.aborted) return;
        if (!provRes.ok) {
          return;
        }
        const provJson = await provRes.json();
        const activeJson = activeRes?.ok ? await activeRes.json() : { runtimes: [] };
        const usageJson = usageRes && usageRes.ok ? await usageRes.json() : null;
        if (signal.aborted) return;

        const activeByProvider = new Map<number, any>();
        for (const r of activeJson.runtimes ?? []) {
          if (r.cwd !== project?.path) continue;
          if (r.provider_id != null) activeByProvider.set(r.provider_id, r);
        }
        const costByProvider = new Map<string, number>();
        if (usageJson?.providers) {
          for (const p of provJson.providers ?? []) {
            const info =
              usageJson.providers[p.name] ?? usageJson.providers[p.display_name];
            if (info) costByProvider.set(p.name, Number(info?.cost ?? 0));
          }
        }

        const next: CliRuntime[] = (provJson.providers ?? [])
          .filter((p: any) => isCliAgentProvider(p))
          .map((p: any) => {
            const look = providerLook(p.name);
            const liveRuntime = activeByProvider.get(p.id);
            const pref = prefProvidersRef.current.find((pr) => pr.id === p.name);
            const cap = pref?.dailyCap ?? 20;
            const modelList = pref?.models?.length
              ? pref.models
              : p.default_model
              ? [p.default_model]
              : [];
            const activeModel =
              pref?.model && modelList.includes(pref.model)
                ? pref.model
                : p.default_model && modelList.includes(p.default_model)
                ? p.default_model
                : modelList[0] ?? "";
            return {
              id: p.name,
              providerId: p.id,
              runtimeId: liveRuntime?.runtime_id,
              wsUrl: liveRuntime?.ws_url,
              shellLabel: liveRuntime?.shell_label,
              name: p.name === "gemini" ? "Antigravity CLI" : p.display_name,
              glyph: look.glyph,
              color: look.color,
              accent: look.accent,
              model: activeModel,
              models: modelList,
              authMethod: pref?.authMethod ?? "account",
              accountPlan: pref?.accountPlan,
              state: "idle",
              used: costByProvider.get(p.name) ?? 0,
              cap,
            };
          });

        setClis((prev) => {
          const merged = next.map((cli) => {
            const existing = prev.find((c) => c.id === cli.id);
            if (!existing?.task) return cli;
            return {
              ...cli,
              task: existing.task,
              ownsFiles: existing.ownsFiles,
              readsFiles: existing.readsFiles,
              dependsOn: existing.dependsOn,
              state: existing.state,
            };
          });
          return JSON.stringify(merged) === JSON.stringify(prev) ? prev : merged;
        });
      } catch (err) {
        if (isAbortError(err)) return;
      }
    },
    15000,
    onboarded && !!project,
    project?.id,
  );

  const loadSharedContext = async () => {
    const version = selectionVersionRef.current;
    try {
      const res = await apiFetch("/workspace/shared", { cache: "no-store" });
      if (!res.ok) return;
      const data = (await res.json()) as SharedContextResponse;
      const agentCount = Math.max(1, clis.length);
      if (version !== selectionVersionRef.current || data.workspace_path !== project?.path) return;
      setCtxFiles(mapSharedFilesToCtx(data.files ?? [], agentCount));
    } catch {}
  };

  useEffect(() => {
    if (!onboarded) return;
    void loadSharedContext();
  }, [onboarded, clis.length, project?.id]);

  const handleRuntimeUpdate = useCallback(
    (providerId: number | undefined, runtimeId: number | undefined) => {
      if (providerId == null) return;
      setClis((prev) =>
        prev.map((c) =>
          c.providerId === providerId
            ? { ...c, runtimeId }
            : c,
        ),
      );
    },
    [],
  );

  const activeAgents = clis.filter((c) => c.runtimeId != null).length;

  if (backendHydrated && !onboarded) {
    return (
      <div className="relative h-screen w-full overflow-hidden bg-surface-app font-sans text-fg antialiased">
        <Suspense fallback={null}>
          <Onboarding
            onDone={() => {
              setOnboarded(true);
              setView("split");
              notifySessionsChanged();
              gitStatusPoller.refresh();
            }}
          />
        </Suspense>
      </div>
    );
  }

  const chatPane = (
    <div className="flex h-full min-h-0 flex-col">
      <ChatView
        key={chatMountKey}
        msgs={chatSending && !chatLoading && !msgs.some(m => m.pending)
          ? [...msgs, {id:"pending",role:"orchestrator",content:"Waiting for the agent…",ts:"",pending:true}]
          : msgs}
        loading={chatLoading}
        loadError={chatLoadError}
        onRetryLoad={
          activeSessionId != null
            ? () => {
                setChatLoading(true);
                void loadMessagesForSession(activeSessionId);
              }
            : undefined
        }
        onRetryMessage={(prompt) => {
          if (chatInput.trim() && chatInput !== prompt && !confirm("Replace the current draft with this prompt?")) return;
          setChatInput(prompt);
          chatInputRef.current?.focus();
        }}
        onSuggest={(t) => {setChatInput(t);chatInputRef.current?.focus();}}
        onOpenProcesses={handleOpenProcesses}
        onReviewOutputs={() => void handleReviewOutputs()}
        reviewing={reviewing}
        enabledAgentIds={enabledAgentIds}
        activeAgents={clis.map((c) => ({ id: c.id, name: c.name }))}
        workspaceName={workspace?.name}
        onFocusAgent={handleFocusAgent}
        onCancelRun={(executionId) => void handleCancelRun(executionId)}
        onAnswerRun={handleAnswerRun}
        onOpenFile={handleOpenFile}
      />
      <GlobalChatBar
        key={`composer-${chatMountKey}`}
        projectId={project?.id}
        value={chatInput}
        onChange={setChatInput}
        onSubmit={() => void send(chatInput)}
        onCancel={chatSending ? handleCancelChat : undefined}
        onVoice={(t) => void send(t)}
        sessionId={activeSessionId}
        onEnsureSession={async () => {
          if (selectedChatRef.current != null) return selectedChatRef.current;
          if (!project || switching.current) return null;
          const version = selectionVersionRef.current;
          const sid = await createSession("New chat", project.id);
          if (version !== selectionVersionRef.current || switching.current) return null;
          if (selectedChatRef.current != null) return selectedChatRef.current;
          if (sid != null) {
            selectedChatRef.current = sid;
            setActiveSessionId(sid);
            saveLastSessionId(sid);
            notifySessionsChanged();
          }
          return sid;
        }}
        disabled={chatLoading || chatSending}
        allowDraftWhileBusy={!chatLoading}
        attachedFiles={contextFilePaths}
        attachedMeta={attachedMeta}
        onAttached={(paths, meta) => {
          setContextFilePaths((prev) => Array.from(new Set([...prev, ...paths])));
          if (meta?.length) {
            setAttachedMeta((prev) => {
              const next = { ...prev };
              for (const m of meta) next[m.filename] = m;
              return next;
            });
          }
          void loadSharedContext();
        }}
        onRemoveAttachment={(fp) => {
          setContextFilePaths((prev) => prev.filter((p) => p !== fp));
          setAttachedMeta((prev) => {
            const next = { ...prev };
            delete next[fp];
            return next;
          });
        }}
        agents={clis.map((c) => ({ id: c.id, name: c.name }))}
        selectedTarget={selectedTarget}
        onSelectTarget={setSelectedTarget}
        inputRef={chatInputRef}
        mode={chatMode}
        onModeChange={setChatMode}
        modelGroups={modelGroups}
        teamGroups={brains.filter(b => b.ready && b.auth_type === "subscription_cli")
          .map(b => ({provider:b.provider_id,label:b.display_name,models:Array.from(new Set(b.models ?? []))}))}
        modelChoice={modelChoice}
        onModelChange={(choice) => setModelSelections((previous) => ({ ...previous, [modelKey]: choice }))}
        effort={selectedEffort}
        effortOptions={effortOptions}
        onEffortChange={(effort) => setEffortSelections((previous) => ({ ...previous, [effortKey]: effort }))}
        busyLabel={chatMode === "plan" && selectedTarget === "auto" ? "Planning…" : chatMode === "ask" && selectedTarget === "auto" ? "Answering…" : "Working…"}
        selectedSkills={selectedSkills}
        onSkillsChange={setSelectedSkills}
      />
    </div>
  );

  return (
    <div className="relative h-screen w-full overflow-hidden bg-surface-app font-sans text-fg antialiased">
      <Loader visible={!backendHydrated} />

      <div className="flex h-full">
        <Sidebar
          view={view}
          onView={(v) => {
            navigateView(v);
            setSidebarOpen(false);
          }}
          onOpenSettings={() => openSettings()}
          onOpenSettingsTab={openSettings}
          onSessionDeleted={(id) => {
            if (selectedChatRef.current === id) {
              selectChat(null, false);
            }
          }}
          onNewSession={() => void handleNewSession()}
          mobileOpen={sidebarOpen}
          onCloseMobile={() => setSidebarOpen(false)}
          collapsed={sidebarCollapsed}
          onCollapsedChange={setSidebarCollapsed}
          width={sidebarWidth}
          activeSessionId={activeSessionId}
          onProject={openProject}
          projectId={project?.id}
          activeAgents={clis.map((c) => ({
            id: c.id,
            name: c.name,
            live: c.runtimeId != null,
            executing: workingAgents.has(c.id.toLowerCase()),
          }))}
          onFocusAgent={handleFocusAgent}
        />

        {!sidebarCollapsed && (
          <ResizeHandle label="Resize sidebar" size={sidebarWidth} onSize={setSidebarWidth}
            min={200} max={420} defaultSize={260} className="-mx-[3px] hidden md:block" />
        )}

        <main className="flex min-w-0 flex-1 flex-col">
          <TopBar
            view={view}
            onView={navigateView}
            onOpenSettingsTab={openSettings}
            activeAgents={activeAgents}
            canDraft={Boolean(project && !chatInput && !chatLoading && !chatSending)}
            onDraft={(prompt) => {
              setSelectedTarget("auto");
              setChatMode("ask");
              setChatInput(prompt);
              navigateView("chat");
              requestAnimationFrame(() => chatInputRef.current?.focus());
            }}
            onOpenPalette={() => setPaletteOpen(true)}
            onToggleSidebar={() => setSidebarOpen((o) => !o)}
            workspaceOpen={workspaceOpen}
            onToggleWorkspace={view === "split" || view === "processes" ? () => setWorkspaceOpen((o) => !o) : undefined}
            onOpenChanges={handleOpenChanges}
          />

          <TaskActivity
            monitor={view === "processes"}
            busy={Object.keys(sending).length > 0 || workingAgents.size > 0}
            openMonitor={() => {
              setWorkspaceOpen(true);
              navigateView("processes");
            }}
            onRunCancelled={(executionId) => {
              if (!executionId) return;
              setMsgs((messages) =>
                messages.map((message) => {
                  if (!message.divisions?.some((d) => d.execution_id === executionId)) return message;
                  return {
                    ...message,
                    divisions: message.divisions.map((d) =>
                      d.execution_id === executionId
                        ? { ...d, status: "failed", error: "Cancelled by user.", wait_reason: null }
                        : d,
                    ),
                  };
                }),
              );
            }}
          />
          {projectError && (
            <div role="alert" className="flex shrink-0 items-center justify-center gap-3 border-b border-amber-500/30 bg-amber-500/10 px-4 py-1.5 text-xs text-amber-900 dark:text-amber-200">
              <AlertTriangle className="size-3.5 shrink-0" />
              <span>Projects unavailable.</span>
              <Button size="xs" variant="secondary" onClick={() => setReloadProjects(n => n + 1)}>
                <RotateCw className="size-3" /> Retry
              </Button>
            </div>
          )}
          <div key={project?.id} className="relative min-h-0 flex-1 overflow-hidden bg-surface-app">
            {(view === "split" || view === "processes") && (
              <ViewErrorBoundary label="workspace">
                {/* Two panes on the app background, each a bordered card, so they read as separate
                    areas. On wide screens the divider between them drags; narrow screens stack them. */}
                <div
                  className={`flex h-full min-h-0 flex-col gap-1.5 p-1.5 lg:flex-row lg:gap-0 ${workspaceOpen ? "" : "[&>*:nth-child(n+2)]:hidden"}`}
                  style={{ ["--chat-w" as string]: `${chatWidth}px` }}
                >
                  <div className={`${paneCard} min-h-0 flex-[3] lg:flex-1 ${workspaceOpen ? "lg:w-[min(var(--chat-w),calc(100%-380px))] lg:flex-none" : ""}`}>
                    {chatPane}
                  </div>
                  <ResizeHandle label="Resize chat" size={chatWidth} onSize={setChatWidth}
                    min={360} max={1100} defaultSize={520} className="hidden lg:block" />
                  <div className={`${paneCard} min-h-0 flex-[2] lg:flex-1 lg:min-w-[380px]`}>
                    {view === "processes" ? (
                    <Suspense fallback={<ViewFallback />}>
                      <ProcessesView
                        ref={processesRef}
                        workspacePath={project?.path}
                        dispatchDisabled={!project || chatSending || chatLoading}
                        onDispatched={(sessionId) => {
                          // A long planning call may finish after navigation.
                          if (renderedSelection !== selectionVersionRef.current || selectedChatRef.current !== activeSessionId ||
                              switching.current || abortControllersRef.current.has(sendKey)) return;
                          if (activeSessionId == null) {
                            selectedChatRef.current = sessionId;
                            setActiveSessionId(sessionId);
                            saveLastSessionId(sessionId);
                          }
                          setChatLoading(true);
                          void loadMessagesForSession(sessionId);
                        }}
                        clis={agentsWithModels}
                        parallelism={orchestrator.parallelism}
                        highlightAgentId={highlightAgentId}
                        files={ctxFiles}
                        setFiles={setCtxFiles}
                        onResyncShared={() => void loadSharedContext()}
                        activeSessionId={activeSessionId}
                        onRuntime={handleRuntimeUpdate}
                        onReviewOutputs={(slugs) => void handleReviewOutputs(slugs)}
                        reviewing={reviewing}
                      />
                    </Suspense>
                    ) : (
                    <div className="flex h-full min-h-0 flex-col">
                      <div className="flex h-11 shrink-0 items-center border-b border-line bg-surface-panel px-2.5">
                        <Segmented
                          label="Workspace panels"
                          value={workspaceTab}
                          onChange={setWorkspaceTab}
                          items={[
                            { id: "terminals", label: "Terminals", icon: TerminalIcon, badge: activeAgents > 0 ? <Badge>{activeAgents}</Badge> : null },
                            { id: "changes", label: "Changes", icon: GitCompareArrows, badge: gitSnap?.is_repo && (gitSnap.files_changed ?? 0) > 0 ? <Badge tone="warning">{gitSnap.files_changed}</Badge> : null },
                            { id: "files", label: "Files", icon: FileCode2 },
                            { id: "preview", label: "Preview", icon: Globe },
                          ]}
                        />
                      </div>
                      <div className="min-h-0 flex-1 overflow-hidden">
                        {/* Keep Terminals mounted so open PTY WebSockets survive tab switches. */}
                        <div className={workspaceTab === "terminals" ? "h-full" : "hidden"}>
                          <AgentPanelsPane
                            workingAgents={workingAgents}
                            clis={agentsWithModels}
                            parallelism={orchestrator.parallelism}
                            activeSessionId={activeSessionId}
                            focusedAgentId={highlightAgentId}
                            onSelectAgent={(id) => setHighlightAgentId(id)}
                            onRuntime={handleRuntimeUpdate}
                            onReviewOutputs={(slugs) => void handleReviewOutputs(slugs)}
                            reviewing={reviewing}
                            files={ctxFiles}
                            setFiles={setCtxFiles}
                            onResyncShared={() => void loadSharedContext()}
                            onOpenSettings={() => openSettings("providers")}
                            paneVisible={workspaceTab === "terminals" && workspaceOpen}
                          />
                        </div>
                        {workspaceTab === "changes" && (
                          <Suspense fallback={<ViewFallback />}>
                            <GitChangesPanel key={project?.path} workspacePath={project?.path} onOpenFile={handleOpenFile} />
                          </Suspense>
                        )}
                        {workspaceTab === "files" && (
                          <Suspense fallback={<ViewFallback />}>
                            <FileBrowserPanel
                              key={project?.path}
                              workspacePath={project?.path}
                              request={editorRequest?.workspace === project?.path ? editorRequest : null}
                              onRequestHandled={setEditorRequest}
                              onAskAboutFile={handleAskAboutFile}
                            />
                          </Suspense>
                        )}
                        {/* Keep Preview mounted so active URL & viewport survive tab switches. */}
                        <div className={workspaceTab === "preview" ? "h-full" : "hidden"}>
                          <Suspense fallback={<ViewFallback />}>
                            <PreviewPanel visible={workspaceTab === "preview" && workspaceOpen} />
                          </Suspense>
                        </div>
                      </div>
                    </div>
                    )}
                  </div>
                </div>
              </ViewErrorBoundary>
            )}

            {view === "chat" && (
              <ViewErrorBoundary label="chat">
                <div className="h-full p-1.5"><div className={`${paneCard} h-full`}>{chatPane}</div></div>
              </ViewErrorBoundary>
            )}

            {view === "settings" && (
              <ViewErrorBoundary label="settings">
                <Suspense fallback={<ViewFallback />}>
                  <Settings
                    onClose={closeSettings}
                    clis={agentsWithModels}
                    initialTab={settingsTab}
                    onRuntime={handleRuntimeUpdate}
                    activeSessionId={activeSessionId}
                    parallelism={orchestrator.parallelism}
                    onSessionsCleared={() => {
                      selectChat(null, false);
                      notifySessionsChanged();
                    }}
                  />
                </Suspense>
              </ViewErrorBoundary>
            )}
          </div>
        </main>
      </div>

      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        onView={(next) => {
          setPaletteOpen(false);
          navigateView(next);
        }}
        onOpenSettingsTab={(tab) => {
          setPaletteOpen(false);
          openSettings(tab);
        }}
        onNewChat={() => {
          setPaletteOpen(false);
          return handleNewSession();
        }}
      />
      <Toaster position="bottom-right" richColors />
    </div>
  );
}

const paneCard = "flex flex-col overflow-hidden rounded-lg border border-line-strong/70 bg-surface-panel shadow-xs";

function ViewFallback() {
  return (
    <div role="status" className="flex h-full items-center justify-center gap-2 text-xs text-fg-subtle">
      <Spinner /> Loading view…
    </div>
  );
}

class ViewErrorBoundary extends Component<
  { label: string; children: ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error) {
    console.error(`[${this.props.label}] render failed:`, error);
  }

  render() {
    if (this.state.error) {
      return (
        <EmptyState
          role="alert"
          icon={AlertTriangle}
          className="h-full"
          title={`The ${this.props.label} view ran into an error.`}
          description={<span className="font-mono text-xs">{this.state.error.message}</span>}
        >
          <Button variant="inverse" size="md" onClick={() => this.setState({ error: null })}>
            <RotateCw className="size-3.5" /> Reload view
          </Button>
        </EmptyState>
      );
    }
    return this.props.children;
  }
}

export default function App() {
  return (
    <BrowserRouter>
      <ThemeProvider>
        <MotionConfig reducedMotion="user">
        <StoreProvider>
          <Routes>
            <Route
              path="/terminal/:runtimeId"
              element={
                <Suspense fallback={<ViewFallback />}>
                  <TerminalFullscreen />
                </Suspense>
              }
            />
            <Route path="*" element={<Shell />} />
          </Routes>
        </StoreProvider>
        </MotionConfig>
      </ThemeProvider>
    </BrowserRouter>
  );
}
