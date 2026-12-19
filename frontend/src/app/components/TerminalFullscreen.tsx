import { useEffect, useRef, useState } from "react";
import { useParams, useSearchParams } from "react-router";
import { AlertTriangle, RefreshCw } from "lucide-react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { apiFetch, wsPath } from "../lib/api";

export function TerminalFullscreen() {
  const params = useParams<{ runtimeId?: string; id?: string }>();
  const id = params.runtimeId ?? params.id;
  const [search] = useSearchParams();
  const name = search.get("name") ?? "terminal";
  const initialTokenRef = useRef<string | null>(search.get("token"));
  const runtimeId = Number(id);
  const [status, setStatus] = useState<"connecting" | "open" | "error" | "closed">(
    "connecting",
  );
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [ticket, setTicket] = useState<{ runtimeId: number; nonce: number; token: string } | null>(null);
  const [reconnectNonce, setReconnectNonce] = useState(0);

  const termContainer = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);

  // Strip the one-time WS token from the address bar and history after consuming it.
  useEffect(() => {
    try {
      const url = new URL(window.location.href);
      if (url.searchParams.has("token")) {
        url.searchParams.delete("token");
        const qs = url.searchParams.toString();
        window.history.replaceState(null, "", url.pathname + (qs ? `?${qs}` : "") + url.hash);
      }
    } catch {}
  }, []);

  useEffect(() => {
    if (!termContainer.current || Number.isNaN(runtimeId)) return;

    const term = new Terminal({
      cursorBlink: true,
      fontFamily: 'Menlo, Consolas, "Cascadia Mono", monospace',
      fontSize: 13,
      lineHeight: 1.42,
      scrollback: 8000,
      theme: {
        background: "#0B0D11",
        foreground: "#e4e4e7",
        cursor: "#c7adff",
      },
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
        if (wsRef.current?.readyState === WebSocket.OPEN) {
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
  }, [runtimeId]);

  useEffect(() => {
    let cancelled = false;
    const resolveToken = async () => {
      setStatus("connecting");
      setErrorMsg(null);
      if (!Number.isSafeInteger(runtimeId) || runtimeId < 1) {
        setStatus("error");
        setErrorMsg("Invalid runtime identifier.");
        return;
      }
      let token = reconnectNonce === 0 ? initialTokenRef.current : null;
      try {
        const res = await apiFetch('/runtimes/' + runtimeId + '/ws-token', {
          method: "POST",
          timeoutMs: 10_000,
        });
        if (res.status === 404) {
          token = null;
          throw new Error("This terminal session is no longer running.");
        }
        if (res.ok) {
          const data = await res.json();
          if (data.ws_url) token = new URL(data.ws_url, window.location.origin).searchParams.get("token");
        }
        if (!token) throw new Error("Unable to authorize the terminal. Try reconnecting.");
      } catch (error) {
        if (cancelled) return;
        if (!token) {
          setStatus("error");
          setErrorMsg(error instanceof Error ? error.message : "Could not connect to this terminal.");
          return;
        }
      }
      if (!cancelled) setTicket({ runtimeId, nonce: reconnectNonce, token });
    };
    void resolveToken();
    return () => {
      cancelled = true;
    };
  }, [runtimeId, reconnectNonce]);

  useEffect(() => {
    if (!ticket || ticket.runtimeId !== runtimeId || ticket.nonce !== reconnectNonce) return;
    const url = wsPath('/ws/terminals/' + runtimeId + '?token=' + encodeURIComponent(ticket.token));
    const ws = new WebSocket(url);
    wsRef.current = ws;

    const onDataHandler = (data: string) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "input", data }));
      }
    };

    // The terminal instance outlives this effect; dispose the input hook on
    // cleanup or every reconnect would stack another handler (doubled keys).
    let onDataDisposable: { dispose: () => void } | null = null;

    ws.onopen = () => {
      setStatus("open");
      setErrorMsg(null);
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
      onDataDisposable?.dispose();
      onDataDisposable = termRef.current?.onData(onDataHandler) ?? null;
    };

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        // A reconnect replays history. Wait for status before closing so the
        // final output of an already exited process can still be displayed.
        if (msg.type === "hello") termRef.current?.reset();
        const state = msg.type === "status" ? msg.state : null;
        if (state === "exited" || state === "killed" || state === "closed") {
          setErrorMsg("The terminal process exited.");
          ws.close(1000);
        }
        if (msg.type === "output" || msg.type === "ask.token") {
          termRef.current?.write(msg.data ?? msg.text ?? "");
        } else if (msg.type === "status") {
          termRef.current?.writeln(`\r\n[orch] status: ${msg.state}`);
        } else if (msg.type === "error") {
          setErrorMsg(String(msg.error ?? "Terminal error"));
          termRef.current?.writeln(`\r\n[orch] error: ${msg.error}`);
        }
      } catch {}
    };

    ws.onerror = () => {
      setStatus("error");
      setErrorMsg((prev) => prev || "Unable to connect to terminal WebSocket.");
    };
    ws.onclose = (ev) => {
      setStatus("closed");
      if (ev.code === 4404) {
        setErrorMsg("Terminal runtime no longer exists.");
      } else if (ev.code === 4403) {
        setErrorMsg("WebSocket token expired or unauthorized. Click Reconnect to mint a fresh token.");
      }
    };

    return () => {
      try {
        onDataDisposable?.dispose();
      } catch {}
      onDataDisposable = null;
      ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
      try {
        ws.close();
      } catch {}
      wsRef.current = null;
    };
  }, [runtimeId, ticket, reconnectNonce]);

  const handleReconnect = () => {
    setErrorMsg(null);
    setReconnectNonce((n) => n + 1);
  };

  return (
    <div className="flex h-screen w-screen flex-col bg-[#0B0D11] text-zinc-100">
      <header className="flex items-center justify-between border-b border-white/10 px-4 py-2">
        <div>
          <div className="text-ui text-white">{name}</div>
          <div className="font-mono text-2xs text-zinc-500">
            runtime {id} · {status}
          </div>
        </div>
        {(status === "closed" || status === "error") && (
          <button
            type="button"
            onClick={handleReconnect}
            className="inline-flex items-center gap-1.5 rounded-md border border-white/15 bg-white/10 px-2.5 py-1 text-xs font-medium text-white hover:bg-white/20"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Reconnect
          </button>
        )}
      </header>
      {(status === "closed" || status === "error") && (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 border-b border-amber-500/30 bg-amber-500/10 px-4 py-2 text-xs text-amber-200"
        >
          <span className="flex items-center gap-2">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-400" />
            {errorMsg || (status === "error" ? "Terminal connection encountered an error." : "Terminal disconnected.")}
          </span>
          <button
            type="button"
            onClick={handleReconnect}
            className="inline-flex shrink-0 items-center gap-1 rounded border border-amber-400/40 bg-amber-400/15 px-2 py-0.5 text-2xs font-medium text-amber-100 hover:bg-amber-400/25"
          >
            <RefreshCw className="h-3 w-3" />
            Reconnect
          </button>
        </div>
      )}
      <div ref={termContainer} className="min-h-0 flex-1 p-2" />
    </div>
  );
}
