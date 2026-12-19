const FILE_LINE_SUFFIX_RE = /(?::(\d+)(?::\d+)?|#L(\d+)(?:-L?\d+)?)$/;
const FILE_PATH_RE =
  /^(?:(?!\.{1,2}\/|\.git\/)[\w.-]+\/)+(?:[\w.-]+\.[a-zA-Z][a-zA-Z0-9]{0,7})$|^(?:Dockerfile|Makefile|[\w.-]+\.(?:py|[cm]?[jt]sx?|html|css|scss|md|json|toml|ya?ml|txt|rs|go|mod|java|kt|vue|svelte|cpp|cc|cxx|hpp|c|h|sh|ps1|sql|env|xml|svg))$/i;
const IGNORE_CITATION_RE = /^(?:https?|ftp|ws|wss|mailto):|^HTTP\/\d|^v\d+\.\d+/i;

export function parseFileCitation(raw: string): { path: string; line?: number } | null {
  const trimmed = raw.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!trimmed || trimmed.includes("\n") || /\s/.test(trimmed)) return null;
  if (IGNORE_CITATION_RE.test(trimmed)) return null;
  const pathOnly = trimmed.replace(FILE_LINE_SUFFIX_RE, "");
  if (!pathOnly || pathOnly.startsWith("/") || pathOnly.includes("..")) return null;
  if (!FILE_PATH_RE.test(pathOnly)) return null;
  const suffix = trimmed.match(FILE_LINE_SUFFIX_RE);
  const line = Number(suffix?.[1] ?? suffix?.[2]);
  return Number.isSafeInteger(line) && line > 0 ? { path: pathOnly, line } : { path: pathOnly };
}

type ParsedDiffLine = {
  kind: "add" | "del" | "hunk" | "meta" | "ctx";
  oldNum: number | null;
  newNum: number | null;
  text: string;
};

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

export function parseDiffLines(diff: string): ParsedDiffLine[] {
  const rawLines = diff.replace(/\n$/, "").split("\n");
  const parsed: ParsedDiffLine[] = [];
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;

  for (const line of rawLines) {
    if (line.startsWith("@@")) {
      const m = line.match(HUNK_HEADER_RE);
      if (m) {
        oldLine = Number(m[1]);
        newLine = Number(m[2]);
        inHunk = true;
      }
      parsed.push({ kind: "hunk", oldNum: null, newNum: null, text: line });
    } else if (
      line.startsWith("diff --git") ||
      line.startsWith("index ") ||
      (!inHunk && (line.startsWith("---") || line.startsWith("+++"))) ||
      line.startsWith("new file mode") ||
      line.startsWith("deleted file mode") ||
      line.startsWith("rename ") ||
      line.startsWith("similarity ")
    ) {
      if (line.startsWith("diff --git")) inHunk = false;
      parsed.push({ kind: "meta", oldNum: null, newNum: null, text: line });
    } else if (line.startsWith("+")) {
      parsed.push({ kind: "add", oldNum: null, newNum: inHunk ? newLine++ : null, text: line });
    } else if (line.startsWith("-")) {
      parsed.push({ kind: "del", oldNum: inHunk ? oldLine++ : null, newNum: null, text: line });
    } else if (line.startsWith("\\ No newline")) {
      parsed.push({ kind: "meta", oldNum: null, newNum: null, text: line });
    } else {
      parsed.push({
        kind: "ctx",
        oldNum: inHunk ? oldLine++ : null,
        newNum: inHunk ? newLine++ : null,
        text: line,
      });
    }
  }
  return parsed;
}

// Textarea offsets count UTF-16 code units. Select just the cited line,
// using the last available one when the file has since become shorter.
export function lineRange(text: string, line: number) {
  let start = 0;
  let row = 1;
  while (row < line) {
    const newline = text.indexOf("\n", start);
    if (newline < 0) break;
    start = newline + 1;
    row++;
  }
  const end = text.indexOf("\n", start);
  return { start, end: end < 0 ? text.length : end, row };
}

export function localPreviewUrl(raw: string, selfPort: number | null): string | null {
  const value = raw.trim();
  const address = /^https?:\/\//i.test(value) ? value : "http://" + value;
  if (!/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?(?:[/?#].*)?$/i.test(address)) {
    return null;
  }
  try {
    const target = new URL(address);
    const port = Number(target.port || (target.protocol === "https:" ? 443 : 80));
    return port > 0 && port !== selfPort ? address : null;
  } catch {
    return null;
  }
}

// Session attachments are keyed by filename on both sides of the chat API.
export function attachmentName(filename: string, usedNames: ReadonlySet<string>): string {
  const dot = filename.lastIndexOf(".");
  const stem = dot > 0 ? filename.slice(0, dot) : filename;
  const extension = filename.slice(stem.length);
  let candidate = filename;
  for (let n = 2; usedNames.has(candidate); n++) {
    candidate = stem + " (" + n + ")" + extension;
  }
  return candidate;
}
