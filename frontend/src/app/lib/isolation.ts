/** How an isolated task ran. Runs saved before 0.9.2-beta.17 have no `isolation`
 * field, so the mode is read from the activity the worker recorded. */
type IsolatedTask = {
  isolated?: boolean;
  isolation?: string | null;
  attempts?: { activity?: { label: string }[] | null }[] | null;
};

const WORKTREE = "Working in a separate git worktree";
const COPY = "Working in an isolated copy";

export function isolationMode(task: IsolatedTask): "worktree" | "copy" | "unknown" | null {
  if (!task.isolated) return null;
  if (task.isolation === "worktree" || task.isolation === "copy") return task.isolation;
  for (const attempt of [...(task.attempts ?? [])].reverse()) {
    const labels = (attempt.activity ?? []).map((event) => event.label);
    if (labels.includes(WORKTREE)) return "worktree";
    if (labels.includes(COPY)) return "copy";
  }
  return "unknown";
}

export function isolationLabel(task: IsolatedTask): string {
  const mode = isolationMode(task);
  return mode === "worktree" ? "Own worktree" : mode === "copy" ? "Parallel copy" : mode ? "Isolated" : "";
}
