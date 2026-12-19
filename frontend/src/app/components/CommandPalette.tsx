import { useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import {
  ArrowRight,
  Columns2,
  Cpu,
  Layers,
  Moon,
  Plug,
  Search,
  Settings as SettingsIcon,
  Sun,
  Workflow,
  MessageSquare,
} from "lucide-react";
import { toast } from "sonner";
import { apiFetch, healthCheckUrl } from "../lib/api";
import { formatShortcut } from "../lib/shortcuts";
import { useTheme } from "./theme";
import { type View } from "./TopBar";
import { Kbd } from "./ui/badge";

export type Cmd = {
  id: string;
  label: string;
  hint?: string;
  group: string;
  icon: typeof Plug;
  run: () => void;
};

export function CommandPalette({
  open,
  onClose,
  onView,
  onOpenSettingsTab,
  onNewChat,
}: {
  open: boolean;
  onClose: () => void;
  onView: (v: View) => void;
  onOpenSettingsTab?: (tab: string) => void;
  onNewChat?: () => void | Promise<void>;
}) {
  const { theme, toggle } = useTheme();
  const [q, setQ] = useState("");
  const [selected, setSelected] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const items: Cmd[] = useMemo(
    () => [
      { id: "split", label: "Open workspace", hint: formatShortcut("⌘ ⇧ 2"), group: "Navigate", icon: Columns2, run: () => onView("split") },
      { id: "chat", label: "Open chat", hint: formatShortcut("⌘ ⇧ 1"), group: "Navigate", icon: MessageSquare, run: () => onView("chat") },
      { id: "new", label: "New chat", hint: formatShortcut("⌘ ⇧ N"), group: "Navigate", icon: MessageSquare, run: () => { void onNewChat?.(); onClose(); } },
      { id: "proc", label: "Open Monitor", hint: formatShortcut("⌘ ⇧ P"), group: "Navigate", icon: Workflow, run: () => onView("processes") },
      { id: "set", label: "Open settings", hint: formatShortcut("⌘ ,"), group: "Navigate", icon: SettingsIcon, run: () => onView("settings") },
      { id: "theme", label: `Switch to ${theme === "dark" ? "light" : "dark"} theme`, group: "Appearance", icon: theme === "dark" ? Sun : Moon, run: () => toggle() },
      { id: "health", label: "Check backend health", group: "Setup", icon: Plug, run: () => { void apiFetch(healthCheckUrl()).then((r) => (r.ok ? toast.success("Backend healthy") : toast.error(`Backend error (${r.status})`))).catch(() => toast.error("Backend unreachable")); onClose(); } },
      { id: "orch", label: "Orchestrator settings", group: "Setup", icon: Cpu, run: () => (onOpenSettingsTab ? onOpenSettingsTab("orchestrator") : onView("settings")) },
      { id: "ctx", label: "Workspace context", group: "Setup", icon: Layers, run: () => onOpenSettingsTab ? onOpenSettingsTab("context") : onView("processes") },
    ],
    [theme, toggle, onView, onOpenSettingsTab, onNewChat, onClose]
  );

  useEffect(() => {
    if (open) {
      setQ("");
      setSelected(0);
      const previous = document.activeElement;
      const frame = requestAnimationFrame(() => inputRef.current?.focus());
      return () => {
        cancelAnimationFrame(frame);
        if (previous instanceof HTMLElement) previous.focus();
      };
    }
  }, [open]);

  const filtered = items.filter((i) => i.label.toLowerCase().includes(q.toLowerCase()));
  const groups = filtered.reduce<Record<string, Cmd[]>>((acc, c) => {
    (acc[c.group] ||= []).push(c);
    return acc;
  }, {});
  // Render order (grouped) so ArrowUp/Down matches what's on screen.
  const ordered = Object.values(groups).flat();

  useEffect(() => {
    setSelected(0);
  }, [q]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented) return;
      if (e.key === "Escape") {
        onClose();
      } else if (e.target !== inputRef.current) {
        return;
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        setSelected((s) => Math.max(0, Math.min(s + 1, ordered.length - 1)));
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setSelected((s) => Math.max(s - 1, 0));
      } else if (e.key === "Enter") {
        e.preventDefault();
        const cmd = ordered[selected];
        if (cmd) {
          cmd.run();
          onClose();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose, ordered, selected]);

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          onClick={onClose}
          className="fixed inset-0 z-[80] flex items-start justify-center bg-zinc-950/50 px-4 pt-[16vh]"
        >
          <motion.div
            initial={{ opacity: 0, y: -10, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -10, scale: 0.98 }}
            transition={{ duration: 0.14 }}
            role="dialog"
            aria-modal="true"
            aria-label="Command palette"
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-xl overflow-hidden rounded-2xl border border-line bg-surface-raised shadow-dialog"
          >
            <div className="flex items-center gap-2.5 border-b border-line px-4">
              <Search className="size-4 text-fg-subtle" />
              <input
                ref={inputRef}
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder="Type a command or search…"
                aria-label="Search commands"
                className="h-12 flex-1 bg-transparent text-sm text-fg outline-none placeholder:text-fg-subtle"
              />
              <Kbd>Esc</Kbd>
            </div>
            <div className="max-h-[60vh] overflow-y-auto p-2 scrollbar-thin">
              {Object.entries(groups).map(([g, items]) => (
                <div key={g} className="mb-1">
                  <div className="px-2 pb-1 pt-2 text-2xs font-semibold uppercase tracking-wider text-fg-subtle">
                    {g}
                  </div>
                  {items.map((c) => (
                    <button
                      key={c.id}
                      onClick={() => {
                        c.run();
                        onClose();
                      }}
                      onMouseEnter={() => setSelected(ordered.indexOf(c))}
                      aria-current={ordered.indexOf(c) === selected ? "true" : undefined}
                      className={`flex h-9 w-full items-center gap-2.5 rounded-md px-2 text-left text-ui text-fg transition-colors ${
                        ordered.indexOf(c) === selected
                          ? "bg-surface-selected"
                          : "hover:bg-surface-hover"
                      }`}
                    >
                      <c.icon className="size-4 text-fg-subtle" />
                      <span className="flex-1">{c.label}</span>
                      {c.hint && <Kbd>{c.hint}</Kbd>}
                      <ArrowRight className={`size-3.5 text-fg-subtle ${ordered.indexOf(c) === selected ? "opacity-100" : "opacity-0"}`} />
                    </button>
                  ))}
                </div>
              ))}
              {filtered.length === 0 && (
                <div role="status" className="px-3 py-10 text-center text-ui text-fg-subtle">
                  No matches for “{q}”
                </div>
              )}
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
