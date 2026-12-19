import type { ComponentType, ReactNode } from "react";
import { X } from "lucide-react";
import { cn } from "./utils";

/** Card / panel surface: raised background, hairline border, lg radius. */
export const cardClass = "rounded-lg border border-line bg-surface-raised";

/** Native <dialog> look. Use with showModal(); the backdrop comes from theme.css. */
export const dialogClass =
  "m-auto overflow-hidden rounded-2xl outline-none border border-line bg-surface-raised p-0 text-fg shadow-dialog " +
  "open:motion-safe:animate-in open:motion-safe:fade-in-0 open:motion-safe:zoom-in-[0.98] open:motion-safe:duration-150";

export function DialogHeader({
  title,
  titleId,
  icon: Icon,
  onClose,
  closeLabel = "Close",
  closeDisabled,
  children,
}: {
  title: ReactNode;
  titleId?: string;
  icon?: ComponentType<{ className?: string }>;
  onClose: () => void;
  closeLabel?: string;
  closeDisabled?: boolean;
  children?: ReactNode;
}) {
  return (
    <header className="flex shrink-0 items-center gap-2.5 border-b border-line px-5 py-3.5">
      {Icon && <Icon className="size-[18px] shrink-0 text-accent-fg" />}
      <h2 id={titleId} className="min-w-0 flex-1 truncate text-base font-semibold tracking-tight">
        {title}
      </h2>
      {children}
      <button
        type="button"
        aria-label={closeLabel}
        disabled={closeDisabled}
        onClick={onClose}
        className="-mr-1.5 inline-flex size-8 items-center justify-center rounded-md text-fg-subtle transition-colors hover:bg-surface-hover hover:text-fg disabled:opacity-50"
      >
        <X className="size-4" />
      </button>
    </header>
  );
}

export function DialogFooter({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <footer className={cn("flex shrink-0 items-center justify-end gap-2 border-t border-line bg-surface-sunken/60 px-5 py-3", className)}>
      {children}
    </footer>
  );
}

/** Underlined tab row used inside dialogs and panels. */
export function TabRow<T extends string>({
  tabs,
  value,
  onChange,
  className,
  label,
}: {
  tabs: readonly T[];
  value: T;
  onChange: (tab: T) => void;
  className?: string;
  label?: string;
}) {
  return (
    <div role="group" aria-label={label} className={cn("flex shrink-0 gap-1 border-b border-line px-5", className)}>
      {tabs.map((t) => (
        <button
          type="button"
          key={t}
          aria-pressed={t === value}
          onClick={() => onChange(t)}
          className={cn(
            "-mb-px border-b-2 px-2 py-2.5 text-ui transition-colors",
            t === value
              ? "border-accent-fg font-semibold text-fg"
              : "border-transparent text-fg-subtle hover:text-fg",
          )}
        >
          {t}
        </button>
      ))}
    </div>
  );
}

/** Segmented control (pill group) used for view switches and workspace tabs. */
export function Segmented<T extends string>({
  items,
  value,
  onChange,
  className,
  label,
  compactLabels,
}: {
  items: readonly { id: T; label: string; icon?: ComponentType<{ className?: string }>; badge?: ReactNode; title?: string }[];
  value: T;
  onChange: (id: T) => void;
  className?: string;
  label?: string;
  /** Hide text labels below the sm breakpoint (icons stay). */
  compactLabels?: boolean;
}) {
  return (
    <div role="group" aria-label={label} className={cn("inline-flex items-center gap-0.5 rounded-lg border border-line bg-surface-sunken p-0.5", className)}>
      {items.map(({ id, label: text, icon: Icon, badge, title }) => {
        const active = value === id;
        return (
          <button
            key={id}
            type="button"
            aria-pressed={active}
            aria-label={compactLabels ? text : undefined}
            title={title ?? text}
            onClick={() => onChange(id)}
            className={cn(
              "inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs transition-colors",
              active
                ? "bg-surface-raised font-semibold text-fg shadow-xs ring-1 ring-line"
                : "font-medium text-fg-subtle hover:bg-surface-hover hover:text-fg",
            )}
          >
            {Icon && <Icon className="size-3.5" />}
            <span className={compactLabels ? "hidden sm:inline" : undefined}>{text}</span>
            {badge}
          </button>
        );
      })}
    </div>
  );
}

/** Centered empty / loading / error state. */
export function EmptyState({
  icon: Icon,
  title,
  description,
  children,
  className,
  role,
}: {
  icon?: ComponentType<{ className?: string }>;
  title: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  className?: string;
  role?: "status" | "alert";
}) {
  return (
    <div role={role} className={cn("flex flex-col items-center justify-center gap-2 px-6 py-10 text-center", className)}>
      {Icon && (
        <span className="mb-1 inline-flex size-10 items-center justify-center rounded-xl border border-line bg-surface-sunken text-fg-subtle">
          <Icon className="size-5" />
        </span>
      )}
      <p className="text-sm font-semibold text-fg">{title}</p>
      {description && <p className="max-w-sm text-ui leading-relaxed text-fg-muted">{description}</p>}
      {children && <div className="mt-2 flex flex-wrap items-center justify-center gap-2">{children}</div>}
    </div>
  );
}

/** Small inline spinner that stays still under reduced motion. */
export function Spinner({ className }: { className?: string }) {
  return (
    <span
      aria-hidden
      className={cn("inline-block size-3.5 rounded-full border-2 border-current border-r-transparent motion-safe:animate-spin", className)}
    />
  );
}
