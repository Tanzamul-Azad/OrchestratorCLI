import { forwardRef, type ButtonHTMLAttributes } from "react";
import { cn } from "./utils";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "accent" | "danger" | "link" | "inverse";
export type ButtonSize = "xs" | "sm" | "md" | "lg" | "icon-sm" | "icon";

const VARIANTS: Record<ButtonVariant, string> = {
  primary: "bg-accent-solid text-white shadow-xs hover:bg-accent-solid-hover",
  inverse: "bg-zinc-900 text-white hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white",
  secondary: "border border-line bg-surface-raised text-fg hover:border-line-strong hover:bg-surface-hover",
  ghost: "text-fg-muted hover:bg-surface-hover hover:text-fg",
  accent: "border border-accent-line bg-accent-soft text-accent-fg hover:bg-accent-soft/80 hover:border-accent-fg/40",
  danger: "border border-rose-500/30 bg-rose-500/10 text-rose-700 hover:bg-rose-500/20 dark:text-rose-300",
  link: "h-auto px-0 text-accent-fg underline-offset-4 hover:underline",
};

const SIZES: Record<ButtonSize, string> = {
  xs: "h-6 gap-1 rounded-sm px-2 text-2xs",
  sm: "h-7 gap-1.5 rounded-md px-2.5 text-xs",
  md: "h-8 gap-1.5 rounded-md px-3 text-ui",
  lg: "h-9 gap-2 rounded-md px-4 text-sm",
  "icon-sm": "size-7 rounded-md",
  icon: "size-8 rounded-md",
};

/** Class string for a button look, for elements that cannot use <Button> (labels, links). */
export function buttonClass(variant: ButtonVariant = "secondary", size: ButtonSize = "sm", className?: string) {
  return cn(
    "inline-flex shrink-0 select-none items-center justify-center whitespace-nowrap font-medium transition-colors",
    "disabled:pointer-events-none disabled:opacity-50 [&_svg]:shrink-0",
    SIZES[size],
    VARIANTS[variant],
    variant === "link" && "h-auto px-0",
    className,
  );
}

export type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: ButtonVariant;
  size?: ButtonSize;
};

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = "secondary", size = "sm", className, type = "button", ...props },
  ref,
) {
  return <button ref={ref} type={type} className={buttonClass(variant, size, className)} {...props} />;
});
