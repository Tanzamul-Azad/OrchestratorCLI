import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { motion, AnimatePresence } from "motion/react";
import { Mic, MicOff, Square, X } from "lucide-react";
import { toast } from "sonner";
import { formatShortcut } from "../lib/shortcuts";

type Props = {
  onTranscript: (text: string) => void;
  disabled?: boolean;
  insertIntoDraft?: boolean;
};

export function VoiceButton({ onTranscript, disabled, insertIntoDraft }: Props) {
  const [recording, setRecording] = useState(false);
  const [supported, setSupported] = useState(true);
  const [partial, setPartial] = useState("");
  const recRef = useRef<any>(null);
  const partialRef = useRef("");
  const onTranscriptRef = useRef(onTranscript);
  const startedAt = useRef<number>(0);
  const [duration, setDuration] = useState(0);

  onTranscriptRef.current = onTranscript;

  useEffect(() => {
    const SR =
      (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SR) {
      setSupported(false);
    }
  }, []);

  useEffect(() => {
    return () => {
      const rec = recRef.current;
      recRef.current = null;
      try { rec?.abort(); } catch {}
    };
  }, []);

  useEffect(() => {
    if (!recording) return;
    startedAt.current = Date.now();
    setDuration(0);
    const id = setInterval(() => setDuration((Date.now() - startedAt.current) / 1000), 100);
    return () => clearInterval(id);
  }, [recording]);

  // ⌘/Ctrl+Shift+V toggles dictation (documented in Settings > Shortcuts).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.repeat || disabled) return;
      if (recording && e.key === "Escape") {
        e.preventDefault();
        cancel();
        return;
      }
      if (e.target instanceof Element && e.target.closest(".xterm")) return;
      if (supported && (e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "v") {
        e.preventDefault();
        if (recording) stop();
        else if (supported) start();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recording, supported, disabled]);

  const start = () => {
    const SR =
      (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SR) {
      setSupported(false);
      toast.error("Voice dictation is not supported in this environment.");
      return;
    }

    if (disabled || recRef.current) return;
    partialRef.current = "";
    setPartial("");
    setDuration(0);

    const rec = new SR();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = "en-US";
    rec.onresult = (e: any) => {
      if (recRef.current !== rec) return;
      let final = "";
      let interim = "";
      for (let i = 0; i < e.results.length; i++) {
        const result = e.results[i];
        const t = result?.[0]?.transcript ?? "";
        if (result?.isFinal) {
          final += (final && !final.endsWith(" ") && !t.startsWith(" ") ? " " : "") + t;
        } else {
          interim += (interim && !interim.endsWith(" ") && !t.startsWith(" ") ? " " : "") + t;
        }
      }
      const text = [final.trim(), interim.trim()].filter(Boolean).join(" ");
      partialRef.current = text;
      setPartial(text);
    };
    // A cancelled/failed recognizer can still emit result and end after a new
    // recording starts. Only the recognizer that owns the session may submit.
    rec.onend = () => {
      if (recRef.current === rec) sendNow();
    };
    rec.onerror = (e: any) => {
      if (recRef.current !== rec) return;
      reset();
      if (e?.error === "aborted") return;
      let errorMsg = "Speech recognition error occurred.";
      if (e.error === "not-allowed") {
        errorMsg = "Microphone access denied. Please check your browser/system microphone permissions.";
      } else if (e.error === "no-speech") {
        errorMsg = "No speech detected. Please try speaking again.";
      } else if (e.error === "audio-capture") {
        errorMsg = "No microphone found or audio capture failed.";
      } else if (e.error === "network") {
        errorMsg = "Network communication error. Check your connection.";
      } else if (e.error) {
        errorMsg = `Speech recognition failed: ${e.error}`;
      }
      toast.error(errorMsg);
    };
    try {
      recRef.current = rec;
      setRecording(true);
      rec.start();
    } catch {
      recRef.current = null;
      setRecording(false);
      toast.error("Could not start voice dictation.");
    }
  };

  const reset = () => {
    const rec = recRef.current;
    recRef.current = null;
    partialRef.current = "";
    setPartial("");
    setRecording(false);
    return rec;
  };

  const cancel = () => {
    const rec = reset();
    try { rec?.abort(); } catch {}
  };

  const sendNow = () => {
    const transcript = partialRef.current.trim();
    const rec = reset();
    if (!rec) return;
    try { rec.stop(); } catch {}
    if (transcript) onTranscriptRef.current(transcript);
  };

  const stop = () => {
    try { recRef.current?.stop(); } catch { cancel(); }
  };

  useEffect(() => {
    if (disabled) cancel();
  }, [disabled]);

  return (
    <>
      <button
        type="button"
        title={supported ? `Voice dictation (${formatShortcut("⌘ ⇧ V")})` : "Voice dictation not supported in this browser"}
        disabled={!supported || disabled}
        onClick={supported ? (recording ? stop : start) : undefined}
        aria-label={recording ? "Stop voice dictation" : "Voice dictation"}
        aria-pressed={recording}
        className={`relative flex size-8 items-center justify-center rounded-md border transition-colors ${
          recording
            ? "border-rose-600 bg-rose-600 text-white"
            : !supported
            ? "cursor-not-allowed border-transparent text-fg-subtle opacity-50"
            : "border-transparent text-fg-muted hover:bg-surface-hover hover:text-fg"
        }`}
      >
        {recording ? (
          <Square className="h-3.5 w-3.5 fill-current" />
        ) : supported ? (
          <Mic className="h-4 w-4" />
        ) : (
          <MicOff className="h-4 w-4" />
        )}
        {recording && (
          <span className="absolute -inset-1 rounded-lg border border-rose-400/40 motion-safe:animate-ping" />
        )}
      </button>

      {typeof document !== "undefined" &&
        createPortal(
          <AnimatePresence>
            {recording && (
              <motion.div
                initial={{ opacity: 0, y: 12, scale: 0.98 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: 12, scale: 0.98 }}
                className="fixed bottom-32 left-1/2 z-50 w-[min(560px,calc(100vw-3rem))] -translate-x-1/2 overflow-hidden rounded-xl border border-line bg-surface-raised shadow-popover"
              >
                <div className="flex items-center justify-between border-b border-zinc-200/70 px-4 py-2.5 dark:border-white/[0.06]">
                  <div className="flex items-center gap-2">
                    <span className="relative flex h-2 w-2">
                      <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-rose-400 opacity-75" />
                      <span className="relative inline-flex h-2 w-2 rounded-full bg-rose-500" />
                    </span>
                    <span className="font-medium text-2xs tracking-[0.22em] text-rose-600 dark:text-rose-400">
                      recording
                    </span>
                    <span className="font-mono text-2xs text-fg-subtle">
                      {duration.toFixed(1)}s
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={cancel}
                    className="rounded-md border border-zinc-200/70 bg-white px-2 py-1 text-xs text-zinc-700 hover:bg-zinc-50 dark:border-white/[0.07] dark:bg-white/[0.02] dark:text-zinc-300"
                  >
                    <X className="inline h-3 w-3" /> Cancel
                  </button>
                </div>
                <div className="flex items-center gap-1 px-6 py-5">
                  {Array.from({ length: 36 }).map((_, i) => (
                    <span
                      key={i}
                      className="block w-1 rounded-full bg-accent-solid"
                      style={{
                        height: `${20 + Math.abs(Math.sin((Date.now() / 120 + i) * 0.6)) * 28}px`,
                        animation: `wave 0.${4 + (i % 6)}s ease-in-out ${i * 0.04}s infinite`,
                        transformOrigin: "center",
                      }}
                    />
                  ))}
                </div>
                <div className="border-t border-zinc-200/70 px-4 py-3 dark:border-white/[0.06]">
                  <div className="font-medium text-2xs tracking-[0.2em] text-fg-subtle">
                    transcript
                  </div>
                  <div className="mt-1 max-h-40 min-h-[24px] overflow-y-auto text-ui text-fg">
                    {partial || (
                      <span className="text-fg-subtle">listening…</span>
                    )}
                  </div>
                </div>
                <div className="flex items-center justify-end gap-2 border-t border-zinc-200/70 bg-zinc-50/60 px-4 py-2 dark:border-white/[0.06] dark:bg-black/30">
                  <button
                    type="button"
                    onClick={sendNow}
                    disabled={!partial.trim()}
                    className="rounded-md bg-zinc-900 px-3 py-1.5 text-xs text-white hover:bg-zinc-800 disabled:opacity-40 dark:bg-white dark:text-zinc-900"
                  >
                    {insertIntoDraft ? "Insert into draft" : "Send transcript"}
                  </button>
                </div>
              </motion.div>
            )}
          </AnimatePresence>,
          document.body,
        )}
    </>
  );
}
