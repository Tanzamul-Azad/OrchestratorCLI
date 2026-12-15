import { useCallback, useEffect, useState } from "react";
import {
  ExternalLink,
  Globe,
  Monitor,
  RefreshCw,
  Smartphone,
  Tablet,
} from "lucide-react";
import { apiFetch } from "../lib/api";

type DetectedPort = { port: number; url: string };

const LOCAL_URL_RE = /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d{1,5})?(?:\/.*)?$/i;

function getSelfPort(): number | null {
  if (typeof window === "undefined") return null;
  const p = Number(window.location.port);
  return Number.isInteger(p) && p > 0 ? p : null;
}

export function PreviewPanel() {
  const [ports, setPorts] = useState<DetectedPort[]>([]);
  const [urlInput, setUrlInput] = useState("http://localhost:3000");
  const [activeUrl, setActiveUrl] = useState<string>("");
  const [reloadNonce, setReloadNonce] = useState(0);
  const [viewport, setViewport] = useState<"desktop" | "tablet" | "mobile">("desktop");
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const scanPorts = useCallback(async (autoSelect = false) => {
    setScanning(true);
    try {
      const selfPort = getSelfPort();
      const qs = selfPort ? `?exclude_port=${selfPort}` : "";
      const res = await apiFetch(`/workspace/preview/ports${qs}`, { cache: "no-store", timeoutMs: 4000 });
      if (!res.ok) return;
      const data = await res.json();
      const found: DetectedPort[] = (Array.isArray(data.ports) ? data.ports : []).filter(
        (p: DetectedPort) => p.port !== selfPort,
      );
      setPorts(found);
      if (autoSelect && found.length > 0) {
        setUrlInput(found[0].url);
        setActiveUrl(found[0].url);
        setError(null);
      }
    } catch {
      // ignore transient probe failures
    } finally {
      setScanning(false);
    }
  }, []);

  useEffect(() => {
    void scanPorts(true);
  }, [scanPorts]);

  const navigate = (raw: string) => {
    const trimmed = raw.trim();
    const normalized = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
    if (!LOCAL_URL_RE.test(normalized)) {
      setError("Preview only embeds local dev servers (http://localhost:<port> or 127.0.0.1).");
      return;
    }
    const selfPort = getSelfPort();
    try {
      const targetPort = Number(new URL(normalized).port);
      if (selfPort && targetPort === selfPort) {
        setError(`Port ${selfPort} is Orchestrator itself — start your app dev server on another port (e.g. 3000 or 5174).`);
        return;
      }
    } catch {
      // ignore URL parse error; regex already validated
    }
    setError(null);
    setUrlInput(normalized);
    setActiveUrl(normalized);
    setReloadNonce((n) => n + 1);
  };

  const frameWidth =
    viewport === "mobile" ? "390px" : viewport === "tablet" ? "768px" : "100%";

  return (
    <div className="flex h-full min-h-0 flex-col bg-white dark:bg-[#0E1014]">
      {/* Address + viewport bar */}
      <div className="flex flex-wrap items-center gap-1.5 border-b border-zinc-200 px-3 py-2 dark:border-zinc-800">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            navigate(urlInput);
          }}
          className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md border border-zinc-200 bg-zinc-50 px-2 py-1 focus-within:border-violet-500 focus-within:bg-white dark:border-zinc-800 dark:bg-zinc-900 dark:focus-within:bg-zinc-950"
        >
          <Globe className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
          <input
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            placeholder="http://localhost:3000"
            className="min-w-0 flex-1 bg-transparent font-mono text-[11.5px] text-zinc-800 outline-none dark:text-zinc-200"
          />
          <button
            type="submit"
            className="rounded bg-zinc-900 px-2 py-0.5 text-[10.5px] font-medium text-white hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900"
          >
            Go
          </button>
        </form>

        <div className="flex items-center rounded-md border border-zinc-200 bg-zinc-50 p-0.5 dark:border-zinc-800 dark:bg-zinc-900">
          {(
            [
              ["desktop", Monitor, "Desktop width"],
              ["tablet", Tablet, "Tablet width (768px)"],
              ["mobile", Smartphone, "Mobile width (390px)"],
            ] as const
          ).map(([id, Icon, label]) => (
            <button
              key={id}
              type="button"
              title={label}
              onClick={() => setViewport(id)}
              className={`rounded p-1 transition ${
                viewport === id
                  ? "bg-white text-zinc-900 shadow-xs dark:bg-zinc-800 dark:text-zinc-100"
                  : "text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200"
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
            </button>
          ))}
        </div>

        <button
          type="button"
          title="Reload preview & rescan localhost ports"
          onClick={() => {
            void scanPorts(false);
            if (activeUrl) setReloadNonce((n) => n + 1);
          }}
          className="rounded border border-zinc-200 bg-white p-1.5 text-zinc-500 hover:bg-zinc-50 hover:text-zinc-900 dark:border-zinc-800 dark:bg-zinc-900 dark:hover:text-zinc-100"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${scanning ? "animate-spin" : ""}`} />
        </button>

        {activeUrl && (
          <a
            href={activeUrl}
            target="_blank"
            rel="noopener noreferrer"
            title="Open in external browser"
            className="rounded border border-zinc-200 bg-white p-1.5 text-zinc-500 hover:bg-zinc-50 hover:text-zinc-900 dark:border-zinc-800 dark:bg-zinc-900 dark:hover:text-zinc-100"
          >
            <ExternalLink className="h-3.5 w-3.5" />
          </a>
        )}
      </div>

      {/* Detected running local servers */}
      {ports.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 border-b border-zinc-200 bg-zinc-50/60 px-3 py-1.5 text-[11px] dark:border-zinc-800 dark:bg-[#111318]">
          <span className="text-zinc-500">Detected:</span>
          {ports.map((p) => (
            <button
              key={p.port}
              type="button"
              onClick={() => navigate(p.url)}
              className={`rounded-md border px-2 py-0.5 font-mono text-[10.5px] transition ${
                activeUrl === p.url
                  ? "border-violet-500/40 bg-violet-500/12 font-medium text-violet-700 dark:text-violet-300"
                  : "border-zinc-200 bg-white text-zinc-600 hover:border-zinc-300 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300"
              }`}
            >
              localhost:{p.port}
            </button>
          ))}
        </div>
      )}

      {error && (
        <div className="border-b border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-[11.5px] text-amber-800 dark:text-amber-300">
          {error}
        </div>
      )}

      {/* Embedded preview frame */}
      <div className="flex min-h-0 flex-1 items-stretch justify-center overflow-auto bg-zinc-100/80 dark:bg-[#090A0D]">
        {activeUrl ? (
          <iframe
            key={`${activeUrl}#${reloadNonce}`}
            src={activeUrl}
            title="Localhost preview"
            sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals"
            style={{ width: frameWidth }}
            className="h-full border-0 bg-white shadow-sm transition-all"
          />
        ) : (
          <div className="flex flex-col items-center justify-center p-8 text-center text-xs text-zinc-500">
            <Globe className="mb-2 h-5 w-5 text-zinc-400" />
            <p className="font-medium text-zinc-800 dark:text-zinc-200">No local dev server detected</p>
            <p className="mt-1 max-w-xs">
              Start your app in the Terminals tab (e.g. <code className="rounded bg-zinc-200/70 px-1 dark:bg-zinc-800">npm run dev</code>) or enter a <code className="rounded bg-zinc-200/70 px-1 dark:bg-zinc-800">localhost</code> URL above.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
