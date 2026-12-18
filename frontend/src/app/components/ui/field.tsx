import { forwardRef, type SelectHTMLAttributes } from "react";
import { ChevronDown } from "lucide-react";
import { cn } from "./utils";

/** Shared look for text inputs, textareas and selects. */
export const fieldClass =
  "w-full min-w-0 rounded-md border border-line bg-surface-raised px-2.5 py-1.5 text-ui text-fg " +
  "placeholder:text-fg-subtle transition-colors hover:border-line-strong " +
  "focus-visible:border-focus-ring disabled:cursor-not-allowed disabled:opacity-50";

/** A container that looks like a field and shows focus when its inner input is focused. */
export const fieldShellClass =
  "flex items-center gap-1.5 rounded-md border border-line bg-surface-raised px-2.5 transition-colors " +
  "hover:border-line-strong focus-ring-within";

type SelectSize = "sm" | "md";
type SelectTone = "default" | "accent";

export type NativeSelectProps = Omit<SelectHTMLAttributes<HTMLSelectElement>, "size"> & {
  size?: SelectSize;
  tone?: SelectTone;
  wrapperClassName?: string;
};

/**
 * Native <select> with a consistent height, chevron and focus ring. Native keeps the
 * platform keyboard and screen-reader behaviour; only the look is shared.
 */
export const NativeSelect = forwardRef<HTMLSelectElement, NativeSelectProps>(function NativeSelect(
  { size = "sm", tone = "default", className, wrapperClassName, children, ...props },
  ref,
) {
  return (
    <span className={cn("relative inline-flex min-w-0 max-w-full", wrapperClassName)}>
      <select
        ref={ref}
        className={cn(
          "w-full min-w-0 appearance-none truncate rounded-md border pr-7 font-medium transition-colors",
          "disabled:cursor-not-allowed disabled:opacity-50",
          size === "sm" ? "h-7 pl-2.5 text-xs" : "h-8 pl-3 text-ui",
          tone === "accent"
            ? "border-accent-line bg-accent-soft text-accent-fg hover:border-accent-fg/50"
            : "border-line bg-surface-raised text-fg hover:border-line-strong",
          "[&_option]:bg-surface-raised [&_option]:text-fg [&_optgroup]:bg-surface-raised [&_optgroup]:text-fg-muted",
          className,
        )}
        {...props}
      >
        {children}
      </select>
      <ChevronDown
        aria-hidden
        className={cn(
          "pointer-events-none absolute right-2 top-1/2 size-3.5 -translate-y-1/2",
          tone === "accent" ? "text-accent-fg" : "text-fg-subtle",
        )}
      />
    </span>
  );
});
