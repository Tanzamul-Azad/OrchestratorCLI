import { useEffect, useState } from "react";
import { apiFetch } from "../lib/api";
import { usePolling } from "../lib/usePolling";

type RuntimeRow = {
  id: number;
  provider_id?: number;
  status?: string;
  command?: string;
  working_directory?: string;
};

export function RuntimeLogPanel({ runtimeId, workspacePath }: { runtimeId?: number; workspacePath?: string }) {
  const [logs, setLogs] = useState<string[]>([]);
  const [runtimes, setRuntimes] = useState<RuntimeRow[]>([]);
  const [selected, setSelected] = useState<number | undefined>(runtimeId);
  const [unavailable, setUnavailable] = useState(false);
  const [listError, setListError] = useState(false);

  useEffect(() => {
    if (runtimeId != null) {
      setSelected(runtimeId);
    }
  }, [runtimeId]);

  useEffect(() => {
    setLogs([]);
    setUnavailable(false);
  }, [selected]);

  usePolling(async (signal) => {
    try {
      const res = await apiFetch("/runtimes?limit=50", { signal });
      if (!res.ok) throw new Error();
      const data = await res.json();
      if (signal.aborted) return;
      const rows = ((data.runtimes ?? []) as RuntimeRow[])
        .filter((row) => row.working_directory === workspacePath);
      if (runtimeId != null && !rows.some((row) => row.id === runtimeId)) {
        rows.unshift({ id: runtimeId, status: "running" });
      }
      setRuntimes(rows);
      setListError(false);
      setSelected((curr) => rows.some((row) => row.id === curr) ? curr : rows[0]?.id);
    } catch {
      if (!signal.aborted) setListError(true);
    }
  }, 20000, Boolean(workspacePath), `${workspacePath}-${runtimeId}`);

  usePolling(
    async (signal) => {
      if (selected == null) return;
      try {
        const res = await apiFetch(`/runtimes/${selected}?log_limit=40`, { signal });
        if (!res.ok) throw new Error();
        const data = await res.json();
        if (signal.aborted) return;
        if (data.working_directory !== workspacePath) throw new Error();
        setUnavailable(false);
        const lines = (data.logs ?? []).map(
          (l: { content?: string; log_type?: string }) =>
            `[${l.log_type ?? "log"}] ${l.content ?? ""}`,
        );
        setLogs(lines.slice(-40));
      } catch {
        if (!signal.aborted) setUnavailable(true);
      }
    },
    10000,
    selected != null && !!workspacePath,
    `${workspacePath}-${selected}`,
  );

  return (
    <div className="space-y-2">
      {(listError || unavailable) && (
        <p role="alert" className="text-xs text-amber-700 dark:text-amber-300">Could not refresh runtime logs. Retrying…</p>
      )}
      {runtimes.length > 0 && (
        <select
          aria-label="Select runtime"
          value={selected ?? ""}
          onChange={(e) => setSelected(Number(e.target.value))}
          className="w-full rounded-md border border-zinc-200/70 bg-white px-2 py-1 font-mono text-2xs text-fg dark:border-white/[0.08] dark:bg-zinc-950 [&_option]:bg-surface-raised [&_option]:text-fg"
        >
          {runtimes.map((r) => (
            <option key={r.id} value={r.id}>
              runtime #{r.id} · {r.status ?? "unknown"}
            </option>
          ))}
        </select>
      )}
      <pre className="max-h-48 overflow-auto rounded-md border border-zinc-200/60 bg-zinc-950 p-2 font-mono text-2xs text-zinc-300 dark:border-white/[0.06]">
        {logs.length ? logs.join("\n") : "No runtime logs yet."}
      </pre>
    </div>
  );
}
