import { useCallback, useEffect, useRef, useState } from "react";
import {
  ExternalLink,
  Globe,
  Monitor,
  RefreshCw,
  Smartphone,
  Tablet,
} from "lucide-react";
import { apiFetch } from "../lib/api";
import { localPreviewUrl } from "../lib/studioText";
import { usePolling } from "../lib/usePolling";

type DetectedPort = { port: number; url: string };

function getSelfPort(): number | null {
  if (typeof window === "undefined") return null;
  const p = Number(window.location.port || (window.location.protocol === "https:" ? 443 : 80));
  return Number.isInteger(p) && p > 0 ? p : null;
}

export function PreviewPanel({ visible = true }: { visible?: boolean }) {
  const [ports, setPorts] = useState<DetectedPort[]>([]);
  const [urlInput, setUrlInput] = useState("http://localhost:3000");
  const [activeUrl, setActiveUrl] = useState<string>("");
  const [reloadNonce, setReloadNonce] = useState(0);
  const [viewport, setViewport] = useState<"desktop" | "tablet" | "mobile">("desktop");
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const manualInput = useRef(false);
  const scanAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      scanAbortRef.current?.abort();
    };
  }, []);

  const scanPorts = useCallback(async (autoSelect = false, externalSignal?: AbortSignal) => {
    let localCtrl: AbortController | null = null;
    let signal = externalSignal;
    if (!signal) {
      scanAbortRef.current?.abort();
      localCtrl = new AbortController();
      scanAbortRef.current = localCtrl;
      signal = localCtrl.signal;
    }
    setScanning(true);
    try {
      const selfPort = getSelfPort();
      const qs = selfPort ? `?exclude_port=${selfPort}` : "";
      const res = await apiFetch(`/workspace/preview/ports${qs}`, {
        cache: "no-store",
        timeoutMs: 4000,
        signal,
      });
      if (!res.ok || signal.aborted) return;
      const data = await res.json();
      if (signal.aborted) return;
      const found: DetectedPort[] = (Array.isArray(data.ports) ? data.ports : []).filter(
        (p: DetectedPort) => p.port !== selfPort && !!localPreviewUrl(p.url, selfPort),
      );
      setPorts(found);
      if (autoSelect && !manualInput.current && found.length > 0) {
        setUrlInput(found[0].url);
        setActiveUrl(found[0].url);
        setError(null);
      }
    } catch {
      // ignore transient probe failures
    } finally {
      if (!signal.aborted) setScanning(false);
    }
  }, []);

  // Lightly poll for newly started dev servers while Preview is visible and no URL is active.
  usePolling(
    (signal) => scanPorts(true, signal),
    6_000,
    visible && activeUrl === "",
  );

  const navigate = (raw: string) => {
    manualInput.current = true;
    const normalized = localPreviewUrl(raw, getSelfPort());
    if (!normalized) {
      setError("Enter a local web address on a different port, such as http://localhost:3000.");
      return;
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
          <Globe className="h-3.5 w-3.5 shrink-0 text-fg-subtle" />
          <input
            value={urlInput}
            aria-label="Local preview URL"
            onChange={(e) => {
              manualInput.current = !!e.target.value;
              setUrlInput(e.target.value);
              setError(null);
            }}
            placeholder="http://localhost:3000"
            className="min-w-0 flex-1 bg-transparent font-mono text-xs text-zinc-800 outline-none dark:text-zinc-200"
          />
          <button
            type="submit"
            className="rounded bg-zinc-900 px-2 py-0.5 text-2xs font-medium text-white hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900"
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
                  : "text-fg-subtle hover:text-zinc-700 dark:hover:text-zinc-200"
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
            void scanPorts(!activeUrl);
            if (activeUrl) setReloadNonce((n) => n + 1);
          }}
          className="rounded border border-zinc-200 bg-white p-1.5 text-fg-subtle hover:bg-zinc-50 hover:text-zinc-900 dark:border-zinc-800 dark:bg-zinc-900 dark:hover:text-zinc-100"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${scanning ? "animate-spin" : ""}`} />
        </button>

        {activeUrl && (
          <a
            href={activeUrl}
            target="_blank"
            rel="noopener noreferrer"
            title="Open in external browser"
            className="rounded border border-zinc-200 bg-white p-1.5 text-fg-subtle hover:bg-zinc-50 hover:text-zinc-900 dark:border-zinc-800 dark:bg-zinc-900 dark:hover:text-zinc-100"
          >
            <ExternalLink className="h-3.5 w-3.5" />
          </a>
        )}
      </div>

      {/* Detected running local servers */}
      {ports.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 border-b border-zinc-200 bg-zinc-50/60 px-3 py-1.5 text-xs dark:border-zinc-800 dark:bg-[#111318]">
          <span className="text-fg-subtle">Detected:</span>
          {ports.map((p) => (
            <button
              key={p.port}
              type="button"
              onClick={() => navigate(p.url)}
              className={`rounded-md border px-2 py-0.5 font-mono text-2xs transition ${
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
        <div className="border-b border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-800 dark:text-amber-300">
          {error}
        </div>
      )}

      {/* Embedded preview frame */}
      <div className="flex min-h-0 flex-1 items-stretch justify-center overflow-auto bg-zinc-100/80 dark:bg-[#090A0D]">
        {activeUrl ? (
          <iframe
            referrerPolicy="no-referrer"
            key={`${activeUrl}#${reloadNonce}`}
            src={activeUrl}
            title="Localhost preview"
            sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads"
            style={{ width: frameWidth }}
            className="h-full shrink-0 border-0 bg-white shadow-sm transition-all"
          />
        ) : (
          <div className="flex flex-col items-center justify-center p-8 text-center text-xs text-fg-subtle">
            <Globe className="mb-2 h-5 w-5 text-fg-subtle" />
            <p className="font-medium text-fg">No local dev server detected</p>
            <p className="mt-1 max-w-xs">
              Start your app in the Terminals tab (e.g. <code className="rounded bg-zinc-200/70 px-1 dark:bg-zinc-800">npm run dev</code>) or enter a <code className="rounded bg-zinc-200/70 px-1 dark:bg-zinc-800">localhost</code> URL above.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
