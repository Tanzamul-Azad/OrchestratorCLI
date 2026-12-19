const rawApiBase = (import.meta.env.VITE_API_BASE as string | undefined)?.trim() || "/api";
const isAbsoluteApiBase = rawApiBase.startsWith("http://") || rawApiBase.startsWith("https://");
const normalizedApiBase = rawApiBase.endsWith("/") && rawApiBase.length > 1
  ? rawApiBase.slice(0, -1)
  : rawApiBase;

export function apiPath(path: string): string {
  if (path.startsWith("http://") || path.startsWith("https://")) {
    return path;
  }
  if (isAbsoluteApiBase) {
    return `${normalizedApiBase}${path.startsWith("/") ? path : `/${path}`}`;
  }
  const prefixedApiBase = normalizedApiBase.startsWith("/") ? normalizedApiBase : `/${normalizedApiBase}`;
  return `${prefixedApiBase}${path.startsWith("/") ? path : `/${path}`}`;
}

/**
 * Build a fully-qualified WebSocket URL for a given backend path
 * (e.g. wsPath("/ws/terminals/12") -> "ws://localhost:5173/ws/terminals/12").
 * Vite's dev proxy forwards /ws to the FastAPI server.
 */
export function wsPath(path: string): string {
  const p = path.startsWith("/") ? path : `/${path}`;
  
  // FE-08: Support custom WebSocket base URLs from VITE_WS_BASE
  const envWsBase = (import.meta.env.VITE_WS_BASE as string | undefined)?.trim();
  if (envWsBase) {
    const base = envWsBase.endsWith("/") ? envWsBase.slice(0, -1) : envWsBase;
    return `${base}${p}`;
  }

  if (typeof window === "undefined") return p;
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  if (isAbsoluteApiBase) {
    try {
      const url = new URL(normalizedApiBase);
      const wsProto = url.protocol === "https:" ? "wss:" : "ws:";
      return `${wsProto}//${url.host}${p}`;
    } catch {
      return `${proto}//${window.location.host}${p}`;
    }
  }
  return `${proto}//${window.location.host}${p}`;
}

/** Health check URL — `/health` is proxied by Vite and always registered on FastAPI. */
export function healthCheckUrl(): string {
  return "/health";
}

/** @deprecated use healthCheckUrl() */
export const healthPath = healthCheckUrl();

const DEFAULT_FETCH_MS = 8000;

/** fetch() with an AbortSignal timeout so hung backends surface errors in the UI.
 *  When the caller also provides a signal (e.g. component-unmount abort), both are
 *  combined via AbortSignal.any() so neither timeout nor cancellation is silently dropped.
 */
export function apiFetch(
  path: string,
  init?: RequestInit & { timeoutMs?: number },
): Promise<Response> {
  const { timeoutMs = DEFAULT_FETCH_MS, ...rest } = init ?? {};

  // Build the timeout signal only if AbortSignal.timeout is available (modern browsers).
  const timeoutSignal =
    typeof AbortSignal !== "undefined" && "timeout" in AbortSignal
      ? AbortSignal.timeout(timeoutMs)
      : undefined;

  let signal: AbortSignal | undefined;
  if (rest.signal && timeoutSignal) {
    // Combine caller's cancellation signal with the built-in timeout so that
    // neither is silently dropped (fixes §6.2 / GF-014).
    signal =
      "any" in AbortSignal
        ? (AbortSignal as unknown as { any: (sigs: AbortSignal[]) => AbortSignal }).any([
            rest.signal,
            timeoutSignal,
          ])
        : timeoutSignal; // Fallback: keep timeout as the signal if .any() unavailable
  } else {
    signal = rest.signal ?? timeoutSignal;
  }

  return fetch(apiPath(path), { ...rest, signal });
}

export function isAbortError(err: unknown): boolean {
  return (
    err instanceof DOMException &&
    (err.name === "AbortError" || err.name === "TimeoutError")
  );
}

/** Parse SSE `data:` lines from a streaming orchestrator chat response. */
export async function readSseJsonStream(
  res: Response,
  onEvent: (payload: Record<string, unknown>) => void,
): Promise<void> {
  const reader = res.body?.getReader();
  if (!reader) throw new Error("No response body");
  const decoder = new TextDecoder();
  let buffer = "";

  const emit = (payload: string) => {
    if (!payload || payload === "[DONE]") return true;
    let event: unknown;
    try {
      event = JSON.parse(payload);
    } catch {
      return false;
    }
    if (event && typeof event === "object" && !Array.isArray(event)) {
      onEvent(event as Record<string, unknown>);
    }
    return true;
  };

  const emitBlock = (block: string) => {
    const lines = block.split("\n").filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart());
    // SSE joins data fields with a newline. Also tolerate older servers
    // that omit blank separators between independent JSON objects.
    if (!emit(lines.join("\n")) && lines.length > 1) lines.forEach(emit);
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      // Keep a trailing CR until we can distinguish CR from split CRLF.
      const pendingCR = !done && buffer.endsWith("\r");
      const complete = pendingCR ? buffer.slice(0, -1) : buffer;
      const parts = complete.replace(/\r\n?/g, "\n").split("\n\n");
      buffer = (parts.pop() ?? "") + (pendingCR ? "\r" : "");
      for (const part of parts) emitBlock(part);
      if (done) {
        if (buffer.trim()) emitBlock(buffer);
        break;
      }
    }
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}
