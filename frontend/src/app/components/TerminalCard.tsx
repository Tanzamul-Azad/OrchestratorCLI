import { useStore } from "./store";
import {
  CheckCircle2,
  Maximize2,
  MessageSquarePlus,
  MoreHorizontal,
  Pause,
  Play,
  Power,
  RefreshCw,
  Send,
  ShieldAlert,
  MessageSquareText,
  Terminal as TerminalIcon,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";

import { Dropdown } from "./Sidebar";
import { apiFetch, wsPath } from "../lib/api";
import { trackAnalyticsEvent } from "../lib/analyticsClient";
import { cliInstallForProvider } from "../lib/cliInstall";

type AuthMethod = "api_key" | "oauth" | "ssh" | "bearer" | "account";
type RunMode = "auto" | "yolo" | "interactive";

export type CliRuntime = {
  /** Provider short id (claude, gemini, codex, ...). Used as React key + UI label. */
  id: string;
  /** Provider numeric DB id, when known. Required for spawning a PTY. */
  providerId?: number;
  /** Live PTY runtime id (created by POST /api/runtimes/spawn). */
  runtimeId?: number;
  wsUrl?: string;
  /** Human-readable shell label from the backend (e.g. 'PowerShell', 'bash'). */
  shellLabel?: string;
  name: string;
  glyph: string;
  model: string;
  models: string[];
  color: string;
  accent: string;
  authMethod: AuthMethod;
  accountPlan?: string;
  state: "executing" | "idle" | "limited" | "permission";
  used: number;
  cap: number;
  resetsIn?: string;
  pendingCmd?: string;
  task?: string;
  ownsFiles?: string[];
  readsFiles?: string[];
  dependsOn?: string[];
};

const stateMap = {
  executing: {
    label: "Running",
    dot: "bg-emerald-500 motion-safe:animate-pulse",
    cls: "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  },
  idle: {
    label: "Ready",
    dot: "bg-zinc-400",
    cls: "border-zinc-200 bg-zinc-100 text-zinc-600 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-400",
  },
  limited: {
    label: "Rate Limited",
    dot: "bg-rose-500",
    cls: "border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300",
  },
  permission: {
    label: "Approval",
    dot: "bg-amber-500",
    cls: "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300",
  },
};

type WsStatus = "connecting" | "open" | "closed" | "error" | "spawning";

export function TerminalCard({
  cli,
  defaultMenuOpen = false,
  onRuntime,
  lazyConnect = true,
  spawnAllowed = true,
  highlighted = false,
  sessionId = null,
  compact = false,
  visible = true,
  connectSignal = 0,
  onReviewAgent,
}: {
  cli: CliRuntime;
  defaultMenuOpen?: boolean;
  onRuntime?: (providerId: number | undefined, runtimeId: number | undefined) => void;
  lazyConnect?: boolean;
  spawnAllowed?: boolean;
  highlighted?: boolean;
  sessionId?: number | null;
  compact?: boolean;
  /** True when the card is visible on screen (triggers xterm FitAddon refit on tab switch). */
  visible?: boolean;
  /** Incrementing counter to trigger connecting this terminal from a parent "Connect All" button. */
  connectSignal?: number;
  onReviewAgent?: (agentSlug: string) => void;
}) {
  const { workspace } = useStore();
  const [menuOpen, setMenuOpen] = useState(defaultMenuOpen);
  const [model, setModel] = useState(cli.model);
  const [runMode, setRunMode] = useState<RunMode>("auto");
  const [wsStatus, setWsStatus] = useState<WsStatus>(() =>
    cli.runtimeId != null || !lazyConnect ? "connecting" : "closed",
  );
  const [askPrompt, setAskPrompt] = useState("");
  const [askOpen, setAskOpen] = useState(false);
  const [paused, setPaused] = useState(false);
  const [dispatching, setDispatching] = useState(false);
  const [lastCompleted, setLastCompleted] = useState<"done" | "failed" | null>(null);
  const [connectNonce, setConnectNonce] = useState<number>(() =>
    !lazyConnect || cli.runtimeId != null ? 1 : 0,
  );
  const [runtimeId, setRuntimeId] = useState<number | undefined>(cli.runtimeId);
  const [shellLabel, setShellLabel] = useState<string>(cli.shellLabel ?? "Terminal");
  const runtimeIdRef = useRef<number | undefined>(cli.runtimeId);
  const wsUrlRef = useRef<string | undefined>(cli.wsUrl);
  const reconnectAttemptsRef = useRef(0);
  const reconnectTimerRef = useRef<number | null>(null);
  const intentionalCloseRef = useRef(false);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen]);

  useEffect(() => {
    if (cli.runtimeId != null && cli.runtimeId !== runtimeIdRef.current) {
      runtimeIdRef.current = cli.runtimeId;
      setRuntimeId(cli.runtimeId);
      wsUrlRef.current = cli.wsUrl;
      intentionalCloseRef.current = false;
      reconnectAttemptsRef.current = 0;
      setConnectNonce((n) => n + 1);
    }
  }, [cli.runtimeId, cli.wsUrl]);

  useEffect(() => {
    if (cli.model && (!model || !cli.models.includes(model))) {
      setModel(cli.model);
    }
  }, [cli.model, cli.models, model]);

  const termContainer = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const onDataDisposeRef = useRef<(() => void) | null>(null);
  const assignedTaskSentRef = useRef<string | null>(null);
  const lastRuntimeIdRef = useRef<number | undefined>(undefined);
  const cardInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const nextRuntimeId = runtimeId ?? cli.runtimeId;
    if (nextRuntimeId !== lastRuntimeIdRef.current) {
      assignedTaskSentRef.current = null;
      lastRuntimeIdRef.current = nextRuntimeId;
    }
  }, [runtimeId, cli.runtimeId]);

  const s = stateMap[cli.state];
  const pct = cli.cap > 0 ? Math.min(100, (cli.used / cli.cap) * 100) : 0;
  const overBudget = pct > 85;
  const isSubscription = cli.authMethod === "account" || cli.authMethod === "oauth";

  // -------- xterm.js + WebSocket lifecycle ----------------------------------
  useEffect(() => {
    if (!termContainer.current) return;

    const term = new Terminal({
      cursorBlink: true,
      fontFamily: '"JetBrains Mono", "Cascadia Mono", Menlo, Consolas, monospace',
      fontSize: 13,
      lineHeight: 1.42,
      scrollback: 4000,
      theme: {
        background: "#0B0D11",
        foreground: "#E4E4E7",
        cursor: "#c7adff",
        selectionBackground: "rgba(255,255,255,0.16)",
      },
      allowProposedApi: true,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(termContainer.current);
    // Let the browser deliver native copy/paste events to xterm. This also
    // works when Clipboard API permission is unavailable. Keep Ctrl+C as
    // interrupt when there is no selected text.
    term.attachCustomKeyEventHandler((ev) => {
      if (!(ev.ctrlKey || ev.metaKey) || ev.altKey) return true;
      const key = ev.key.toLowerCase();
      return key !== "v" && !(key === "c" && term.hasSelection());
    });
    termRef.current = term;
    fitRef.current = fit;

    queueMicrotask(() => {
      try {
        const el = termContainer.current;
        if (el && el.clientWidth >= 10 && el.clientHeight >= 10) {
          fit.fit();
        }
      } catch {}
    });

    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (!rect || rect.width < 10 || rect.height < 10) return;
      try {
        fit.fit();
        if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
          wsRef.current.send(
            JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }),
          );
        }
      } catch {}
    });
    ro.observe(termContainer.current);

    return () => {
      ro.disconnect();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (cli.task && connectNonce === 0 && !intentionalCloseRef.current) {
      intentionalCloseRef.current = false;
      setConnectNonce(1);
    }
  }, [cli.task, connectNonce]);

  useEffect(() => {
    if (connectSignal > 0 && wsStatus !== "open" && wsStatus !== "spawning" && wsStatus !== "connecting") {
      intentionalCloseRef.current = false;
      reconnectAttemptsRef.current = 0;
      setConnectNonce((n) => n + 1);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connectSignal]);

  // Refit xterm when switching back to a previously hidden tab so it never renders blank/0x0.
  useEffect(() => {
    if (!visible) return;
    const id = requestAnimationFrame(() => {
      try {
        const el = termContainer.current;
        if (!el || el.clientWidth < 10 || el.clientHeight < 10) return;
        fitRef.current?.fit();
        const term = termRef.current;
        if (term && wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
          wsRef.current.send(
            JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }),
          );
        }
      } catch {}
    });
    return () => cancelAnimationFrame(id);
  }, [visible]);

  // Spawn a runtime if we don't have one yet, then attach WS.
  // NOTE: runtimeId is kept in runtimeIdRef so setting state after spawn does NOT
  // tear down the in-flight effect and drop the WebSocket.
  useEffect(() => {
    if (connectNonce === 0) {
      setWsStatus("closed");
      return;
    }
    if (!spawnAllowed && runtimeIdRef.current == null) {
      setWsStatus("closed");
      return;
    }
    let cancelled = false;
    let respawnedFor404 = false;
    intentionalCloseRef.current = false;

    const ensureRuntimeAndConnect = async () => {
      let rid = runtimeIdRef.current;
      let currentWsUrl = wsUrlRef.current;
      try {
        if (rid == null) {
          setWsStatus("spawning");
          const res = await apiFetch("/runtimes/spawn", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              provider_id: cli.providerId,
              workspace_path: workspace?.path,
              provider_name: cli.name,
              session_id: sessionId ?? undefined,
              cols: termRef.current?.cols ?? 120,
              rows: termRef.current?.rows ?? 30,
            }),
            timeoutMs: 30_000,
          });
          if (!res.ok) {
            const body = await res.text().catch(() => "");
            throw new Error(`spawn failed (${res.status}): ${body}`);
          }
          const data = await res.json();
          rid = data.runtime_id as number;
          currentWsUrl = data.ws_url as string;
          if (cancelled) {
            if (rid != null) {
              void apiFetch(`/runtimes/${rid}`, { method: "DELETE" }).catch(() => {});
            }
            return;
          }
          if (data.shell_label) setShellLabel(data.shell_label as string);
          runtimeIdRef.current = rid;
          wsUrlRef.current = currentWsUrl;
          setRuntimeId(rid);
          onRuntime?.(cli.providerId, rid);
        }
      } catch (e) {
        if (cancelled) return;
        void trackAnalyticsEvent("error_occurred", {
          metadata: { provider: cli.id, error: String(e) },
        });
        termRef.current?.writeln(`\x1b[31m[orch] failed to start terminal: ${e}\x1b[0m`);
        const install = cliInstallForProvider(cli.id);
        if (install) {
          termRef.current?.writeln(`\x1b[33m[orch] install CLI:\x1b[0m ${install.install}`);
          termRef.current?.writeln(`\x1b[33m[orch] verify:\x1b[0m ${install.verify}`);
        }
        setWsStatus("error");
        return;
      }

      if (cancelled || rid == null) return;

      // Always mint a fresh unique WS token before opening the socket.
      let tokenOk = false;
      try {
        const refreshRes = await apiFetch(`/runtimes/${rid}/ws-token`, {
          method: "POST",
          timeoutMs: 10_000,
        });
        if (refreshRes.ok) {
          const refreshed = (await refreshRes.json()) as { ws_url?: string };
          if (refreshed.ws_url) {
            currentWsUrl = refreshed.ws_url;
            tokenOk = true;
            if (!cancelled) wsUrlRef.current = currentWsUrl;
          }
        } else if (refreshRes.status === 404) {
          if (cancelled) return;
          // Stale runtime id (process died/restarted) — clear and respawn cleanly at most once.
          runtimeIdRef.current = undefined;
          wsUrlRef.current = undefined;
          setRuntimeId(undefined);
          onRuntime?.(cli.providerId, undefined);
          if (!respawnedFor404) {
            respawnedFor404 = true;
            void ensureRuntimeAndConnect();
          } else {
            setWsStatus("error");
          }
          return;
        }
      } catch {}

      if (cancelled) return;
      if (!tokenOk && !currentWsUrl) {
        setWsStatus("error");
        return;
      }

      const path = currentWsUrl || `/ws/terminals/${rid}`;
      const url = wsPath(path);
      setWsStatus("connecting");
      const ws = new WebSocket(url);
      wsRef.current = ws;

      ws.onopen = () => {
        if (cancelled) {
          ws.close();
          return;
        }
        // The server accepts the upgrade before checking the runtime. Wait
        // for hello before resetting backoff or dispatching an assigned task.
        requestAnimationFrame(() => {
          try {
            const el = termContainer.current;
            if (el && el.clientWidth >= 10 && el.clientHeight >= 10) {
              fitRef.current?.fit();
            }
            if (termRef.current && ws.readyState === WebSocket.OPEN) {
              ws.send(
                JSON.stringify({
                  type: "resize",
                  cols: termRef.current.cols,
                  rows: termRef.current.rows,
                }),
              );
            }
          } catch {}
        });
        onDataDisposeRef.current?.();
        const disposable = termRef.current?.onData((data) => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "input", data }));
          }
        });
        onDataDisposeRef.current = () => {
          try {
            disposable?.dispose();
          } catch {}
        };
      };

      ws.onmessage = (ev) => {
        if (cancelled || wsRef.current !== ws) return;
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === "hello") {
            reconnectAttemptsRef.current = 0;
            // A fresh hello always precedes a full bounded history replay.
            // Reset xterm before replay so a reconnect cannot duplicate output.
            termRef.current?.reset();
            const ended = msg.status === "exited" || msg.status === "killed";
            setWsStatus(ended ? "closed" : "open");
            termRef.current?.writeln(
              `\r\n\x1b[90m[connected · ${msg.provider_name ?? cli.name} · pid ${msg.pid ?? "?"}]\x1b[0m`,
            );
            // Even exited sessions send their last output before the status frame.
            if (ended) intentionalCloseRef.current = true;
          } else if (msg.type === "division.status") {
            setLastCompleted(msg.status === "failed" ? "failed" : "done");
            window.dispatchEvent(
              new CustomEvent("orch:division-status", {
                detail: { short: msg.short, status: msg.status ?? "done", exit_code: msg.exit_code },
              }),
            );
          } else if (msg.type === "output" || msg.type === "ask.token") {
            const rawText = String(msg.data ?? msg.text ?? "");
            const colored =
              msg.type === "ask.token"
                ? `\x1b[36m${rawText}\x1b[0m`
                : rawText;
            termRef.current?.write(colored);
          } else if (msg.type === "status") {
            if (msg.state === "exited" || msg.state === "killed" || msg.state === "closed") {
              intentionalCloseRef.current = true;
              ws.close(1000);
            }
            termRef.current?.writeln(`\r\n\x1b[33m[status: ${msg.state}]\x1b[0m`);
          } else if (msg.type === "ask.done") {
            termRef.current?.write(`\r\n\x1b[36m[orchestrator ✓]\x1b[0m\r\n`);
          } else if (msg.type === "ask.error") {
            termRef.current?.writeln(`\r\n\x1b[31m[ask error: ${msg.error}]\x1b[0m`);
          } else if (msg.type === "error") {
            termRef.current?.writeln(`\r\n\x1b[31m[error: ${msg.error}]\x1b[0m`);
          }
        } catch {}
      };
      ws.onerror = () => {
        if (!cancelled && wsRef.current === ws) setWsStatus("error");
      };
      ws.onclose = (ev) => {
        if (cancelled || wsRef.current !== ws) return;
        setWsStatus("closed");
        if (ev.code === 4404 || ev.code === 1000) {
          runtimeIdRef.current = undefined;
          wsUrlRef.current = undefined;
          setRuntimeId(undefined);
          onRuntime?.(cli.providerId, undefined);
        }
        if (ev.code === 4404) {
          if (respawnedFor404) {
            setWsStatus("error");
            return;
          }
          respawnedFor404 = true;
        }
        if (intentionalCloseRef.current || ev.code === 1000 || ev.code === 4403) {
          return;
        }
        const maxAttempts = 3;
        if (reconnectAttemptsRef.current < maxAttempts) {
          const delay = Math.pow(2, reconnectAttemptsRef.current) * 800;
          reconnectAttemptsRef.current += 1;
          if (reconnectTimerRef.current) window.clearTimeout(reconnectTimerRef.current);
          reconnectTimerRef.current = window.setTimeout(() => {
            if (!cancelled && !intentionalCloseRef.current) void ensureRuntimeAndConnect();
          }, delay);
        }
      };
    };

    // Skip effects torn down immediately by Strict Mode or a new connection.
    queueMicrotask(() => {
      if (!cancelled) void ensureRuntimeAndConnect();
    });

    return () => {
      cancelled = true;
      onDataDisposeRef.current?.();
      onDataDisposeRef.current = null;
      if (reconnectTimerRef.current) window.clearTimeout(reconnectTimerRef.current);
      try {
        wsRef.current?.close();
      } catch {}
      wsRef.current = null;
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cli.providerId, connectNonce, spawnAllowed]);

  const sendInput = (text: string) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify({ type: "input", data: text }));
    return true;
  };

  const isPowerShellHost = () => {
    const label = shellLabel.toLowerCase();
    return (
      label.includes("powershell") ||
      (label === "terminal" &&
        (window.orchestratorDesktop?.platform === "win32" ||
          navigator.userAgent.toLowerCase().includes("windows")))
    );
  };

  const dispatchAssignedTask = async (force = false) => {
    const task = cli.task?.trim();
    if (!task || dispatching) return;
    if (!force && assignedTaskSentRef.current === task) return;
    const socket = wsRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;

    assignedTaskSentRef.current = task;
    setLastCompleted(null);
    setDispatching(true);
    const isPs = isPowerShellHost();

    try {
      const res = await apiFetch("/orchestrator/build-dispatch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agent_slug: cli.id,
          task,
          session_id: sessionId ?? undefined,
          model: model || undefined,
          mode: runMode,
          shell: isPs ? "powershell" : "posix",
          owns_files: cli.ownsFiles,
          reads_files: cli.readsFiles,
          depends_on: cli.dependsOn,
          runtime_id: runtimeId ?? cli.runtimeId,
          execute: false,
        }),
        timeoutMs: 12_000,
      });

      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(typeof body?.detail === "string" ? body.detail : "Could not prepare task.");
      }
      const payload = await res.json();
      if (socket !== wsRef.current || socket.readyState !== WebSocket.OPEN) return;
      if (typeof payload.command !== "string" || !payload.command.trim()) {
        throw new Error("The task command was empty.");
      }
      termRef.current?.writeln(
        '\r\n\x1b[36m[orch] dispatching to ' + cli.name + ' (' + runMode +
        (model ? ' · ' + model : '') + ')' +
        (payload.brief_path ? ' · brief: ' + payload.brief_path : '') + '\x1b[0m',
      );
      sendInput(payload.command + "\r");
    } catch (err) {
      // Never reconstruct a command locally after a backend rejection.
      if (wsRef.current === socket) {
        assignedTaskSentRef.current = null;
        toast.error(err instanceof Error ? err.message : "Could not dispatch task.");
      }
    } finally {
      setDispatching(false);
    }
  };

  useEffect(() => {
    if (wsStatus === "open" && cli.task) {
      void dispatchAssignedTask(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cli.task, wsStatus]);

  const handleSendButton = () => {
    const v = (cardInputRef.current?.value ?? "").trim();
    if (!v || !sendInput(v + "\r")) return;
    if (cardInputRef.current) cardInputRef.current.value = "";
  };

  const stopTerminal = async (restart: boolean) => {
    intentionalCloseRef.current = true;
    if (reconnectTimerRef.current) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    const rid = runtimeIdRef.current;
    wsRef.current?.close();
    wsRef.current = null;
    setConnectNonce(0);
    setPaused(false);
    if (rid != null) {
      try {
        const res = await apiFetch('/runtimes/' + rid, { method: "DELETE" });
        if (!res.ok && res.status !== 404) throw new Error();
      } catch {
        toast.error("Could not confirm the terminal stopped. Check running processes.");
        return;
      }
    }
    // A different connection may have replaced this one during deletion.
    if (!termRef.current || runtimeIdRef.current !== rid || !intentionalCloseRef.current) return;
    runtimeIdRef.current = undefined;
    wsUrlRef.current = undefined;
    setRuntimeId(undefined);
    onRuntime?.(cli.providerId, undefined);
    if (restart) {
      termRef.current.clear();
      intentionalCloseRef.current = false;
      reconnectAttemptsRef.current = 0;
      setConnectNonce((n) => n + 1);
    }
  };

  const handlePause = async () => {
    const rid = runtimeIdRef.current ?? runtimeId;
    if (rid == null) return;
    try {
      const res = await apiFetch(`/runtimes/${rid}/${paused ? "resume" : "pause"}`, {
        method: "POST",
      });
      if (res.ok) setPaused((p) => !p);
    } catch {}
  };

  const handleFullscreen = () => {
    if (runtimeId == null) return;
    // Open synchronously while the click is active. The new window obtains
    // its own one-time token without putting a credential into browser history.
    const qs = new URLSearchParams({ name: cli.name });
    window.open(
      `/terminal/${runtimeId}?${qs.toString()}`,
      "_blank",
      "noopener,noreferrer,width=1100,height=720",
    );
  };

  const handleApprove = async (approved: boolean) => {
    if (runtimeId == null) return;
    try {
      await apiFetch(`/runtimes/${runtimeId}/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ approved, reason: approved ? "user approved" : "user denied" }),
      });
    } catch {}
  };

  const handleAskOrchestrator = () => {
    const ws = wsRef.current;
    const q = askPrompt.trim();
    if (!ws || ws.readyState !== WebSocket.OPEN || !q) return;
    ws.send(JSON.stringify({ type: "ask", prompt: q, model }));
    termRef.current?.write(`\r\n\x1b[36m[orch] > ${q}\x1b[0m\r\n`);
    setAskPrompt("");
  };

  const statusBadge = useMemo(() => {
    const label =
      wsStatus === "spawning"
        ? "Starting"
        : wsStatus === "connecting"
        ? "Connecting"
        : wsStatus === "open"
        ? paused
          ? "Paused"
          : lastCompleted === "done"
          ? "Done"
          : cli.state === "idle" ? "Shell open" : s.label
        : wsStatus === "error"
        ? "Error"
        : "Shell closed";
    const cls =
      wsStatus === "open" && !paused
        ? lastCompleted === "done"
          ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
          : s.cls
        : wsStatus === "error"
        ? "border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300"
        : "border-zinc-200 bg-zinc-100 text-zinc-500 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-400";
    const dot =
      wsStatus === "open" && !paused
        ? lastCompleted === "done"
          ? "bg-emerald-500"
          : s.dot
        : wsStatus === "error"
        ? "bg-rose-500"
        : "bg-zinc-400";
    return { label, cls, dot };
  }, [wsStatus, paused, lastCompleted, cli.state, s.cls, s.dot, s.label]);

  const modelOptions = cli.models.length > 0 ? cli.models : model ? [model] : [];

  return (
    <div
      className={`console-card group relative flex h-full ${
        compact ? "min-h-[320px]" : "min-h-[430px]"
      } flex-col overflow-hidden rounded-xl border bg-white transition dark:bg-[#111318] ${
        highlighted
          ? "border-violet-300 dark:border-violet-400/30"
          : "border-zinc-200 dark:border-zinc-800/90"
      }`}
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-200 px-3 py-2 dark:border-zinc-800/80">
        <div className="flex min-w-0 items-center gap-2">
          <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-zinc-200 bg-zinc-50 font-mono text-xs font-semibold dark:border-zinc-800 dark:bg-zinc-900">
            <span className={cli.color}>{cli.glyph}</span>
          </div>
          <div className="min-w-0 leading-tight">
            <div className="flex items-center gap-1.5">
              <span className="truncate text-ui font-medium text-zinc-900 dark:text-zinc-100">
                {cli.name}
              </span>
              <span
                className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-2xs ${statusBadge.cls}`}
              >
                <span className={`h-1.5 w-1.5 rounded-full ${statusBadge.dot}`} />
                {statusBadge.label}
              </span>
            </div>
            <div className="truncate font-mono text-2xs text-zinc-500">
              {isSubscription ? (cli.accountPlan || "CLI account") : `$${cli.used.toFixed(2)} / $${cli.cap.toFixed(2)}`}
              {" · "}
              {shellLabel}
            </div>
          </div>
        </div>

        <div className="flex max-w-full flex-wrap items-center gap-1.5">
          {(cli.task || askOpen) && modelOptions.length > 0 && (
            <Dropdown
              value={model}
              options={modelOptions}
              onChange={setModel}
              className="w-[138px]"
            />
          )}

          {/* Permission mode applies only to dispatched tasks. */}
          {cli.task && <div
            className="hidden items-center rounded-md border border-zinc-200 bg-zinc-50 p-0.5 font-mono text-2xs dark:border-zinc-800 dark:bg-zinc-900 sm:flex"
            title="CLI execution permission mode"
          >
            {(
              [
                ["auto", "Auto"],
                ["yolo", "Unrestricted"],
                ["interactive", "Shell"],
              ] as [RunMode, string][]
            ).map(([m, lbl]) => (
              <button
                key={m}
                type="button"
                onClick={() => { if (m !== "yolo" || window.confirm("Allow this CLI to run without its normal approval prompts?")) setRunMode(m); }}
                className={`rounded px-1.5 py-0.5 transition ${
                  runMode === m
                    ? "bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900"
                    : "text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-200"
                }`}
              >
                {lbl}
              </button>
            ))}
          </div>}

          {onReviewAgent && wsStatus === "open" && (
            <button
              type="button"
              onClick={() => onReviewAgent(cli.id)}
              title="Review this agent's output in Chat"
              className="rounded-md border border-zinc-200 p-1 text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-900 dark:border-zinc-800 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
            >
              <MessageSquarePlus className="h-3.5 w-3.5" />
            </button>
          )}

          <button
            type="button"
            disabled={wsStatus !== "open"}
            aria-expanded={askOpen}
            onClick={() => setAskOpen((o) => !o)}
            title="Ask orchestrator inside this terminal"
            className={`rounded-md border p-1 transition ${
              askOpen
                ? "border-zinc-900 bg-zinc-900 text-white dark:border-zinc-100 dark:bg-zinc-100 dark:text-zinc-900"
                : "border-zinc-200 text-zinc-500 hover:bg-zinc-100 dark:border-zinc-800 dark:text-zinc-400 dark:hover:bg-zinc-800"
            }`}
          >
            <MessageSquareText className="h-3.5 w-3.5" />
          </button>

          <div ref={menuRef} className="relative">
            <button
              type="button"
              aria-label="Terminal options"
              aria-expanded={menuOpen}
              disabled={wsStatus !== "open" && runtimeId == null}
              onClick={() => setMenuOpen((o) => !o)}
              className="rounded-md border border-zinc-200 p-1 text-zinc-500 hover:bg-zinc-100 disabled:opacity-40 dark:border-zinc-800 dark:text-zinc-400 dark:hover:bg-zinc-800"
            >
              <MoreHorizontal className="h-3.5 w-3.5" />
            </button>
            {menuOpen && (
              <div className="absolute right-0 top-full z-30 mt-1 w-[220px] overflow-hidden rounded-lg border border-zinc-200 bg-white shadow-lg dark:border-zinc-800 dark:bg-[#14171F]">
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    void handlePause();
                  }}
                  className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-zinc-700 hover:bg-zinc-50 dark:text-zinc-200 dark:hover:bg-zinc-800/70"
                >
                  {paused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
                  <span>{paused ? "Resume process" : "Pause process"}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    void stopTerminal(true);
                  }}
                  className="flex w-full items-center gap-2 border-t border-zinc-200 px-3 py-2 text-left text-xs text-zinc-700 hover:bg-zinc-50 dark:border-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-800/70"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  <span>Restart terminal</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    void handleFullscreen();
                  }}
                  className="flex w-full items-center gap-2 border-t border-zinc-200 px-3 py-2 text-left text-xs text-zinc-700 hover:bg-zinc-50 dark:border-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-800/70"
                >
                  <Maximize2 className="h-3.5 w-3.5" />
                  <span>Pop out window</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    void stopTerminal(false);
                  }}
                  className="flex w-full items-center gap-2 border-t border-zinc-200 px-3 py-2 text-left text-xs text-rose-600 hover:bg-rose-50 dark:border-zinc-800 dark:text-rose-400 dark:hover:bg-rose-500/10"
                >
                  <Power className="h-3.5 w-3.5" />
                  <span>Close terminal</span>
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Assigned task bar */}
      {cli.task && (
        <div className="border-b border-zinc-200 bg-zinc-50 px-3 py-1.5 dark:border-zinc-800/80 dark:bg-[#161922]">
          <div className="flex items-center gap-2 font-mono text-2xs">
            <span className="shrink-0 text-zinc-500">task:</span>
            <span className="min-w-0 flex-1 truncate text-zinc-800 dark:text-zinc-200">
              {cli.task}
            </span>
            {lastCompleted === "done" && (
              <span className="inline-flex shrink-0 items-center gap-1 text-emerald-600 dark:text-emerald-400">
                <CheckCircle2 className="h-3 w-3" /> done
              </span>
            )}
            <button
              type="button"
              onClick={() => void dispatchAssignedTask(true)}
              disabled={wsStatus !== "open" || dispatching}
              className="inline-flex shrink-0 items-center gap-1 rounded border border-zinc-300 bg-white px-2 py-0.5 text-2xs font-medium text-zinc-800 transition hover:bg-zinc-100 disabled:opacity-45 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
              title="Run task with shared context brief"
            >
              <Send className="h-2.5 w-2.5" />
              {dispatching ? "Sending…" : "Run"}
            </button>
          </div>
          {cli.ownsFiles && cli.ownsFiles.length > 0 && (
            <div className="mt-1 flex flex-wrap items-center gap-1 font-mono text-2xs text-zinc-500">
              <span>owns:</span>
              {cli.ownsFiles.slice(0, 4).map((f) => (
                <span
                  key={f}
                  className="rounded border border-zinc-200 bg-white px-1 py-0.2 text-zinc-700 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300"
                >
                  {f}
                </span>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Compact spend bar ONLY for API-key providers */}
      {!isSubscription && (
        <div className="border-b border-zinc-200/70 px-3 py-1.5 dark:border-zinc-800/60">
          <div className="flex items-center justify-between font-mono text-2xs tabular-nums text-zinc-500">
            <span>API spend</span>
            <span className={overBudget ? "text-rose-500" : "text-zinc-700 dark:text-zinc-300"}>
              ${cli.used.toFixed(2)} / ${cli.cap.toFixed(2)}
            </span>
          </div>
          <div className="mt-1 h-1 overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-800">
            <div
              className="h-full transition-all"
              style={{
                width: `${pct}%`,
                background: overBudget ? "#f43f5e" : "#10b981",
              }}
            />
          </div>
        </div>
      )}

      {/* Terminal surface */}
      <div className="flex flex-1 flex-col overflow-hidden bg-[#0B0D11]">
        <div className="relative min-h-0 flex-1">
          {wsStatus !== "open" && (
            <div className="console-rest">
              <TerminalIcon aria-hidden="true" size={23} />
              <strong role="status">{!spawnAllowed ? "Terminal limit reached"
                : wsStatus === "error" ? "Connection failed"
                : wsStatus === "spawning" || wsStatus === "connecting" ? "Opening shell…"
                : connectNonce ? "Shell disconnected" : "Local terminal"}</strong>
              <p>{!spawnAllowed ? "Close another terminal or change the parallel limit in Settings."
                : cli.task ? "Connecting will run the assigned task with its project brief."
                : "Use the shell for manual commands. Agent work appears in Chat and Monitor."}</p>
              {spawnAllowed && (wsStatus === "closed" || wsStatus === "error") && (
                <button type="button" onClick={() => {
                  intentionalCloseRef.current = false;
                  reconnectAttemptsRef.current = 0;
                  setConnectNonce(n => n + 1);
                }}>
                  {connectNonce ? "Reconnect" : "Open shell"}
                </button>
              )}
            </div>
          )}
          <div ref={termContainer} className="h-full px-3 py-2" />
        </div>

        {askOpen && (
          <div className="border-t border-zinc-800 bg-[#12151C] px-2.5 py-2">
            <div className="flex items-center gap-1.5">
              <input
                value={askPrompt}
                onChange={(e) => setAskPrompt(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    handleAskOrchestrator();
                  }
                }}
                placeholder="Ask the orchestrator about this terminal…"
                className="flex-1 rounded border border-zinc-800 bg-black/50 px-2 py-1 font-mono text-xs text-zinc-100 outline-none placeholder:text-zinc-500 focus:border-zinc-600"
              />
              <button
                type="button"
                onClick={handleAskOrchestrator}
                className="rounded bg-zinc-100 px-2.5 py-1 font-mono text-xs font-medium text-zinc-900 hover:bg-white"
              >
                Ask
              </button>
            </div>
          </div>
        )}

        <div hidden={wsStatus !== "open"} className="console-input">
          <span className="font-mono text-xs text-zinc-500">$</span>
          <input
            ref={cardInputRef}
            aria-label={"Command for " + cli.name}
            placeholder="Enter a shell command…"
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                handleSendButton();
              }
            }}
            className="min-w-0 flex-1 bg-transparent font-mono text-ui text-zinc-200 outline-none placeholder:text-zinc-400"
          />
          <button
            type="button"
            onClick={handleSendButton}
            disabled={wsStatus !== "open"}
            aria-label={`Send command to ${cli.name}`}
            className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-40"
          >
            <Send className="h-3 w-3" />
          </button>
        </div>
      </div>

      {cli.state === "permission" && cli.pendingCmd && (
        <div className="border-t border-amber-500/30 bg-amber-500/10 px-3 py-2">
          <div className="flex items-center gap-1.5 text-xs font-medium text-amber-700 dark:text-amber-200">
            <ShieldAlert className="h-3.5 w-3.5" />
            Approval required
          </div>
          <pre className="mt-1 rounded border border-amber-500/20 bg-black/40 px-2 py-1 font-mono text-2xs text-amber-100">
            {cli.pendingCmd}
          </pre>
          <div className="mt-2 flex items-center justify-end gap-1.5">
            <button
              type="button"
              onClick={() => void handleApprove(false)}
              className="rounded border border-zinc-700 px-2 py-1 text-2xs text-zinc-300 hover:bg-zinc-800"
            >
              Deny
            </button>
            <button
              type="button"
              onClick={() => void handleApprove(true)}
              className="rounded bg-emerald-600 px-2 py-1 text-2xs text-white hover:bg-emerald-500"
            >
              Approve
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
