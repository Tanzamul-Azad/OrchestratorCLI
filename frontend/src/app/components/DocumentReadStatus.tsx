export type DocumentRead = { characters: number; partial: boolean };

export function DocumentReadStatus({ status }: { status?: DocumentRead }) {
  if (!status) return null;
  return (
    <span
      className={status.partial ? "shrink-0 text-amber-800 dark:text-amber-400" : "shrink-0 text-fg-muted"}
      title="Chat extracts up to 8,000 characters of body text from a DOCX or the first 32 pages of a PDF. Attach screenshots for images or scanned pages."
    >
      {status.partial ? "Partial" : "Extracted"} · {status.characters.toLocaleString()} chars
    </span>
  );
}
