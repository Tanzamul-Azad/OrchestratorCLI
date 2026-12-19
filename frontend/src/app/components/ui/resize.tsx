import { useCallback, useEffect, useRef, useState } from "react";

/** A size or open/closed flag that survives restarts. */
export function useStoredState<T>(key: string, initial: T): [T, (value: T | ((prev: T) => T)) => void] {
  const [value, setValue] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? initial : (JSON.parse(raw) as T);
    } catch {
      return initial;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      /* storage full or blocked: keep the value for this session */
    }
  }, [key, value]);
  return [value, setValue];
}

const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));

/**
 * A vertical divider that resizes the pane on one side of it.
 *
 * Drag it, or focus it and use the arrow keys (Shift for bigger steps); Home and End go to
 * the limits and a double-click restores the default size. `side` says which pane the size
 * belongs to: "left" grows as the handle moves right, "right" grows as it moves left.
 */
export function ResizeHandle({
  label,
  size,
  onSize,
  min,
  max,
  defaultSize,
  side = "left",
  className = "hidden md:block",
}: {
  label: string;
  size: number;
  onSize: (size: number) => void;
  min: number;
  max: number;
  defaultSize: number;
  side?: "left" | "right";
  className?: string;
}) {
  const start = useRef<{ x: number; size: number } | null>(null);
  const [dragging, setDragging] = useState(false);

  const onPointerMove = useCallback(
    (e: PointerEvent) => {
      if (!start.current) return;
      const delta = e.clientX - start.current.x;
      onSize(clamp(start.current.size + (side === "left" ? delta : -delta), min, max));
    },
    [max, min, onSize, side],
  );

  const stop = useCallback(() => {
    start.current = null;
    setDragging(false);
    document.body.style.removeProperty("cursor");
    document.body.style.removeProperty("user-select");
    window.removeEventListener("pointermove", onPointerMove);
    window.removeEventListener("pointerup", stop);
  }, [onPointerMove]);

  useEffect(() => stop, [stop]);

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={Math.round(size)}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      title={`${label}: drag, or double-click to reset`}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        start.current = { x: e.clientX, size };
        setDragging(true);
        // Keep the resize cursor and stop text selection while the pointer is over other panes.
        document.body.style.cursor = "col-resize";
        document.body.style.userSelect = "none";
        window.addEventListener("pointermove", onPointerMove);
        window.addEventListener("pointerup", stop);
      }}
      onDoubleClick={() => onSize(defaultSize)}
      onKeyDown={(e) => {
        const step = e.shiftKey ? 64 : 16;
        const grow = side === "left" ? 1 : -1;
        if (e.key === "ArrowLeft") onSize(clamp(size - step * grow, min, max));
        else if (e.key === "ArrowRight") onSize(clamp(size + step * grow, min, max));
        else if (e.key === "Home") onSize(min);
        else if (e.key === "End") onSize(max);
        else return;
        e.preventDefault();
      }}
      className={`group relative z-10 w-1.5 shrink-0 cursor-col-resize touch-none outline-none ${className}`}
    >
      <span
        className={`absolute inset-y-0 left-1/2 w-px -translate-x-1/2 transition-colors ${
          dragging ? "w-0.5 bg-accent-solid" : "bg-transparent group-hover:w-0.5 group-hover:bg-accent-solid/50 group-focus-visible:w-0.5 group-focus-visible:bg-accent-solid"
        }`}
      />
    </div>
  );
}
