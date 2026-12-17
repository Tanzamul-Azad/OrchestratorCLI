/** True on macOS (and iPadOS/iOS), where shortcuts use ⌘ and ⇧ glyphs. */
export function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent || "");
}

const WINDOWS_KEYS: Record<string, string> = { "⌘": "Ctrl", "⇧": "Shift", "⌥": "Alt", "⌃": "Ctrl" };

/**
 * Format a shortcut label for the current platform. Write combos with Mac glyphs,
 * e.g. "⌘ ⇧ V". macOS shows them as written; Windows and Linux show "Ctrl+Shift+V".
 * This only changes the label. It does not change key handling.
 */
export function formatShortcut(combo: string): string {
  if (isMacPlatform()) return combo;
  const parts = combo.trim().split(/\s+/);
  const mods: string[] = [];
  while (parts.length > 1 && WINDOWS_KEYS[parts[0]]) mods.push(WINDOWS_KEYS[parts.shift()!]);
  return [...mods, parts.join(" ")].join("+");
}
