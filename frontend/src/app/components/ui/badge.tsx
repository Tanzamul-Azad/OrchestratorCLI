import type { HTMLAttributes } from "react";
import { cn } from "./utils";

export type BadgeTone = "neutral" | "accent" | "success" | "warning" | "danger" | "info";

const TONES: Record<BadgeTone, string> = {
  neutral: "border-line bg-surface-sunken text-fg-muted",
  accent: "border-accent-line bg-accent-soft text-accent-fg",
  success: "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  warning: "border-amber-500/35 bg-amber-500/10 text-amber-800 dark:text-amber-300",
  danger: "border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300",
  info: "border-sky-500/30 bg-sky-500/10 text-sky-800 dark:text-sky-300",
};

export function badgeClass(tone: BadgeTone = "neutral", className?: string) {
  return cn(
    "inline-flex h-5 shrink-0 items-center gap-1 whitespace-nowrap rounded-sm border px-1.5 text-2xs font-medium leading-none [&_svg]:size-3",
    TONES[tone],
    className,
  );
}

export function Badge({ tone = "neutral", className, ...props }: HTMLAttributes<HTMLSpanElement> & { tone?: BadgeTone }) {
  return <span className={badgeClass(tone, className)} {...props} />;
}

/** Keyboard shortcut chip. Pass labels already formatted with formatShortcut(). */
export function Kbd({ className, ...props }: HTMLAttributes<HTMLElement>) {
  return (
    <kbd
      className={cn(
        "inline-flex h-5 items-center rounded-xs border border-line bg-surface-sunken px-1.5 font-mono text-2xs leading-none text-fg-subtle",
        className,
      )}
      {...props}
    />
  );
}
