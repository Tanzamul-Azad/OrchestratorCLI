import {
  cloneElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { cn } from "./utils";

type Pos = { top: number; left: number; placement: "top" | "bottom" };

function useAnchoredTip(delay = 350) {
  const anchor = useRef<HTMLElement | null>(null);
  const timer = useRef<number | null>(null);
  const [pos, setPos] = useState<Pos | null>(null);

  const hide = useCallback(() => {
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = null;
    setPos(null);
  }, []);

  const show = useCallback(
    (immediate = false) => {
      if (timer.current) window.clearTimeout(timer.current);
      const place = () => {
        const r = anchor.current?.getBoundingClientRect();
        if (!r) return;
        const below = r.top < 56;
        setPos({
          top: below ? r.bottom + 6 : r.top - 6,
          left: Math.min(Math.max(r.left + r.width / 2, 12), window.innerWidth - 12),
          placement: below ? "bottom" : "top",
        });
      };
      if (immediate) place();
      else timer.current = window.setTimeout(place, delay);
    },
    [delay],
  );

  useEffect(() => {
    if (!pos) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && hide();
    window.addEventListener("keydown", onKey);
    window.addEventListener("scroll", hide, true);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", hide, true);
    };
  }, [pos, hide]);

  useEffect(() => hide, [hide]);
  return { anchor, pos, show, hide };
}

function TipBubble({ id, pos, children }: { id: string; pos: Pos; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [shift, setShift] = useState(0);
  useLayoutEffect(() => {
    const r = ref.current?.getBoundingClientRect();
    if (!r) return;
    if (r.right > window.innerWidth - 8) setShift(window.innerWidth - 8 - r.right);
    else if (r.left < 8) setShift(8 - r.left);
  }, [pos]);
  return createPortal(
    <div
      ref={ref}
      id={id}
      role="tooltip"
      style={{
        top: pos.top,
        left: pos.left + shift,
        transform: `translate(-50%, ${pos.placement === "top" ? "-100%" : "0"})`,
      }}
      className="pointer-events-none fixed z-[200] max-w-[min(28rem,calc(100vw-16px))] break-words rounded-md border border-line-strong bg-surface-raised px-2.5 py-1.5 text-xs leading-snug text-fg shadow-popover"
    >
      {children}
    </div>,
    document.body,
  );
}

/**
 * Hover and keyboard-focus tooltip. Wraps a single focusable or hoverable element.
 * Esc or scrolling hides it.
 */
export function Tooltip({ content, children }: { content: ReactNode; children: ReactElement }) {
  const id = useId();
  const { anchor, pos, show, hide } = useAnchoredTip();
  if (!content) return children;
  const props = children.props as Record<string, unknown>;
  return (
    <>
      {cloneElement(children, {
        ref: (el: HTMLElement | null) => {
          anchor.current = el;
        },
        onMouseEnter: (e: unknown) => {
          (props.onMouseEnter as ((e: unknown) => void) | undefined)?.(e);
          show();
        },
        onMouseLeave: (e: unknown) => {
          (props.onMouseLeave as ((e: unknown) => void) | undefined)?.(e);
          hide();
        },
        onFocus: (e: unknown) => {
          (props.onFocus as ((e: unknown) => void) | undefined)?.(e);
          show(true);
        },
        onBlur: (e: unknown) => {
          (props.onBlur as ((e: unknown) => void) | undefined)?.(e);
          hide();
        },
        "aria-describedby": pos ? id : undefined,
      } as Record<string, unknown>)}
      {pos && <TipBubble id={id} pos={pos}>{content}</TipBubble>}
    </>
  );
}

/**
 * Single-line text that truncates with an ellipsis. When the text is cut off, it
 * becomes keyboard-focusable and shows the full value in a tooltip.
 */
export function Truncate({
  children,
  title,
  className,
}: {
  children: ReactNode;
  /** Full text for the tooltip. Defaults to the rendered text. */
  title?: string;
  className?: string;
}) {
  const ref = useRef<HTMLSpanElement | null>(null);
  const [clipped, setClipped] = useState(false);
  const { anchor, pos, show, hide } = useAnchoredTip();
  const id = useId();

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setClipped(el.scrollWidth > el.clientWidth + 1);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [children]);

  return (
    <>
      <span
        ref={(el) => {
          ref.current = el;
          anchor.current = el;
        }}
        tabIndex={clipped ? 0 : undefined}
        aria-describedby={pos ? id : undefined}
        onMouseEnter={() => clipped && show()}
        onMouseLeave={hide}
        onFocus={() => clipped && show(true)}
        onBlur={hide}
        className={cn("block min-w-0 truncate rounded-xs", className)}
      >
        {children}
      </span>
      {pos && clipped && <TipBubble id={id} pos={pos}>{title ?? ref.current?.textContent}</TipBubble>}
    </>
  );
}
