import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { toast } from "sonner";
import { apiFetch } from "../lib/api";
import { parseApiError } from "../lib/apiErrors";
import { writeSettings } from "../lib/settingsWrites";
import { useTheme } from "./theme";
import {
  orchestratorFromApi,
  orchestratorToApiPayload,
  type OrchestratorConfigApi,
} from "../lib/orchestratorConfig";

export type Status = "online" | "offline" | "limited";
export type AuthMethod = "api_key" | "oauth" | "ssh" | "bearer" | "account";

export type Provider = {
  id: string;
  /** SQLite `providers.id` when synced from the backend */
  dbId?: number;
  name: string;
  glyph: string;
  color: string;
  description: string;
  status: Status;
  enabled: boolean;
  configured: boolean;
  authMethod: AuthMethod;
  authMethods: AuthMethod[];
  model: string;
  models: string[];
  endpoint?: string;
  dailyCap: number;
  /** Email associated with an `account` or `oauth` login (e.g. ChatGPT plan email). */
  accountEmail?: string;
  /** Provider name shown when collecting an account email ("ChatGPT", "Google", "GitHub"...). */
  accountProvider?: string;
  /** Plan label resolved from the account email (e.g. "ChatGPT Plus"). */
  accountPlan?: string;
};

/**
 * Auth methods reflect real-world CLI authentication:
 * - Claude Code: account (Claude Pro/Max console login) OR api_key (Anthropic console).
 * - Gemini CLI: account (Google login) OR api_key (AI Studio GEMINI_API_KEY).
 * - Codex CLI: account ("Sign in with ChatGPT") OR api_key (OpenAI platform).
 * - Copilot CLI: account (GitHub OAuth via `gh auth`). No API key path.
 * - DeepSeek: api_key only (platform.deepseek.com).
 * - Kimi Code: api_key only (Moonshot platform).
 * - Cline: api_key (BYOK — Anthropic/OpenAI/etc. keys passed through) or bearer.
 * - Grok / DeepSeek / Gemini: api_key for orchestrator LLM routing.
 */
export const DEFAULT_PROVIDERS: Provider[] = [
  {
    id: "claude",
    name: "Claude Code",
    glyph: "C",
    color: "text-amber-500",
    description: "Anthropic's flagship coding agent — architecture, complex refactors, hard debugging.",
    status: "online",
    enabled: true,
    configured: true,
    authMethod: "account",
    authMethods: ["account", "api_key"],
    accountProvider: "Anthropic",
    accountPlan: "Claude Pro",
    model: "claude-sonnet-5-5",
    models: ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-4-5"],
    dailyCap: 20,
  },
  {
    id: "gemini",
    name: "Antigravity CLI",
    glyph: "G",
    color: "text-blue-500",
    description: "Google's Gemini — frontend UI, TypeScript, multimodal & huge context windows.",
    status: "online",
    enabled: true,
    configured: true,
    authMethod: "account",
    authMethods: ["account", "api_key"],
    accountProvider: "Google",
    accountPlan: "Gemini Pro",
    model: "auto",
    models: ["auto"],
    dailyCap: 15,
  },
  {
    id: "codex",
    name: "Codex CLI",
    glyph: "X",
    color: "text-emerald-700 dark:text-emerald-400",
    description: "OpenAI Codex — backend APIs, schemas, algorithms, shell & DevOps automation.",
    status: "online",
    enabled: true,
    configured: true,
    authMethod: "account",
    authMethods: ["account", "api_key"],
    accountProvider: "ChatGPT",
    accountPlan: "ChatGPT Plus",
    model: "gpt-5.6-sol",
    models: ["gpt-5.6-sol", "gpt-6-astra", "gpt-5.6-terra", "gpt-5.6-luna"],
    dailyCap: 10,
  },
  {
    id: "copilot",
    name: "Copilot CLI",
    glyph: "H",
    color: "text-fg-subtle dark:text-zinc-300",
    description: "GitHub Copilot — inline completions, tests, and GitHub workflows.",
    status: "online",
    enabled: false,
    configured: false,
    authMethod: "account",
    authMethods: ["account"],
    accountProvider: "GitHub",
    model: "gpt-5.4",
    models: ["gpt-5.4", "claude-sonnet-4-6"],
    dailyCap: 12,
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    glyph: "D",
    color: "text-sky-500",
    description: "DeepSeek-Coder — profiling, edge-case reviews, and low-cost bulk edits.",
    status: "offline",
    enabled: false,
    configured: false,
    authMethod: "api_key",
    authMethods: ["api_key"],
    model: "deepseek-chat",
    models: ["deepseek-chat", "deepseek-reasoner"],
    dailyCap: 10,
  },
  {
    id: "kimi",
    name: "Kimi Code",
    glyph: "K",
    color: "text-rose-600 dark:text-rose-300",
    description: "Moonshot Kimi — long-context documentation and codebase reviews.",
    status: "offline",
    enabled: false,
    configured: false,
    authMethod: "api_key",
    authMethods: ["api_key"],
    model: "moonshot-v1-32k",
    models: ["moonshot-v1-32k", "moonshot-v1-8k"],
    dailyCap: 8,
  },
  {
    id: "cline",
    name: "Cline CLI",
    glyph: "L",
    color: "text-cyan-500",
    description: "Cline — autonomous repo automation with BYOK provider support.",
    status: "offline",
    enabled: false,
    configured: false,
    authMethod: "api_key",
    authMethods: ["api_key", "bearer"],
    model: "claude-sonnet-4-6",
    models: ["claude-sonnet-4-6", "gpt-5.4", "gemini-2.5-pro"],
    dailyCap: 10,
  },
  {
    id: "grok",
    name: "Grok",
    glyph: "X",
    color: "text-zinc-700 dark:text-zinc-200",
    description: "xAI Grok — optional cloud API orchestrator fallback.",
    status: "online",
    enabled: true,
    configured: false,
    authMethod: "api_key",
    authMethods: ["api_key"],
    model: "grok-3",
    models: ["grok-3", "grok-3-mini"],
    endpoint: "https://api.x.ai/v1",
    dailyCap: 20,
  },
  {
    id: "gemini-api",
    name: "Gemini API",
    glyph: "G",
    color: "text-blue-500",
    description: "Google Gemini API — optional API-key orchestrator fallback.",
    status: "online",
    enabled: true,
    configured: false,
    authMethod: "api_key",
    authMethods: ["api_key"],
    model: "gemini-2.5-pro",
    models: ["gemini-2.5-pro", "gemini-2.5-flash"],
    endpoint: "https://generativelanguage.googleapis.com/v1beta",
    dailyCap: 20,
  },
  {
    id: "deepseek-api",
    name: "DeepSeek API",
    glyph: "D",
    color: "text-sky-500",
    description: "DeepSeek API — optional API-key orchestrator fallback.",
    status: "online",
    enabled: true,
    configured: false,
    authMethod: "api_key",
    authMethods: ["api_key"],
    model: "deepseek-chat",
    models: ["deepseek-chat", "deepseek-reasoner"],
    endpoint: "https://api.deepseek.com/v1",
    dailyCap: 15,
  },
];

export type Workspace = { path: string; name: string };

export type OrchestratorCfg = {
  model: string;
  workerModels?: Record<string, string>;
  criticalModels?: Record<string, string>;
  routingStrategy: "specialty" | "round_robin" | "cheapest" | "fastest";
  parallelism: number;
  autoFailover: boolean;
  globalDailyCap: number;
};

export type SessionEntry = {
  id: string;
  startedAt: number;
  endedAt?: number;
  prompt: string;
  summary: string;
  agents: string[];
  artifacts: string[];
  status: "active" | "completed" | "paused" | "archived";
  tokens: number;
  spend: number;
};

type Prefs = {
  sound: boolean;
  desktopNotifs: boolean;
  autoSync: boolean;
  fontSize: "sm" | "md" | "lg";
  accentColor: string;
};

/** Lightweight view of a user-defined CLI (mirrors `lib/customCli.ts::CustomCli`).
 *  Kept separate from `Provider` because custom CLIs skip the auth/model/cap
 *  fields that built-in providers require. */
export type CustomCli = {
  slug: string;
  display_name: string;
  command: string;
  args_template: string;
  description: string | null;
  enabled: boolean;
  created_at: string;
  updated_at: string;
};

type AppState = {
  onboarded: boolean;
  workspace: Workspace | null;
  providers: Provider[];
  customClis: CustomCli[];
  orchestrator: OrchestratorCfg;
  prefs: Prefs;
};

export type SyncState = "synced" | "saving" | "error";

type Ctx = AppState & {
  backendHydrated: boolean;
  syncState: SyncState;
  retrySync: () => void;
  setOnboarded: (v: boolean) => void;
  setWorkspace: (w: Workspace | null) => void;
  setProviders: React.Dispatch<React.SetStateAction<Provider[]>>;
  setCustomClis: React.Dispatch<React.SetStateAction<CustomCli[]>>;
  setOrchestrator: React.Dispatch<React.SetStateAction<OrchestratorCfg>>;
  setPrefs: React.Dispatch<React.SetStateAction<Prefs>>;
  clearSessions: () => Promise<boolean>;
  createSession: (title?: string, workspaceId?: number) => Promise<number | null>;
  reset: () => Promise<void>;
};

const StoreCtx = createContext<Ctx | null>(null);

const KEY = "orch.state.v3";
const KEY_PREFIX = "orch.state.v3.";

/** Serializable slices that are worth persisting across reloads. */
type PersistedSlices = Pick<
  AppState,
  "onboarded" | "workspace" | "providers" | "customClis" | "orchestrator" | "prefs"
>;

/** Per-slice storage keys. Editing a single field no longer rewrites the
 *  entire state blob — it only writes the touched slice. */
const SLICE_KEYS: { [K in keyof PersistedSlices]: string } = {
  onboarded: `${KEY_PREFIX}onboarded`,
  workspace: `${KEY_PREFIX}workspace`,
  providers: `${KEY_PREFIX}providers`,
  customClis: `${KEY_PREFIX}customClis`,
  orchestrator: `${KEY_PREFIX}orchestrator`,
  prefs: `${KEY_PREFIX}prefs`,
};

function sliceKey<K extends keyof PersistedSlices>(key: K): string {
  return SLICE_KEYS[key];
}

function readSlice<K extends keyof PersistedSlices>(
  key: K,
  fallback: PersistedSlices[K],
): PersistedSlices[K] {
  if (typeof window === "undefined") return fallback;
  try {
    const raw = localStorage.getItem(sliceKey(key));
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function writeSlice<K extends keyof PersistedSlices>(
  key: K,
  value: PersistedSlices[K],
): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(sliceKey(key), JSON.stringify(value));
  } catch {
    /* storage quota or disabled — fail quietly so the UI keeps working */
  }
}

/** Migrate from the pre-v3 monolithic blob to per-slice keys (idempotent). */
function migrateLegacyBlob(): void {
  if (typeof window === "undefined") return;
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") {
      localStorage.removeItem(KEY);
      return;
    }
    if ("onboarded" in parsed) {
      writeSlice("onboarded", !!parsed.onboarded);
    }
    if ("workspace" in parsed) {
      writeSlice("workspace", parsed.workspace ?? null);
    }
    if (Array.isArray(parsed.providers) && parsed.providers.length) {
      writeSlice("providers", parsed.providers);
    }
    if (Array.isArray(parsed.customClis)) {
      writeSlice("customClis", parsed.customClis);
    }
    if (parsed.orchestrator && typeof parsed.orchestrator === "object") {
      writeSlice("orchestrator", parsed.orchestrator);
    }
    if (parsed.prefs && typeof parsed.prefs === "object") {
      writeSlice("prefs", parsed.prefs);
    }
    localStorage.removeItem(KEY);
  } catch {
    /* corrupt blob — remove it so subsequent loads fall back to defaults */
    try {
      localStorage.removeItem(KEY);
    } catch {}
  }
}

export const ACCENT_COLORS = ["#6366f1", "#10b981", "#f59e0b", "#f43f5e", "#a855f7"] as const;
const DEFAULT_ACCENT_COLOR = ACCENT_COLORS[0];

const ACCENT_THEME_TOKENS: Record<
  string,
  {
    light: { solid: string; hover: string; fg: string; ring: string };
    dark: { solid: string; hover: string; fg: string; ring: string };
  }
> = {
  "#6366f1": {
    light: { solid: "#4f46e5", hover: "#4338ca", fg: "#4f46e5", ring: "#6366f1" },
    dark: { solid: "#4f46e5", hover: "#4338ca", fg: "#a5b4fc", ring: "#818cf8" },
  },
  "#10b981": {
    light: { solid: "#047857", hover: "#065f46", fg: "#047857", ring: "#10b981" },
    dark: { solid: "#047857", hover: "#065f46", fg: "#6ee7b7", ring: "#34d399" },
  },
  "#f59e0b": {
    light: { solid: "#b45309", hover: "#92400e", fg: "#b45309", ring: "#d97706" },
    dark: { solid: "#b45309", hover: "#92400e", fg: "#fcd34d", ring: "#fbbf24" },
  },
  "#f43f5e": {
    light: { solid: "#be123c", hover: "#9f1239", fg: "#be123c", ring: "#f43f5e" },
    dark: { solid: "#e11d48", hover: "#be123c", fg: "#fda4af", ring: "#fb7185" },
  },
  "#a855f7": {
    light: { solid: "#7e22ce", hover: "#6b21a8", fg: "#7e22ce", ring: "#9333ea" },
    dark: { solid: "#9333ea", hover: "#7e22ce", fg: "#d8b4fe", ring: "#c084fc" },
  },
};

function isHexColor(value: unknown): value is string {
  return typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value);
}

function colorWithAlpha(color: string, alphaHex: string): string {
  return `${color}${alphaHex}`;
}

const FIXED_PROVIDER_NAMES = new Set(["gemini", "gemini-api", "deepseek-api"]);

const DEFAULT_STATE: AppState = {
  onboarded: false,
  workspace: null,
  providers: DEFAULT_PROVIDERS,
  customClis: [],
  orchestrator: {
    model: "auto",
    routingStrategy: "specialty",
    parallelism: 4,
    autoFailover: true,
    globalDailyCap: 80,
  },
  prefs: {
    sound: true,
    desktopNotifs: false,
    autoSync: true,
    fontSize: "md",
    accentColor: DEFAULT_ACCENT_COLOR,
  },
};

type SettingsApiResponse = {
  preferences?: Record<string, unknown>;
};

type CliRegistryEntry = {
  name?: string;
  slug?: string;
  description?: string;
  required?: boolean;
};

type CliRegistryCustomEntry = Partial<CustomCli> & {
  slug?: string;
  name?: string;
};

type CliRegistryApiResponse = {
  clis?: CliRegistryEntry[];
  custom_clis?: CliRegistryCustomEntry[];
};

function normalizeCustomCli(c: CliRegistryCustomEntry): CustomCli {
  const slug = String(c.slug ?? "");
  return {
    slug,
    display_name: c.display_name ?? c.name ?? slug,
    command: c.command ?? "",
    args_template: c.args_template ?? "{prompt}",
    description: c.description ?? null,
    enabled: c.enabled ?? true,
    created_at: c.created_at ?? "",
    updated_at: c.updated_at ?? "",
  };
}

const PROVIDER_BY_CLI_SLUG: Record<string, string> = {
  "claude-code": "claude",
  "antigravity-cli": "gemini",
  "gemini-cli": "gemini",
  "codex-cli": "codex",
  "deepseek": "deepseek",
  "cline": "cline",
  "copilot-cli": "copilot",
  grok: "grok",
  "kimi-code": "kimi",
  kimi: "kimi",
};

const ROUTING_STRATEGIES: ReadonlyArray<OrchestratorCfg["routingStrategy"]> = [
  "specialty",
  "round_robin",
  "cheapest",
  "fastest",
];

const FONT_SIZES: ReadonlyArray<Prefs["fontSize"]> = ["sm", "md", "lg"];

function applyRemotePreferences(base: AppState, preferences: Record<string, unknown>): AppState {
  const nextProviders = base.providers.map((provider) => {
    const prefix = `cli.${provider.id}.`;
    const rawAuthMethod = preferences[`${prefix}authMethod`];
    const authMethod: AuthMethod =
      typeof rawAuthMethod === "string" && provider.authMethods.includes(rawAuthMethod as AuthMethod)
        ? (rawAuthMethod as AuthMethod)
        : provider.authMethod;
    const rawModel = preferences[`${prefix}model`];

    return {
      ...provider,
      enabled:
        typeof preferences[`${prefix}enabled`] === "boolean"
          ? (preferences[`${prefix}enabled`] as boolean)
          : provider.enabled,
      configured:
        typeof preferences[`${prefix}configured`] === "boolean"
          ? (preferences[`${prefix}configured`] as boolean)
          : provider.configured,
      authMethod,
      model:
        typeof rawModel === "string" && provider.models.includes(rawModel)
          ? rawModel
          : provider.model,
      endpoint:
        typeof preferences[`${prefix}endpoint`] === "string"
          ? (preferences[`${prefix}endpoint`] as string)
          : provider.endpoint,
      dailyCap:
        typeof preferences[`${prefix}dailyCap`] === "number" &&
        Number.isFinite(preferences[`${prefix}dailyCap`] as number)
          ? Math.max(0, preferences[`${prefix}dailyCap`] as number)
          : provider.dailyCap,
      accountEmail:
        typeof preferences[`${prefix}accountEmail`] === "string"
          ? (preferences[`${prefix}accountEmail`] as string)
          : provider.accountEmail,
      accountProvider:
        typeof preferences[`${prefix}accountProvider`] === "string"
          ? (preferences[`${prefix}accountProvider`] as string)
          : provider.accountProvider,
      accountPlan:
        typeof preferences[`${prefix}accountPlan`] === "string"
          ? (preferences[`${prefix}accountPlan`] as string)
          : provider.accountPlan,
    };
  });

  const remoteRouting = preferences["ui.orchestrator.routingStrategy"];
  const remoteFontSize = preferences["ui.prefs.fontSize"];
  const remoteAccentColor = preferences["ui.prefs.accentColor"];
  const workspacePath = preferences["ui.workspace.path"];
  const workspaceName = preferences["ui.workspace.name"];

  return {
    ...base,
    onboarded:
      typeof preferences["ui.onboarded"] === "boolean"
        ? (preferences["ui.onboarded"] as boolean)
        : base.onboarded,
    workspace:
      typeof workspacePath === "string" &&
      workspacePath.trim().length > 0 &&
      typeof workspaceName === "string" &&
      workspaceName.trim().length > 0
        ? { path: workspacePath.trim(), name: workspaceName.trim() }
        : base.workspace,
    providers: nextProviders,
    orchestrator: {
      ...base.orchestrator,
      model:
        typeof preferences["ui.orchestrator.model"] === "string"
          ? (preferences["ui.orchestrator.model"] as string)
          : base.orchestrator.model,
      routingStrategy:
        typeof remoteRouting === "string" &&
        ROUTING_STRATEGIES.includes(remoteRouting as OrchestratorCfg["routingStrategy"])
          ? (remoteRouting as OrchestratorCfg["routingStrategy"])
          : base.orchestrator.routingStrategy,
      parallelism:
        typeof preferences["ui.orchestrator.parallelism"] === "number"
          ? (preferences["ui.orchestrator.parallelism"] as number)
          : base.orchestrator.parallelism,
      autoFailover:
        typeof preferences["ui.orchestrator.autoFailover"] === "boolean"
          ? (preferences["ui.orchestrator.autoFailover"] as boolean)
          : base.orchestrator.autoFailover,
      globalDailyCap:
        typeof preferences["ui.orchestrator.globalDailyCap"] === "number"
          ? (preferences["ui.orchestrator.globalDailyCap"] as number)
          : base.orchestrator.globalDailyCap,
    },
    prefs: {
      ...base.prefs,
      sound:
        typeof preferences["ui.prefs.sound"] === "boolean"
          ? (preferences["ui.prefs.sound"] as boolean)
          : base.prefs.sound,
      desktopNotifs:
        typeof preferences["ui.prefs.desktopNotifs"] === "boolean"
          ? (preferences["ui.prefs.desktopNotifs"] as boolean)
          : base.prefs.desktopNotifs,
      autoSync:
        typeof preferences["ui.prefs.autoSync"] === "boolean"
          ? (preferences["ui.prefs.autoSync"] as boolean)
          : base.prefs.autoSync,
      fontSize:
        typeof remoteFontSize === "string" && FONT_SIZES.includes(remoteFontSize as Prefs["fontSize"])
          ? (remoteFontSize as Prefs["fontSize"])
          : base.prefs.fontSize,
      accentColor: isHexColor(remoteAccentColor)
        ? remoteAccentColor
        : base.prefs.accentColor,
    },
  };
}

function applyCliRegistry(baseProviders: Provider[], registryEntries: CliRegistryEntry[]): Provider[] {
  const byProviderId = new Map<string, CliRegistryEntry>();
  for (const entry of registryEntries) {
    if (!entry.slug) continue;
    const providerId = PROVIDER_BY_CLI_SLUG[entry.slug];
    if (!providerId) continue;
    byProviderId.set(providerId, entry);
  }

  return baseProviders.map((provider) => {
    const entry = byProviderId.get(provider.id);
    if (!entry) return provider;
    return {
      ...provider,
      name:
        FIXED_PROVIDER_NAMES.has(provider.id)
          ? provider.name
          : typeof entry.name === "string"
          ? entry.name
          : provider.name,
      description: typeof entry.description === "string" ? entry.description : provider.description,
    };
  });
}

function toBackendPreferences(state: AppState): Record<string, unknown> {
  const preferences: Record<string, unknown> = {
    "ui.onboarded": state.onboarded,
    "ui.orchestrator.model": state.orchestrator.model,
    "ui.orchestrator.routingStrategy": state.orchestrator.routingStrategy,
    "ui.orchestrator.parallelism": state.orchestrator.parallelism,
    "ui.orchestrator.autoFailover": state.orchestrator.autoFailover,
    "ui.orchestrator.globalDailyCap": state.orchestrator.globalDailyCap,
    "ui.prefs.sound": state.prefs.sound,
    "ui.prefs.desktopNotifs": state.prefs.desktopNotifs,
    "ui.prefs.autoSync": state.prefs.autoSync,
    "ui.prefs.fontSize": state.prefs.fontSize,
    "ui.prefs.accentColor": isHexColor(state.prefs.accentColor)
      ? state.prefs.accentColor
      : DEFAULT_ACCENT_COLOR,
  };

  if (state.workspace && state.workspace.path.trim() && state.workspace.name.trim()) {
    preferences["ui.workspace.path"] = state.workspace.path;
    preferences["ui.workspace.name"] = state.workspace.name;
  }

  for (const provider of state.providers) {
    const prefix = `cli.${provider.id}.`;
    preferences[`${prefix}enabled`] = provider.enabled;
    preferences[`${prefix}configured`] = provider.configured;
    preferences[`${prefix}authMethod`] = provider.authMethod;
    preferences[`${prefix}model`] = provider.model;
    preferences[`${prefix}dailyCap`] = provider.dailyCap;
    if (provider.endpoint) preferences[`${prefix}endpoint`] = provider.endpoint;
    if (provider.accountEmail) preferences[`${prefix}accountEmail`] = provider.accountEmail;
    if (provider.accountProvider) preferences[`${prefix}accountProvider`] = provider.accountProvider;
    if (provider.accountPlan) preferences[`${prefix}accountPlan`] = provider.accountPlan;
  }

  return preferences;
}

function loadInitial(): AppState {
  if (typeof window === "undefined") return DEFAULT_STATE;

  // One-time upgrade from the pre-v3 monolithic blob to per-slice keys. This
  // is a no-op on subsequent loads and on fresh installs.
  migrateLegacyBlob();

  const onboarded = readSlice("onboarded", DEFAULT_STATE.onboarded);
  const workspace = readSlice("workspace", DEFAULT_STATE.workspace);
  const providersRaw = readSlice("providers", null as unknown as Provider[]);
  const customClis = readSlice("customClis", [] as CustomCli[]);
  const orchestrator = readSlice("orchestrator", DEFAULT_STATE.orchestrator);
  const prefsRaw = readSlice("prefs", DEFAULT_STATE.prefs);

  const migratedOrchestrator: OrchestratorCfg = {
    ...DEFAULT_STATE.orchestrator,
    ...(orchestrator || {}),
  };
  // Upgrade legacy hardcoded API-only defaults to Auto (subscription-first)
  if (
    !migratedOrchestrator.model ||
    migratedOrchestrator.model === "grok-2-1212" ||
    migratedOrchestrator.model === "grok-beta"
  ) {
    migratedOrchestrator.model = "auto";
  }

  return {
    ...DEFAULT_STATE,
    onboarded: !!onboarded,
    workspace: typeof workspace?.path === "string" && typeof workspace.name === "string" ? workspace : null,
    providers: Array.isArray(providersRaw) && providersRaw.length
      ? mergeProviders(providersRaw)
      : DEFAULT_PROVIDERS,
    customClis: Array.isArray(customClis)
      ? customClis
          .filter((c) => c && typeof c.slug === "string")
          .map(normalizeCustomCli)
      : [],
    orchestrator: migratedOrchestrator,
    prefs: {
      ...DEFAULT_STATE.prefs,
      ...(prefsRaw || {}),
      accentColor: isHexColor(prefsRaw?.accentColor)
        ? prefsRaw.accentColor
        : DEFAULT_STATE.prefs.accentColor,
    },
  };
}

/**
 * Merge persisted providers with defaults so newly added fields (like updated
 * authMethods or models) take effect after an upgrade without nuking user-set
 * credentials.
 */
function mergeProviders(stored: any[]): Provider[] {
  return DEFAULT_PROVIDERS.map((def) => {
    const s = stored.find((x) => x?.id === def.id);
    if (!s) return def;
    const authMethod: AuthMethod = def.authMethods.includes(s.authMethod)
      ? s.authMethod
      : def.authMethod;
    const model =
      typeof s.model === "string" && def.models.includes(s.model)
        ? s.model
        : def.model;
    return {
      ...def,
      ...s,
      name: FIXED_PROVIDER_NAMES.has(def.id) ? def.name : (typeof s.name === "string" && s.name ? s.name : def.name),
      // A database restore can reassign IDs. Bind only to the current catalog.
      dbId: undefined,
      authMethod,
      authMethods: def.authMethods,
      model,
      models: def.models,
    } as Provider;
  });
}

export function StoreProvider({ children }: { children: ReactNode }) {
  const { theme } = useTheme();
  const [state, setState] = useState<AppState>(loadInitial);
  const [backendHydrated, setBackendHydrated] = useState(false);

  /* Debounced persistence — avoids thrashing localStorage on rapid updates. */
  const saveTimer = useRef<number | null>(null);
  const backendSyncTimer = useRef<number | null>(null);
  const orchestratorSyncTimer = useRef<number | null>(null);
  const resettingRef = useRef(false);

  useEffect(() => {
    const accent = isHexColor(state.prefs.accentColor)
      ? state.prefs.accentColor.toLowerCase()
      : DEFAULT_ACCENT_COLOR;
    const isDark = theme === "dark";
    const preset = ACCENT_THEME_TOKENS[accent]?.[isDark ? "dark" : "light"];
    const root = document.documentElement;
    const solid = preset?.solid ?? (isDark ? accent : `color-mix(in srgb, ${accent} 80%, black)`);
    const hover = preset?.hover ?? `color-mix(in srgb, ${solid} 85%, black)`;
    const fg =
      preset?.fg ??
      (isDark
        ? `color-mix(in srgb, ${accent} 65%, white)`
        : `color-mix(in srgb, ${accent} 68%, black)`);
    const ring = preset?.ring ?? accent;

    root.style.setProperty("--app-accent", accent);
    root.style.setProperty("--app-accent-soft", colorWithAlpha(accent, "1a"));
    root.style.setProperty("--app-accent-ring", colorWithAlpha(accent, "66"));
    root.style.setProperty("--accent-solid", solid);
    root.style.setProperty("--accent-solid-hover", hover);
    root.style.setProperty("--accent-fg", fg);
    root.style.setProperty("--accent-soft", colorWithAlpha(accent, isDark ? "20" : "14"));
    root.style.setProperty("--accent-line", colorWithAlpha(accent, isDark ? "52" : "47"));
    root.style.setProperty("--surface-selected", colorWithAlpha(accent, isDark ? "20" : "14"));
    root.style.setProperty("--focus-ring", ring);
    root.style.setProperty("--ring", ring);
  }, [state.prefs.accentColor, theme]);

  useEffect(() => {
    // Scale via root font-size (--font-size -> html { font-size }) instead of
    // CSS zoom so Windows native titlebar overlay & portal positions stay aligned.
    const fontSize = { sm: "14.5px", md: "16px", lg: "17.5px" }[state.prefs.fontSize] ?? "16px";
    const root = document.documentElement;
    root.style.removeProperty("zoom");
    root.style.setProperty("--font-size", fontSize);
  }, [state.prefs.fontSize]);

  // Per-slice persistence with debouncing. We track the last-persisted state
  // so only the slices whose values actually changed get re-written — typing
  // into the chat input (which mutates ephemeral `busy`/`planSteps`) used to
  // rewrite the entire ~25KB blob every 250ms; now it touches nothing.
  const lastPersistedRef = useRef<AppState>(state);

  useEffect(() => {
    if (resettingRef.current) return;
    if (saveTimer.current) window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => {
      if (resettingRef.current) return;
      const prev = lastPersistedRef.current;
      if (prev.onboarded !== state.onboarded) {
        writeSlice("onboarded", state.onboarded);
      }
      if (prev.workspace !== state.workspace) {
        writeSlice("workspace", state.workspace);
      }
      if (prev.providers !== state.providers) {
        writeSlice("providers", state.providers);
      }
      if (prev.customClis !== state.customClis) {
        writeSlice("customClis", state.customClis);
      }
      if (prev.orchestrator !== state.orchestrator) {
        writeSlice("orchestrator", state.orchestrator);
      }
      if (prev.prefs !== state.prefs) {
        writeSlice("prefs", state.prefs);
      }
      lastPersistedRef.current = state;
    }, 250);
    return () => {
      if (saveTimer.current) window.clearTimeout(saveTimer.current);
    };
  }, [state]);

  useEffect(() => {
    let cancelled = false;

    const hydrateFromBackend = async () => {
      const [settingsResult, providersResult, registryResult, orchestratorResult] =
        await Promise.allSettled([
          apiFetch("/settings", { cache: "no-store" }).then((r) =>
            r.ok ? (r.json() as Promise<SettingsApiResponse>) : null,
          ),
          apiFetch("/providers?enabled_only=false", { cache: "no-store" }).then((r) =>
            r.ok ? r.json() : null,
          ),
          apiFetch("/settings/cli-registry", { cache: "no-store" }).then((r) =>
            r.ok ? (r.json() as Promise<CliRegistryApiResponse>) : null,
          ),
          apiFetch("/orchestrator/config", { cache: "no-store" }).then((r) =>
            r.ok ? (r.json() as Promise<OrchestratorConfigApi>) : null,
          ),
        ]);

      if (cancelled) return;

      const settingsPayload =
        settingsResult.status === "fulfilled" ? settingsResult.value : null;
      const providersPayload =
        providersResult.status === "fulfilled" ? providersResult.value : null;
      const registryPayload =
        registryResult.status === "fulfilled" ? registryResult.value : null;
      const orchestratorPayload =
        orchestratorResult.status === "fulfilled" ? orchestratorResult.value : null;

      setState((prev) => {
        let next = prev;

        if (settingsPayload?.preferences) {
          next = applyRemotePreferences(
            next,
            settingsPayload.preferences as Record<string, unknown>,
          );
        }

        const rows: {
          id: number;
          name: string;
          display_name: string;
          is_enabled: boolean | number;
          default_model: string | null;
        }[] = Array.isArray(providersPayload?.providers) ? providersPayload.providers : [];
        if (rows.length > 0) {
          next = {
            ...next,
            providers: next.providers.map((p) => {
              const r = rows.find((x) => x.name === p.id);
              if (!r) return p;
              return {
                ...p,
                dbId: r.id,
                name: FIXED_PROVIDER_NAMES.has(p.id) ? p.name : r.display_name || p.name,
                enabled: Boolean(r.is_enabled),
                model: (r.default_model as string) || p.model,
              };
            }),
          };
        }

        if (registryPayload) {
          const clis = Array.isArray(registryPayload.clis) ? registryPayload.clis : [];
          const hasCustomField = Array.isArray(registryPayload.custom_clis);
          const custom = hasCustomField
            ? registryPayload.custom_clis!
                .filter((c): c is CliRegistryCustomEntry => Boolean(c && typeof c.slug === "string"))
                .map(normalizeCustomCli)
            : next.customClis;
          next = {
            ...next,
            providers: clis.length > 0 ? applyCliRegistry(next.providers, clis) : next.providers,
            customClis: custom,
          };
        }

        if (orchestratorPayload) {
          next = {
            ...next,
            orchestrator: orchestratorFromApi(next.orchestrator, orchestratorPayload),
          };
        }

        return next;
      });

      setBackendHydrated(true);
    };

    void hydrateFromBackend();
    return () => {
      cancelled = true;
    };
  }, []);

  const [settingsSyncState, setSettingsSyncState] = useState<SyncState>("synced");
  const [orchestratorSyncState, setOrchestratorSyncState] = useState<SyncState>("synced");
  const syncState: SyncState =
    settingsSyncState === "error" || orchestratorSyncState === "error"
      ? "error"
      : settingsSyncState === "saving" || orchestratorSyncState === "saving"
      ? "saving"
      : "synced";

  const settingsWriteVersion = useRef(0);
  const settingsRetryTimer = useRef<number | null>(null);
  const settingsBaselineInitialized = useRef(false);
  const lastSyncedSettingsJson = useRef<string>("");

  const orchestratorWriteVersion = useRef(0);
  const orchestratorRetryTimer = useRef<number | null>(null);
  const orchBaselineInitialized = useRef(false);
  const lastSyncedOrchJson = useRef<string>("");

  const stateRef = useRef(state);
  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  const performSettingsSync = useCallback(function sync(retryAttempt = 0) {
    if (resettingRef.current) return;
    setSettingsSyncState("saving");
    if (settingsRetryTimer.current) window.clearTimeout(settingsRetryTimer.current);

    const preferences = toBackendPreferences(stateRef.current);
    const serialized = JSON.stringify(preferences);
    const version = ++settingsWriteVersion.current;

    // An in-flight write invalidates the previous baseline. Reverting a
    // field while saving must still enqueue a write of the original value.
    lastSyncedSettingsJson.current = "";
    void writeSettings("/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ preferences }),
    })
      .then((res) => {
        if (resettingRef.current || version !== settingsWriteVersion.current) return;
        if (res.ok) {
          lastSyncedSettingsJson.current = serialized;
          if (JSON.stringify(toBackendPreferences(stateRef.current)) === serialized) {
            setSettingsSyncState("synced");
          }
        } else {
          throw new Error("Settings sync failed");
        }
      })
      .catch(() => {
        if (resettingRef.current || version !== settingsWriteVersion.current) return;
        setSettingsSyncState("error");
        if (retryAttempt < 5) {
          const delay = Math.pow(2, retryAttempt) * 1000;
          settingsRetryTimer.current = window.setTimeout(() => {
            sync(retryAttempt + 1);
          }, delay);
        } else {
          toast.error("Settings sync failed after multiple attempts.");
        }
      });
  }, []);

  const performOrchestratorSync = useCallback(function sync(retryAttempt = 0) {
    if (resettingRef.current) return;
    setOrchestratorSyncState("saving");
    if (orchestratorRetryTimer.current) window.clearTimeout(orchestratorRetryTimer.current);

    const payload = orchestratorToApiPayload(stateRef.current.orchestrator);
    const serialized = JSON.stringify(payload);
    const version = ++orchestratorWriteVersion.current;

    lastSyncedOrchJson.current = "";
    void writeSettings("/orchestrator/config", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    })
      .then((res) => {
        if (resettingRef.current || version !== orchestratorWriteVersion.current) return;
        if (res.ok) {
          lastSyncedOrchJson.current = serialized;
          if (JSON.stringify(orchestratorToApiPayload(stateRef.current.orchestrator)) === serialized) {
            setOrchestratorSyncState("synced");
          }
        } else {
          throw new Error("Orchestrator config sync failed");
        }
      })
      .catch(() => {
        if (resettingRef.current || version !== orchestratorWriteVersion.current) return;
        setOrchestratorSyncState("error");
        if (retryAttempt < 5) {
          const delay = Math.pow(2, retryAttempt) * 1000;
          orchestratorRetryTimer.current = window.setTimeout(() => {
            sync(retryAttempt + 1);
          }, delay);
        } else {
          toast.error("Orchestrator config sync failed after multiple attempts.");
        }
      });
  }, []);

  const retrySync = useCallback(() => {
    performSettingsSync(0);
    performOrchestratorSync(0);
  }, [performSettingsSync, performOrchestratorSync]);

  useEffect(() => {
    if (!backendHydrated || resettingRef.current) return;
    const serialized = JSON.stringify(toBackendPreferences(state));
    if (!settingsBaselineInitialized.current) {
      settingsBaselineInitialized.current = true;
      lastSyncedSettingsJson.current = serialized;
      return;
    }
    if (!state.onboarded) return;
    if (serialized === lastSyncedSettingsJson.current) return;

    if (backendSyncTimer.current) window.clearTimeout(backendSyncTimer.current);
    if (settingsRetryTimer.current) window.clearTimeout(settingsRetryTimer.current);

    backendSyncTimer.current = window.setTimeout(() => {
      performSettingsSync(0);
    }, 500);

    return () => {
      if (backendSyncTimer.current) window.clearTimeout(backendSyncTimer.current);
      if (settingsRetryTimer.current) window.clearTimeout(settingsRetryTimer.current);
    };
  }, [
    backendHydrated,
    state.onboarded,
    state.workspace,
    state.providers,
    state.prefs,
    state.orchestrator,
    performSettingsSync,
  ]);

  useEffect(() => {
    if (!backendHydrated || resettingRef.current) return;
    const serialized = JSON.stringify(orchestratorToApiPayload(state.orchestrator));
    if (!orchBaselineInitialized.current) {
      orchBaselineInitialized.current = true;
      lastSyncedOrchJson.current = serialized;
      return;
    }
    if (!state.onboarded) return;
    if (serialized === lastSyncedOrchJson.current) return;

    if (orchestratorSyncTimer.current) window.clearTimeout(orchestratorSyncTimer.current);
    if (orchestratorRetryTimer.current) window.clearTimeout(orchestratorRetryTimer.current);

    orchestratorSyncTimer.current = window.setTimeout(() => {
      performOrchestratorSync(0);
    }, 500);

    return () => {
      if (orchestratorSyncTimer.current) window.clearTimeout(orchestratorSyncTimer.current);
      if (orchestratorRetryTimer.current) window.clearTimeout(orchestratorRetryTimer.current);
    };
  }, [backendHydrated, state.onboarded, state.orchestrator, performOrchestratorSync]);

  // Stable action identities + memoized context value: without this every
  // StoreProvider render re-renders all useStore consumers.
  const actions = useMemo(
    () => ({
      setOnboarded: (v: boolean) => setState((s) => ({ ...s, onboarded: v })),
      setWorkspace: (w: Workspace | null) => setState((s) => ({ ...s, workspace: w })),
      setProviders: ((u) =>
        setState((s) => ({
          ...s,
          providers: typeof u === "function" ? (u as any)(s.providers) : u,
        }))) as Ctx["setProviders"],
      setCustomClis: ((u) =>
        setState((s) => ({
          ...s,
          customClis: typeof u === "function" ? (u as any)(s.customClis) : u,
        }))) as Ctx["setCustomClis"],
      setOrchestrator: ((u) =>
        setState((s) => ({
          ...s,
          orchestrator: typeof u === "function" ? (u as any)(s.orchestrator) : u,
        }))) as Ctx["setOrchestrator"],
      setPrefs: ((u) =>
        setState((s) => ({
          ...s,
          prefs: typeof u === "function" ? (u as any)(s.prefs) : u,
        }))) as Ctx["setPrefs"],
      createSession: async (title = "New chat", workspaceId?: number) => {
        try {
          const res = await apiFetch("/sessions", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              user_id: 1,
              workspace_id: workspaceId,
              title,
              session_type: "chat",
              status: "active",
            }),
          });
          if (!res.ok) return null;
          const data = await res.json();
          return typeof data.id === "number" ? data.id : null;
        } catch {
          return null;
        }
      },
      clearSessions: async () => {
        try {
          const res = await apiFetch("/sessions?confirm=true", { method: "DELETE" });
          if (!res.ok) {
            toast.error(await parseApiError(res));
            return false;
          }
          return true;
        } catch {
          toast.error("Failed to clear sessions — backend unreachable.");
          return false;
        }
      },
      reset: async () => {
        if (resettingRef.current) return;
        // Stop any debounced localStorage/backend sync timers before wiping keys.
        resettingRef.current = true;
        for (const timerRef of [
          saveTimer,
          backendSyncTimer,
          settingsRetryTimer,
          orchestratorSyncTimer,
          orchestratorRetryTimer,
        ]) {
          if (timerRef.current) {
            window.clearTimeout(timerRef.current);
            timerRef.current = null;
          }
        }
        // Only clear the browser after the backend acknowledges the reset.
        // A failed request used to restore the old settings silently on reload.
        try {
          const result = await writeSettings("/settings/reset", { method: "POST" });
          if (!result.ok) throw new Error();
        } catch {
          resettingRef.current = false;
          toast.error("Could not reset preferences. Reconnect to the engine and try again.");
          setState((current) => ({ ...current, prefs: { ...current.prefs }, orchestrator: { ...current.orchestrator } }));
          return;
        }
        // Wipe every orch.* and layout.* key (slices, lastSessionId, recent_workspaces, layout.*).
        try {
          const keysToRemove: string[] = [];
          for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (k && (k.startsWith("orch.") || k.startsWith("layout."))) {
              keysToRemove.push(k);
            }
          }
          for (const k of keysToRemove) {
            localStorage.removeItem(k);
          }
          for (const k of Object.values(SLICE_KEYS)) {
            localStorage.removeItem(k);
          }
          localStorage.removeItem(KEY);
        } catch {}
        window.location.reload();
      },
    }),
    [],
  );

  const value = useMemo<Ctx>(
    () => ({
      ...state,
      backendHydrated,
      syncState,
      retrySync,
      ...actions,
    }),
    [state, backendHydrated, syncState, retrySync, actions],
  );

  return <StoreCtx.Provider value={value}>{children}</StoreCtx.Provider>;
}

export function useStore() {
  const c = useContext(StoreCtx);
  if (!c) throw new Error("StoreCtx missing");
  return c;
}
