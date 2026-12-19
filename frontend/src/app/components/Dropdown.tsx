import { useEffect, useState, useRef, useLayoutEffect } from "react";
import { createPortal } from "react-dom";
import { motion, AnimatePresence } from "motion/react";
import { Check, ChevronDown } from "lucide-react";

export function Dropdown<T extends string>({
  value,
  options,
  labels,
  onChange,
  mono = true,
  className = "",
}: {
  value: T;
  options: readonly T[];
  labels?: Record<string, string>;
  onChange: (v: T) => void;
  mono?: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [rect, setRect] = useState<{
    top?: number;
    bottom?: number;
    left: number;
    width: number;
    maxHeight: number;
    above: boolean;
  } | null>(null);

  // Move focus into the list when it opens so arrow keys work immediately.
  useEffect(() => {
    if (!open) return;
    const id = requestAnimationFrame(() => {
      const menu = menuRef.current;
      if (!menu) return;
      const selected = menu.querySelector<HTMLButtonElement>('[aria-selected="true"]');
      (selected ?? menu.querySelector<HTMLButtonElement>('[role="option"]'))?.focus();
    });
    return () => cancelAnimationFrame(id);
  }, [open]);

  const closeAndRefocus = () => {
    setOpen(false);
    btnRef.current?.focus();
  };

  const onMenuKeyDown = (e: React.KeyboardEvent) => {
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]') ?? [],
    );
    const idx = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeAndRefocus();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      items[Math.min(idx + 1, items.length - 1)]?.focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      items[Math.max(idx - 1, 0)]?.focus();
    } else if (e.key === "Home") {
      e.preventDefault();
      items[0]?.focus();
    } else if (e.key === "End") {
      e.preventDefault();
      items[items.length - 1]?.focus();
    } else if (e.key === "Tab") {
      setOpen(false);
    }
  };

  useLayoutEffect(() => {
    if (!open) return;
    const update = (event?: Event) => {
      if (event?.target instanceof Node && menuRef.current?.contains(event.target)) return;
      const r = btnRef.current?.getBoundingClientRect();
      if (!r) return;
      const estimatedHeight = Math.min(options.length * 32 + 12, window.innerHeight * 0.6);
      const spaceBelow = window.innerHeight - r.bottom - 8;
      const spaceAbove = r.top - 8;
      const above = spaceBelow < estimatedHeight && spaceAbove > spaceBelow;
      const maxHeight = Math.max(
        100,
        Math.min(window.innerHeight * 0.6, above ? spaceAbove - 4 : spaceBelow - 4),
      );
      setRect(
        above
          ? {
              bottom: window.innerHeight - r.top + 4,
              left: Math.max(8, Math.min(r.left, window.innerWidth - r.width - 8)),
              width: Math.min(r.width, window.innerWidth - 16),
              maxHeight,
              above: true,
            }
          : {
              top: r.bottom + 4,
              left: Math.max(8, Math.min(r.left, window.innerWidth - r.width - 8)),
              width: Math.min(r.width, window.innerWidth - 16),
              maxHeight,
              above: false,
            },
      );
    };
    update();
    window.addEventListener("scroll", update, true);
    window.addEventListener("resize", update);
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (btnRef.current?.contains(target) || menuRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => {
      window.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
      document.removeEventListener("mousedown", onDown);
    };
  }, [open, options.length]);

  return (
    <div className={`relative ${className}`}>
      <button
        ref={btnRef}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            setOpen(true);
          } else if (e.key === "Escape" && open) {
            e.preventDefault();
            setOpen(false);
          }
        }}
        className={`flex w-full items-center justify-between gap-2 rounded-md border border-zinc-200/70 bg-white/60 px-2.5 py-1.5 text-xs text-zinc-700 transition hover:bg-white dark:border-white/[0.07] dark:bg-white/[0.02] dark:text-zinc-300 dark:hover:bg-white/[0.05] ${
          mono ? "font-mono" : ""
        }`}
      >
        <span className="truncate">{labels?.[value] ?? value}</span>
        <ChevronDown className={`h-3 w-3 shrink-0 text-fg-subtle transition ${open ? "rotate-180" : ""}`} />
      </button>
      {typeof document !== "undefined" &&
        createPortal(
          <AnimatePresence>
            {open && rect && (
              <motion.div
                ref={menuRef}
                role="listbox"
                onKeyDown={onMenuKeyDown}
                initial={{ opacity: 0, y: rect.above ? 4 : -4 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: rect.above ? 4 : -4 }}
                transition={{ duration: 0.12 }}
                style={{
                  position: "fixed",
                  top: rect.top,
                  bottom: rect.bottom,
                  left: rect.left,
                  width: rect.width,
                  maxHeight: rect.maxHeight,
                }}
                className="z-[1000] overflow-y-auto rounded-md border border-zinc-200 bg-white p-1 shadow-xl dark:border-white/10 dark:bg-zinc-950"
              >
                {options.map((o) => (
                  <button
                    key={o}
                    type="button"
                    role="option"
                    aria-selected={o === value}
                    onClick={() => {
                      onChange(o);
                      closeAndRefocus();
                    }}
                    className={`flex w-full items-center justify-between rounded px-2 py-1.5 text-xs transition hover:bg-surface-hover ${
                      mono ? "font-mono" : ""
                    } ${o === value ? "text-accent-fg font-medium" : "text-fg-muted"}`}
                  >
                    {labels?.[o] ?? o}
                    {o === value && <Check className="h-3 w-3" />}
                  </button>
                ))}
              </motion.div>
            )}
          </AnimatePresence>,
          document.body,
        )}
    </div>
  );
}
