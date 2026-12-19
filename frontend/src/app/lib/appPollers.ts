import { apiFetch } from "./api";
import { parseApiError } from "./apiErrors";
import { createSharedPoller, type SharedPoller } from "./sharedPoller";
import { fetchSessionEntries } from "./loadSessions";
import { SESSIONS_CHANGED } from "./sessionsBus";
import type { SessionEntry } from "../components/store";

export type GitSnap = {
  branch?: string | null;
  files_changed?: number;
  is_repo?: boolean;
  github_url?: string | null;
  [key: string]: unknown;
};

export type GitStatusState = {
  snap: GitSnap | null;
  /** True when the last poll could not reach the backend at all. */
  offline: boolean;
};

/** Git status shared by TopBar and Sidebar — one request instead of two. */
export const gitStatusPoller = createSharedPoller<GitStatusState>(
  async () => {
    try {
      const res = await apiFetch("/workspace/git", { timeoutMs: 12_000 });
      if (!res.ok) return { snap: null, offline: true };
      return { snap: (await res.json()) as GitSnap, offline: false };
    } catch {
      return { snap: null, offline: true };
    }
  },
  20_000,
  { snap: null, offline: false },
);

export const engineHealthPoller = createSharedPoller<boolean | null>(
  async () => {
    try {
      const res = await apiFetch("/health", { timeoutMs: 3000 });
      return res.ok;
    } catch {
      return false;
    }
  },
  5000,
  null,
);

type SessionSnapshot = { entries: SessionEntry[]; error: boolean };
export const sessionsPoller: SharedPoller<SessionSnapshot | null> = createSharedPoller<SessionSnapshot | null>(
  async () => {
    try {
      return { entries: await fetchSessionEntries(50), error: false };
    } catch {
      return { entries: sessionsPoller.getSnapshot()?.entries ?? [], error: true };
    }
  },
  20_000,
  null,
);

// Refresh immediately whenever the app mutates sessions (new chat, clear, …).
if (typeof window !== "undefined") {
  window.addEventListener(SESSIONS_CHANGED, () => sessionsPoller.refresh());
}

export type Project = {id: number; path: string; name: string; is_active: number};
export type ProjectCatalog = {
  projects: Project[];
  chats: {id: number; workspace_id: number | null; title: string; updated_at: string; busy: number}[];
  error?: boolean;
};

export async function loadProjects(): Promise<ProjectCatalog> {
  const res = await apiFetch("/workspace/projects", {cache: "no-store"});
  if (!res.ok) throw new Error("Could not load projects.");
  return res.json();
}

export async function activateProject(path: string, name: string, fileChat?: number): Promise<Project> {
  const res = await apiFetch("/workspace/projects", {
    method: "POST", headers: {"Content-Type":"application/json"},
    body: JSON.stringify({path, name, file_chat: fileChat}),
  });
  if (!res.ok) throw new Error((await parseApiError(res)) || "Could not open folder.");
  gitStatusPoller.refresh();
  projectsPoller.refresh();
  return res.json();
}

export const projectsPoller: SharedPoller<ProjectCatalog | null> = createSharedPoller<
  ProjectCatalog | null
>(
  async () => {
    try {
      const data = await loadProjects();
      return { ...data, error: false };
    } catch {
      const prev = projectsPoller.getSnapshot();
      return prev ? { ...prev, error: true } : { projects: [], chats: [], error: true };
    }
  },
  6000,
  null,
);
if (typeof window !== "undefined") window.addEventListener(SESSIONS_CHANGED, () => projectsPoller.refresh());
