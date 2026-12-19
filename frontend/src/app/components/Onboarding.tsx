import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  Download,
  ExternalLink,
  Folder,
  FolderOpen,
  KeyRound,
  Loader2,
  Moon,
  RefreshCw,
  Sun,
  Terminal as TerminalIcon,
  X,
} from "lucide-react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";

import { useStore } from "./store";
import { useTheme } from "./theme";
import { OrchestratorLogo } from "./OrchestratorLogo";
import { fieldClass } from "./ui/field";
import { FolderPickerModal } from "./FolderPickerModal";
import { apiFetch, isAbortError, readSseJsonStream, wsPath } from "../lib/api";
import { parseApiError } from "../lib/apiErrors";

type CliAuthItem = {
  id: string;
  installer_slug: string;
  name: string;
  plan_label: string;
  specialty: string;
  login_command: string;
  auth_hint: string;
  installed: boolean;
  version: string | null;
  logged_in: boolean;
  auth_method: string | null;
  auth_detail: string;
  account: string | null;
  profile: string;
};

type SavedProfile = { slug: string; profile: string; label: string };

export type ActiveLoginTerm = {
  profile?: string;
  previousAccount?: string;
  slug: string;
  name: string;
  runtimeId: number;
  wsUrl: string;
  authHint: string;
};

const STEPS = [
  { id: 0, label: "Accounts" },
  { id: 1, label: "Project folder" },
  { id: 2, label: "Launch" },
] as const;

const ACCOUNT_NAMES: Record<string, string> = {
  claude: "Claude", codex: "ChatGPT", gemini: "Google",
};

const CLI_NAMES: Record<string, string> = {
  claude: "Claude Code", codex: "Codex", gemini: "Antigravity",
};

const BRAIN_CHOICES = [
  { id: "auto", label: "Automatic", desc: "Uses an eligible connected account." },
  { id: "claude-cli", label: "Claude Code", desc: "Use Claude Code as your preferred planner." },
  { id: "gemini-cli", label: "Antigravity", desc: "Use your signed-in Google account." },
  { id: "codex-cli", label: "Codex CLI", desc: "Use your signed-in ChatGPT account." },
] as const;

export function InlineLoginTerminal({
  session,
  onClose,
  onVerified,
  onRetry,
  verification,
  checking,
}: {
  session: ActiveLoginTerm;
  onClose: () => void;
  onVerified: () => void;
  onRetry?: () => void;
  verification: string;
  checking: boolean;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [connected, setConnected] = useState(false);
  const [ended, setEnded] = useState(false);

  useEffect(() => {
    if (!containerRef.current) return;
    const term = new Terminal({
      cursorBlink: true,
      fontFamily: '"JetBrains Mono", "Cascadia Mono", Menlo, Consolas, monospace',
      fontSize: 11.5,
      lineHeight: 1.28,
      rows: 11,
      theme: {
        background: "#0B0D11",
        foreground: "#E4E4E7",
        cursor: "#E4E4E7",
      },
      allowProposedApi: true,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(containerRef.current);
    queueMicrotask(() => {
      try {
        fit.fit();
      } catch {}
    });

    const ws = new WebSocket(wsPath(session.wsUrl));

    const sendResize = () => {
      try {
        fit.fit();
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
        }
      } catch {}
    };

    const resizeObserver =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => sendResize())
        : null;
    if (resizeObserver && containerRef.current) {
      resizeObserver.observe(containerRef.current);
    }

    let disposable: { dispose: () => void } | undefined;
    ws.onopen = () => {
      setConnected(true);
      sendResize();
      disposable = term.onData((data) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "input", data }));
        }
      });
    };
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === "output" && msg.data) term.write(msg.data);
      } catch {}
    };
    ws.onclose = () => {
      setConnected(false);
      setEnded(true);
    };

    return () => {
      resizeObserver?.disconnect();
      try {
        disposable?.dispose();
      } catch {}
      try {
        ws.onclose = null;
        ws.close();
      } catch {}
      term.dispose();
      void apiFetch(`/runtimes/${session.runtimeId}`, { method: "DELETE" }).catch(() => {});
    };
  }, [session.runtimeId, session.wsUrl]);

  return (
    <div className="mt-3 overflow-hidden rounded-lg border border-zinc-200 bg-[#0B0D11] dark:border-zinc-700">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 bg-[#12151C] px-3 py-1.5">
        <div className="flex items-center gap-2 font-mono text-2xs text-zinc-300">
          <TerminalIcon className="h-3 w-3 text-emerald-400" />
          <span>{session.name} sign-in</span>
          <span className="text-zinc-400">· {connected ? "open" : ended ? "closed" : "opening…"}</span>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={onVerified}
            disabled={checking}
            className="rounded bg-emerald-600 px-2 py-0.5 font-mono text-2xs font-medium text-white hover:bg-emerald-500"
          >
            {checking ? "Checking…" : "Check sign-in"}
          </button>
          {onRetry && <button type="button" onClick={onRetry} disabled={checking}
            className="rounded border border-zinc-600 px-2 py-1 text-xs text-zinc-200 hover:bg-zinc-800 disabled:opacity-50">
            Restart sign-in
          </button>}
          <button
            type="button"
            onClick={onClose}
            className="rounded p-0.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
            aria-label="Cancel sign-in"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
      <div className="px-3 py-2 text-xs leading-relaxed text-zinc-300">
        {session.authHint} Return here after signing in. If the browser did not open or the page expired, restart sign-in.
        {verification && <p role="status" className="mt-1 text-amber-300">{verification}</p>}
      </div>
      <div ref={containerRef} className="h-[200px] px-2 pb-2" />
    </div>
  );
}

export function Onboarding({ onDone }: { onDone: () => void }) {
  const { workspace, setWorkspace, setProviders, setOrchestrator, orchestrator, setOnboarded } =
    useStore();
  const { theme, toggle } = useTheme();

  const [step, setStep] = useState(0);
  const [folderPath, setFolderPath] = useState(workspace?.path || "");
  const [folderValid, setFolderValid] = useState<{
    checked: boolean;
    exists: boolean;
    isGit?: boolean;
    branch?: string;
    error?: string;
  }>({ checked: false, exists: false });
  const [recentFolders, setRecentFolders] = useState<string[]>([]);

  const [cliItems, setCliItems] = useState<CliAuthItem[]>([]);
  const [loadingAuth, setLoadingAuth] = useState(true);
  const [authError, setAuthError] = useState("");
  const [included, setIncluded] = useState<string[]>([]);
  const userTouchedSelection = useRef(false);
  const [browseOpen, setBrowseOpen] = useState(false);
  const [profiles, setProfiles] = useState<SavedProfile[]>([]);
  const [changingProfile, setChangingProfile] = useState(false);
  const selected = cliItems.filter((item) => item.logged_in && included.includes(item.id)).map((item) => item.id);
  const authRequest = useRef(0);
  const folderRequest = useRef(0);
  const [validatingFolder, setValidatingFolder] = useState(false);
  const [installError, setInstallError] = useState("");
  const [installingSlug, setInstallingSlug] = useState<string | null>(null);
  const [installMsg, setInstallMsg] = useState("");
  const [loginTerm, setLoginTerm] = useState<ActiveLoginTerm | null>(null);
  const activeLogin = useRef<ActiveLoginTerm | null>(null);
  const pendingCheck = useRef<object | null>(null);
  const [checkingLogin, setCheckingLogin] = useState(false);
  const [loginFeedback, setLoginFeedback] = useState("");
  const [startingLogin, setStartingLogin] = useState<string | null>(null);

  const [showApiKeys, setShowApiKeys] = useState(false);
  const [apiKeys, setApiKeys] = useState<Record<string, string>>({
    grok: "",
    "gemini-api": "",
    "deepseek-api": "",
  });

  const [preferredPlanner, setPreferredPlanner] = useState<string>(orchestrator.model || "auto");
  const availablePlanners = BRAIN_CHOICES.filter(
    (planner) => planner.id === "auto" || selected.includes(planner.id.replace(/-cli$/, "")),
  );
  const brainChoice = availablePlanners.some((planner) => planner.id === preferredPlanner)
    ? preferredPlanner
    : "auto";
  const [saving, setSaving] = useState(false);
  const [finishError, setFinishError] = useState<string | null>(null);
  const accountSetupBusy = Boolean(installingSlug || startingLogin || loginTerm || changingProfile);

  useEffect(() => {
    try {
      const raw = localStorage.getItem("orch.recent_workspaces");
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) setRecentFolders(parsed.filter((item) => typeof item === "string" && item.trim()));
      }
    } catch {}
  }, []);

  // Pre-fill previously configured project workspace ONCE on mount, never overriding user edits.
  useEffect(() => {
    if (folderPath) return;
    let ignore = false;
    void apiFetch("/workspace/git")
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data?.workspace_path && !data?.is_app_dir && !ignore && folderRequest.current === 0) {
          setFolderPath(data.workspace_path);
        }
      })
      .catch(() => {});
    return () => { ignore = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const fetchCliAuthStatus = useCallback(async (fresh = false) => {
    const request = ++authRequest.current;
    setLoadingAuth(true);
    setAuthError("");
    try {
      const res = await apiFetch("/onboarding/cli-auth-status" + (fresh ? "?fresh=true" : ""), { timeoutMs: 50_000 });
      if (!res.ok) throw new Error("Account checks unavailable");
      const data = (await res.json()) as { clis?: CliAuthItem[]; profiles?: SavedProfile[] };
      const list = (data.clis ?? []).filter((item) => ["claude", "gemini", "codex"].includes(item.id));
      if (request === authRequest.current) {
        setCliItems(list);
        setProfiles(data.profiles ?? []);
        setInstallError("");
        // Auto-select every CLI already signed in on this PC unless the user manually edited selection.
        if (!userTouchedSelection.current) {
          const loggedInIds = list.filter((item) => item.logged_in).map((item) => item.id);
          if (loggedInIds.length > 0) {
            setIncluded((prev) => Array.from(new Set([...prev, ...loggedInIds])));
          }
        }
      }
      return list;
    } catch {
      if (request === authRequest.current) setAuthError("Account checks are unavailable. Try Refresh.");
      return [];
    } finally {
      if (request === authRequest.current) setLoadingAuth(false);
    }
  }, []);

  useEffect(() => {
    void fetchCliAuthStatus();
  }, [fetchCliAuthStatus]);

  const validateFolder = async (pathToCheck: string) => {
    const request = ++folderRequest.current;
    const trimmed = pathToCheck.trim();
    if (!trimmed) {
      setFolderValid({ checked: false, exists: false });
      setValidatingFolder(false);
      return false;
    }
    setValidatingFolder(true);
    try {
      const res = await apiFetch(
        `/workspace/validate-path?path=${encodeURIComponent(trimmed)}&require_existing=true`,
        { timeoutMs: 10_000 },
      );
      if (res.ok) {
        const d = await res.json();
        if (request !== folderRequest.current) return false;
        const exists = Boolean(d.valid ?? d.exists);
        setFolderValid({
          checked: true,
          exists,
          isGit: Boolean(d.is_git_repo),
          branch: d.branch,
          error: exists ? undefined : d.error || "Folder not found — check the path",
        });
        return exists;
      }
      const errDetail = await parseApiError(res);
      if (request === folderRequest.current) {
        setFolderValid({
          checked: true,
          exists: false,
          error: errDetail || "Could not verify folder.",
        });
      }
    } catch {
      if (request === folderRequest.current) {
        setFolderValid({
          checked: true,
          exists: false,
          error: "Local engine offline — start the backend and try again.",
        });
      }
    } finally {
      if (request === folderRequest.current) setValidatingFolder(false);
    }
    return false;
  };

  // Validate on submission. A blur response can move the button before click.
  const reviewFolder = async () => {
    if (await validateFolder(folderPath)) setStep(2);
  };

  const pickFolder = async () => {
    const selectWorkspaceFolder = window.electronAPI?.selectWorkspaceFolder;
    if (selectWorkspaceFolder) {
      try {
        const picked = await selectWorkspaceFolder();
        if (picked) {
          setFolderPath(picked);
          void validateFolder(picked);
        }
      } catch {
        setBrowseOpen(true);
      }
      return;
    }
    setBrowseOpen(true);
  };

  const toggleSelect = (id: string) => {
    userTouchedSelection.current = true;
    setIncluded((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  };

  const handleInstallCli = async (item: CliAuthItem) => {
    if (installingSlug) return;
    setInstallError("");
    setInstallingSlug(item.id);
    setInstallMsg(`Installing ${item.name}…`);
    try {
      const res = await apiFetch(`/installer/install/${item.installer_slug}`, {
        method: "POST",
        timeoutMs: 180_000,
      });
      if (!res.ok) {
        setInstallError("Setup could not start. Check the local engine and try again.");
        return;
      }
      let completed = false;
      let failure = "";
      await readSseJsonStream(res, (ev) => {
        if (typeof ev.message === "string" && ev.message) setInstallMsg(ev.message);
        if (ev.status === "error" && !failure) failure = String(ev.message || "Installation failed.");
        if (ev.slug === item.installer_slug && (ev.status === "done" || ev.status === "already_installed")) completed = true;
      });
      const detected = (await fetchCliAuthStatus(true)).find((account) => account.id === item.id && account.installed);
      if (completed && detected && !failure) {
        if (!detected.logged_in) await handleStartLogin(detected);
        else toast.success("Signed in on this PC. Select the account to use it in this project.");
      } else {
        setInstallError(failure || "The CLI could not be verified. Click Refresh or try installing again.");
      }
    } catch (err) {
      setInstallError("Setup was interrupted. Check your network, then click Refresh before retrying.");
    } finally {
      setInstallingSlug(null);
      setInstallMsg("");
    }
  };

  const handleStartLogin = async (item: CliAuthItem, profile?: string, switchGoogle = false) => {
    if (startingLogin || activeLogin.current) return;
    setInstallError("");
    setStartingLogin(item.id);
    try {
      const res = await apiFetch("/onboarding/cli-login/" + item.id +
        (profile ? "?profile=" + encodeURIComponent(profile) : ""), {
        method: "POST",
        timeoutMs: 20_000,
      });
      if (!res.ok) {
        toast.error(await parseApiError(res));
        return;
      }
      const data = await res.json();
      const session = {
        slug: item.id,
        profile,
        previousAccount: switchGoogle ? item.account || "" : undefined,
        name: data.name || item.name,
        runtimeId: data.runtime_id,
        wsUrl: data.ws_url,
        authHint: data.auth_hint || item.auth_hint,
      };
      activeLogin.current = session;
      setLoginFeedback("");
      setLoginTerm(session);
    } catch (err) {
      toast.error(`Sign-in error: ${err}`);
    } finally {
      setStartingLogin(null);
    }
  };

  const chooseProfile = async (item: CliAuthItem, choice: string) => {
    if (!choice || accountSetupBusy) return;
    setChangingProfile(true);
    try {
      let profile = choice;
      if (choice === "new") {
        const label = "Account " + (profiles.filter((p) => p.slug === item.id).length + 1);
        const res = await apiFetch("/onboarding/accounts/" + item.id, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ label }),
        });
        if (!res.ok) throw new Error(await parseApiError(res));
        profile = (await res.json()).profile;
        setProfiles((saved) => [...saved, { slug: item.id, profile, label }]);
      } else {
        const path = "/onboarding/accounts/" + item.id + "/" + encodeURIComponent(profile) + "/verify";
        const res = await apiFetch(path, { method: "POST", timeoutMs: 25_000 });
        if (!res.ok) throw new Error(await parseApiError(res));
        if ((await res.json()).account) {
          const activation = await apiFetch(path + "?activate=true", { method: "POST", timeoutMs: 25_000 });
          if (!activation.ok) throw new Error(await parseApiError(activation));
          await fetchCliAuthStatus(true);
          setIncluded((ids) => ids.includes(item.id) ? ids : [...ids, item.id]);
          return;
        }
      }
      await handleStartLogin(item, profile);
    } catch (err) {
      toast.error(String(err));
    } finally {
      setChangingProfile(false);
    }
  };

  const closeLogin = useCallback(async (session: ActiveLoginTerm) => {
    if (activeLogin.current?.runtimeId !== session.runtimeId) return;
    activeLogin.current = null;
    pendingCheck.current = null;
    setLoginTerm(null);
    setCheckingLogin(false);
    await apiFetch(`/runtimes/${session.runtimeId}`, { method: "DELETE" }).catch(() => {});
  }, []);

  const verifyLogin = useCallback(async (session: ActiveLoginTerm, manual = false) => {
    if (activeLogin.current?.runtimeId !== session.runtimeId || pendingCheck.current) return;
    const check = {};
    pendingCheck.current = check;
    if (manual) setCheckingLogin(true);
    try {
      if (session.previousAccount === "" && !manual) return;
      if (session.profile) {
        const verification = await apiFetch("/onboarding/accounts/" + session.slug + "/" +
          encodeURIComponent(session.profile) + "/verify?activate=true", { method: "POST", timeoutMs: 25_000 });
        if (!verification.ok) {
          if (manual) setLoginFeedback(await parseApiError(verification));
          return;
        }
      }
      const res = await apiFetch(`/onboarding/cli-auth-status?provider=${session.slug}&fresh=true`, { timeoutMs: 45_000 });
      if (!res.ok) throw new Error("Account check unavailable");
      const data = (await res.json()) as { clis: CliAuthItem[] };
      const account = data.clis[0];
      if (activeLogin.current?.runtimeId !== session.runtimeId) return;
      const googleDidNotChange = Boolean(session.previousAccount && session.previousAccount === account?.account);
      if (account?.logged_in && !googleDidNotChange) {
        setCliItems((items) => items.map((item) => item.id === session.slug ? { ...item, ...account } : item));
        setIncluded((ids) => ids.includes(session.slug) ? ids : [...ids, session.slug]);
        closeLogin(session);
        toast.success(`${ACCOUNT_NAMES[session.slug]} connected.`);
      } else if (manual) {
        setLoginFeedback(googleDidNotChange
          ? "Antigravity still reports the previous Google account. Choose a different account in your browser."
          : "Finish in your browser. If the page closed or expired, choose Restart sign-in.");
      }
    } catch {
      if (manual && activeLogin.current?.runtimeId === session.runtimeId) {
        setLoginFeedback("Could not verify the connection yet. Check again when the local engine is ready.");
      }
    } finally {
      if (pendingCheck.current === check) {
        pendingCheck.current = null;
        setCheckingLogin(false);
      }
    }
  }, [closeLogin]);

  useEffect(() => {
    if (!loginTerm) return;
    const timer = window.setInterval(() => void verifyLogin(loginTerm), 4000);
    const onFocus = () => void verifyLogin(loginTerm);
    window.addEventListener("focus", onFocus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [loginTerm, verifyLogin]);

  const finish = async () => {
    if (saving) return;
    setFinishError(null);
    const trimmed = folderPath.trim();
    if (!trimmed) {
      setFinishError("Choose a project folder first.");
      setStep(1);
      return;
    }

    setSaving(true);
    const workspaceName = trimmed.split(/[/\\]/).filter(Boolean).pop() || "workspace";

    try {
      const cli_configs: Record<string, any> = {};
      for (const id of selected) {
        const item = cliItems.find((c) => c.id === id);
        cli_configs[id] = {
          method: item?.auth_method === "api_key" ? "api_key" : "account",
          accountPlan: item?.plan_label,
        };
      }
      for (const [k, v] of Object.entries(apiKeys)) {
        if (v.trim()) {
          cli_configs[k] = { method: "api_key", secret: v.trim() };
        }
      }

      const res = await apiFetch("/onboarding/complete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        timeoutMs: 15_000,
        body: JSON.stringify({
          workspace: { path: trimmed, name: workspaceName },
          selected,
          cli_configs,
          preferred_planner: brainChoice,
        }),
      });

      if (!res.ok) {
        setFinishError(await parseApiError(res));
        return;
      }

      setWorkspace({ path: trimmed, name: workspaceName });
      setOrchestrator((prev) => ({ ...prev, model: brainChoice }));
      const onboardingCliIds = new Set(["claude", "gemini", "codex"]);
      const optionalApiIds = new Set(["grok", "gemini-api", "deepseek-api"]);
      setProviders((prev) =>
        prev.map((p) => {
          const hasEnteredKey = optionalApiIds.has(p.id) && Boolean(apiKeys[p.id]?.trim());
          return {
            ...p,
            enabled: onboardingCliIds.has(p.id)
              ? selected.includes(p.id)
              : optionalApiIds.has(p.id)
              ? hasEnteredKey || p.enabled
              : p.enabled,
            configured: onboardingCliIds.has(p.id)
              ? selected.includes(p.id)
                ? Boolean(cliItems.find((c) => c.id === p.id)?.logged_in)
                : p.configured
              : hasEnteredKey
              ? true
              : p.configured,
          };
        }),
      );
      try {
        const raw = localStorage.getItem("orch.recent_workspaces");
        const list = raw ? JSON.parse(raw) : [];
        const nextList = [trimmed, ...list.filter((x: string) => x !== trimmed)].slice(0, 5);
        localStorage.setItem("orch.recent_workspaces", JSON.stringify(nextList));
      } catch {}

      setOnboarded(true);
      onDone();
    } catch (err) {
      setFinishError(
        isAbortError(err)
          ? "Setup timed out. Make sure the backend is running."
          : "Could not reach the local engine. Retry when it reconnects.",
      );
    } finally {
      setSaving(false);
    }
  };

  // Note: Active sign-in terminal already polls & refreshes on window focus (lines 525-534).
  // Avoid triggering a heavy ?fresh=true probe on every unrelated window alt-tab.

  return (
    <div className="flex h-full w-full flex-col overflow-y-auto bg-[#f8f7fc] px-4 py-7 dark:bg-[#101119] sm:px-8">
      <div className="mx-auto flex w-full max-w-2xl flex-1 flex-col justify-center">
        {/* Top bar */}
        <div className="mb-6 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <OrchestratorLogo size={28} />
            <div>
              <div className="text-sm font-semibold tracking-tight text-fg">
                Orchestrator
              </div>
              <div className="text-xs text-fg-subtle">
                Quick setup · 3 steps
              </div>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={toggle}
              className="rounded-md border border-zinc-200 bg-white p-1.5 text-zinc-600 hover:bg-zinc-100 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300"
              title="Toggle theme"
            >
              {theme === "dark" ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
            </button>
          </div>
        </div>

        {/* Clean 3-step indicator */}
        <nav aria-label="Setup progress" className="mb-4 grid grid-cols-3 gap-2 border-b border-line">
          {STEPS.map((s) => {
            const done = step > s.id;
            const current = step === s.id;
            return (
              <button
                key={s.id}
                type="button"
                onClick={() => setStep(s.id)}
                disabled={s.id > step || accountSetupBusy || saving}
                aria-current={current ? "step" : undefined}
                className={`flex items-center gap-2 border-b-2 px-2 py-3 text-left text-xs transition ${
                  current
                    ? "border-violet-600 font-semibold text-violet-800 dark:border-violet-400 dark:text-violet-200"
                    : done
                    ? "border-transparent text-fg-muted"
                    : "border-transparent text-fg-subtle dark:text-zinc-400"
                }`}
              >
                <span
                  className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-2xs font-semibold tabular-nums ${
                    done
                      ? "bg-emerald-500 text-white"
                      : current
                      ? "bg-violet-700 text-white dark:bg-violet-300 dark:text-[#221738]"
                      : "border border-zinc-300 dark:border-zinc-700"
                  }`}
                >
                  {done ? <Check className="h-3 w-3" /> : s.id + 1}
                </span>
                <span className="truncate">{s.label}</span>
              </button>
            );
          })}
        </nav>

        {/* Main Card */}
        <div className="rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-[#191a25] sm:p-6">
          {step === 1 && (
            <div>
              <h2 className="text-lg font-semibold tracking-tight text-fg">
                Choose your project folder
              </h2>
              <p className="mt-1 text-ui text-fg-subtle dark:text-zinc-400">
                Select Browse and choose a project folder. For your first task, use a copy or create an empty folder. Keep personal files and passwords outside it.
              </p>

              <div className="mt-5 space-y-3">
                <div className="flex gap-2">
                  <div className="focus-ring-within flex flex-1 items-center gap-2 rounded-lg border border-line-strong bg-surface-sunken px-3">
                    <Folder className="h-4 w-4 shrink-0 text-fg-subtle" />
                    <input
                      value={folderPath}
                      onChange={(e) => {
                        folderRequest.current++;
                        setValidatingFolder(false);
                        setFolderPath(e.target.value);
                        setFolderValid({ checked: false, exists: false });
                      }}
                      onKeyDown={(event) => {
                        if (event.key !== "Enter" || event.nativeEvent.isComposing || event.repeat) return;
                        event.preventDefault();
                        void reviewFolder();
                      }}
                      aria-label="Workspace folder"
                      placeholder="Path to your project folder"
                      className="w-full bg-transparent py-2.5 font-mono text-ui text-fg outline-none placeholder:font-sans placeholder:text-fg-subtle"
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => void pickFolder()}
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3.5 py-2 text-xs font-medium text-zinc-800 hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
                  >
                    <FolderOpen className="h-3.5 w-3.5" />
                    Browse
                  </button>
                </div>

                {folderValid.checked && (
                  <div
                    role={folderValid.exists ? "status" : "alert"}
                    className={`flex items-center gap-2 rounded-md border px-3 py-1.5 font-mono text-xs ${
                      folderValid.exists
                        ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                        : "border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300"
                    }`}
                  >
                    {folderValid.exists ? (
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                    ) : (
                      <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                    )}
                    {folderValid.exists
                      ? folderValid.isGit
                        ? `Valid Git repository · branch ${folderValid.branch || "main"}`
                        : "Folder ready"
                      : folderValid.error || "Folder not found — check the path"}
                  </div>
                )}

                {recentFolders.length > 0 && (
                  <div className="pt-1">
                    <div className="mb-1.5 text-2xs font-semibold uppercase tracking-wider text-fg-subtle">
                      Recent folders
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {recentFolders.map((rf) => (
                        <button
                          key={rf}
                          type="button"
                          onClick={() => {
                            setFolderPath(rf);
                            void validateFolder(rf);
                          }}
                          className="rounded-md border border-zinc-200 bg-zinc-50 px-2.5 py-1 font-mono text-xs text-zinc-700 hover:bg-zinc-100 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800"
                        >
                          {rf}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              <div className="mt-6 flex items-center justify-between border-t border-zinc-200 pt-4 dark:border-zinc-800">
                <button type="button" onClick={() => { folderRequest.current++; setValidatingFolder(false); setStep(0); }} className="inline-flex items-center gap-1.5 text-ui text-fg-muted">
                  <ArrowLeft className="h-3.5 w-3.5" /> Accounts
                </button>
                <button
                  type="button"
                  disabled={!folderPath.trim() || validatingFolder}
                  onClick={reviewFolder}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-900 px-4 py-2 text-ui font-medium text-white hover:bg-zinc-800 disabled:opacity-40 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
                >
                  {validatingFolder ? "Checking folder…" : "Review setup"}
                  <ArrowRight className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          )}

          {step === 0 && (
            <div>
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h2 className="text-lg font-semibold tracking-tight text-fg">
                    Start with one account
                  </h2>
                  <p className="mt-1 text-ui text-fg-subtle dark:text-zinc-400">
                    Choose which accounts to use in this project. Accounts already signed in on this PC are listed below.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => void fetchCliAuthStatus(true)}
                  disabled={loadingAuth || accountSetupBusy}
                  className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-line bg-surface-raised px-2.5 text-xs font-medium text-fg-muted hover:bg-surface-hover hover:text-fg disabled:opacity-50"
                >
                  <RefreshCw className={`size-3.5 ${loadingAuth ? "motion-safe:animate-spin" : ""}`} />
                  Refresh
                </button>
              </div>

              {installError && <p role="alert" className="mt-3 text-sm text-amber-700 dark:text-amber-200">{installError}</p>}
              {authError && <p role="status" className="mt-3 text-sm text-amber-700 dark:text-amber-200">{authError}</p>}
              <div aria-busy={loadingAuth} className="mt-4 divide-y divide-zinc-200 border-y border-zinc-200 dark:divide-zinc-800 dark:border-zinc-800">
                {loadingAuth && cliItems.length === 0 ? (
                  <div role="status" className="flex items-center justify-center gap-2 py-10 text-xs text-fg-subtle">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    Looking for accounts already signed in…
                  </div>
                ) : cliItems.length === 0 ? (
                  <p className="py-4 text-sm text-fg-subtle">Account status is unavailable. Use Refresh to retry.</p>
                ) : (
                  cliItems.map((item) => {
                    const isChecked = selected.includes(item.id);
                    const isInstalling = installingSlug === item.id;
                    const isSigningIn = loginTerm?.slug === item.id;

                    return (
                      <div
                        key={item.id}
                        className="py-3.5"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <label className="flex cursor-pointer items-center gap-3">
                            <input
                              type="checkbox"
                              aria-label={`Use ${ACCOUNT_NAMES[item.id]} in this workspace`}
                              checked={isChecked}
                              disabled={!item.logged_in}
                              onChange={() => toggleSelect(item.id)}
                              className="h-4 w-4 rounded border-zinc-300 accent-zinc-900 dark:accent-zinc-100"
                            />
                            <div>
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="text-ui font-medium text-fg">
                                  {ACCOUNT_NAMES[item.id]} · {CLI_NAMES[item.id] ?? item.name}
                                </span>
                              </div>
                              <div className="mt-0.5 text-xs text-fg-subtle">
                                {item.logged_in
                                  ? item.account ||
                                    (item.id === "codex"
                                      ? "Signed in via ChatGPT subscription"
                                      : "Signed in on this PC")
                                  : item.installed
                                  ? "Ready for browser sign-in"
                                  : item.id === "gemini"
                                  ? "Requires the Google installer"
                                  : "Installs the local helper, then opens sign-in"}
                              </div>
                            </div>
                          </label>

                          <div className="flex items-center gap-2">
                            {!item.installed && item.id === "gemini" ? (
                              <a
                                href="https://antigravity.google/docs/cli/tutorial/"
                                target="_blank"
                                rel="noreferrer"
                                onClick={() => setAuthError("After installing Antigravity, return here and click Refresh.")}
                                className="inline-flex items-center gap-1.5 rounded-md border border-zinc-300 px-2.5 py-1 text-xs font-medium dark:border-zinc-700"
                              >
                                <ExternalLink className="h-3 w-3" />
                                Install Antigravity CLI
                              </a>
                            ) : !item.installed ? (
                              <button
                                type="button"
                                disabled={accountSetupBusy}
                                onClick={() => void handleInstallCli(item)}
                                className="inline-flex items-center gap-1.5 rounded-md border border-zinc-300 bg-white px-2.5 py-1 text-xs font-medium text-zinc-800 hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200"
                              >
                                {isInstalling ? (
                                  <Loader2 className="h-3 w-3 animate-spin" />
                                ) : (
                                  <Download className="h-3 w-3" />
                                )}
                                {isInstalling ? "Installing…" : "Install & sign in"}
                              </button>
                            ) : item.logged_in ? (
                              <div className="flex flex-wrap items-center gap-2">
                              <span className="inline-flex items-center gap-1.5 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 text-2xs font-medium text-emerald-700 dark:text-emerald-300">
                                <CheckCircle2 className="h-3 w-3" />
                                Signed in on this PC
                              </span>
                              {item.id === "gemini" && (
                                <button type="button" disabled={accountSetupBusy} className="text-xs underline disabled:opacity-50"
                                  onClick={() => void handleStartLogin(item, undefined, true)}>Switch Google account</button>
                              )}
                              </div>
                            ) : (
                              <button
                                type="button"
                                disabled={accountSetupBusy || loadingAuth}
                                onClick={() => void handleStartLogin(item)}
                                className="inline-flex items-center gap-1.5 rounded-md bg-zinc-900 px-2.5 py-1 text-xs font-medium text-white hover:bg-zinc-800 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
                              >
                                {startingLogin === item.id ? (
                                  <Loader2 className="h-3 w-3 animate-spin" />
                                ) : (
                                  <ExternalLink className="h-3 w-3" />
                                )}
                                {isSigningIn || startingLogin === item.id ? "Signing in…" : `Sign in with ${ACCOUNT_NAMES[item.id]}`}
                              </button>
                            )}
                            {item.installed && item.id !== "gemini" && (
                              <select aria-label={"Switch " + ACCOUNT_NAMES[item.id] + " account"} value=""
                                disabled={accountSetupBusy || loadingAuth} onChange={(event) => void chooseProfile(item, event.target.value)}
                                className="rounded border border-zinc-300 bg-white px-2 py-1 text-xs text-fg dark:border-zinc-700 dark:bg-zinc-900 [&_option]:bg-surface-raised [&_option]:text-fg">
                                <option value="">Switch account</option>
                                {profiles.filter((p) => p.slug === item.id && p.profile !== item.profile).map((p) =>
                                  <option value={p.profile} key={p.profile}>{p.label}</option>)}
                                <option value="new">Sign in with another account</option>
                              </select>
                            )}
                          </div>
                        </div>

                        {isInstalling && installMsg && (
                          <div role="status" className="mt-2 font-mono text-2xs text-fg-subtle">
                            {installMsg}
                          </div>
                        )}

                        {isSigningIn && loginTerm && (
                          <InlineLoginTerminal
                            key={loginTerm.runtimeId}
                            session={loginTerm}
                            onClose={() => closeLogin(loginTerm)}
                            onVerified={() => void verifyLogin(loginTerm, true)}
                            onRetry={async () => {
                              if (activeLogin.current !== loginTerm) return;
                              setStartingLogin(item.id);
                              await closeLogin(loginTerm);
                              await handleStartLogin(item, loginTerm.profile, loginTerm.previousAccount !== undefined);
                            }}
                            verification={loginFeedback}
                            checking={checkingLogin}
                          />
                        )}
                      </div>
                    );
                  })
                )}
              </div>

              {/* Quiet collapsible optional API key section */}
              <div className="mt-4 rounded-lg border border-line">
                <button
                  type="button"
                  onClick={() => setShowApiKeys((v) => !v)}
                  className="flex w-full items-center justify-between px-3.5 py-2.5 text-left text-xs text-zinc-600 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-200"
                >
                  <span className="flex items-center gap-2">
                    <KeyRound className="h-3.5 w-3.5" />
                    Optional API providers
                  </span>
                  <ChevronDown
                    className={`h-3.5 w-3.5 transition ${showApiKeys ? "rotate-180" : ""}`}
                  />
                </button>
                {showApiKeys && (
                  <div className="grid gap-2 border-t border-zinc-200 p-3.5 dark:border-zinc-800 sm:grid-cols-3">
                    {(
                      [
                        ["grok", "Grok (xAI) key"],
                        ["gemini-api", "Gemini API key"],
                        ["deepseek-api", "DeepSeek key"],
                      ] as const
                    ).map(([k, label]) => (
                      <div key={k}>
                        <label htmlFor={`onboarding-key-${k}`} className="mb-1 block text-xs font-medium text-fg-muted">
                          {label}
                        </label>
                        <input
                          id={`onboarding-key-${k}`}
                          type="password"
                          autoComplete="off"
                          value={apiKeys[k]}
                          onChange={(e) => setApiKeys((p) => ({ ...p, [k]: e.target.value }))}
                          placeholder="Optional"
                          className={fieldClass + " h-8 w-full font-mono text-xs"}
                        />
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="mt-6 flex items-center justify-end border-t border-zinc-200 pt-4 dark:border-zinc-800">
                <div className="flex items-center gap-3">
                  <span role="status" className="text-xs tabular-nums text-fg-subtle">
                    {selected.length} selected
                  </span>
                  <button
                    type="button"
                    disabled={accountSetupBusy || loadingAuth}
                    onClick={() => setStep(1)}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-900 px-4 py-2 text-ui font-medium text-white hover:bg-zinc-800 disabled:opacity-40 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
                  >
                    {selected.length || Object.values(apiKeys).some((key) => key.trim()) ? "Choose project folder" : "Continue without accounts"}
                    <ArrowRight className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* STEP 3: BRAIN & LAUNCH */}
          {step === 2 && (
            <div>
              <h2 className="text-lg font-semibold tracking-tight text-fg">
                Review and open workspace
              </h2>
              <p className="mt-1 text-ui text-fg-subtle dark:text-zinc-400">
                Leave Automatic selected to start. Choose Ask project to explore files without edits. After opening the workspace, press F1 for the guide. Selected providers may receive your instructions and project files.
              </p>
              {!selected.length && !Object.values(apiKeys).some((key) => key.trim()) && (
                <p className="mt-3 text-sm text-amber-700 dark:text-amber-200">
                  You can open this workspace now and connect an account later from Settings → Providers.
                </p>
              )}

              <label className="mt-4 block text-sm font-medium text-fg">
                Preferred planner
                <select value={brainChoice} onChange={(event) => setPreferredPlanner(event.target.value)}
                  className="mt-1.5 block w-full rounded-lg border border-zinc-300 bg-zinc-50 px-3 py-2 text-fg dark:border-zinc-700 dark:bg-[#101119] [&_option]:bg-surface-raised [&_option]:text-fg">
                  {availablePlanners
                    .map((brain) => <option key={brain.id} value={brain.id}>{brain.label}</option>)}
                </select>
              </label>

              {/* Clean summary box */}
              <div className="mt-4 rounded-lg border border-zinc-200 bg-zinc-50 p-3.5 font-mono text-xs dark:border-zinc-800 dark:bg-[#0E1014]">
                <div className="flex items-center justify-between py-0.5">
                  <span className="text-fg-subtle">Workspace</span>
                  <span className="truncate text-zinc-900 dark:text-zinc-200">{folderPath}</span>
                </div>
                <div className="flex items-center justify-between py-0.5">
                  <span className="text-fg-subtle">Connected accounts</span>
                  <span className="text-zinc-900 dark:text-zinc-200">
                    {selected.map((id) => ACCOUNT_NAMES[id]).join(", ") || "None selected"}
                  </span>
                </div>
                <div className="flex items-center justify-between py-0.5">
                  <span className="text-fg-subtle">Shared Context</span>
                  <span className="text-emerald-600 dark:text-emerald-400">
                    Stored locally
                  </span>
                </div>
              </div>

              {finishError && (
                <div className="mt-3 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
                  {finishError}
                </div>
              )}

              <div className="mt-6 flex items-center justify-between border-t border-zinc-200 pt-4 dark:border-zinc-800">
                <button
                  type="button"
                  onClick={() => setStep(1)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 px-3 py-2 text-xs text-zinc-700 hover:bg-zinc-50 dark:border-zinc-800 dark:text-zinc-300 dark:hover:bg-zinc-900"
                >
                  <ArrowLeft className="h-3.5 w-3.5" />
                  Back
                </button>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void finish()}
                  className="inline-flex items-center gap-2 rounded-lg bg-zinc-900 px-5 py-2 text-ui font-medium text-white hover:bg-zinc-800 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
                >
                  {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  {saving ? "Saving setup…" : "Open Workspace"}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
      <FolderPickerModal
        open={browseOpen}
        initialPath={folderPath}
        onSelect={(picked) => {
          setFolderPath(picked);
          void validateFolder(picked);
        }}
        onClose={() => setBrowseOpen(false)}
      />
    </div>
  );
}
