import { ProjectInstructions } from "./ProjectInstructions";
import { ArrowUp, CornerDownLeft, Image as ImageIcon, Paperclip, Square, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { VoiceButton } from "./VoiceButton";
import { apiFetch } from "../lib/api";
import { parseApiError } from "../lib/apiErrors";
import { DocumentReadStatus, type DocumentRead } from "./DocumentReadStatus";
import { attachmentName } from "../lib/studioText";
import { formatShortcut } from "../lib/shortcuts";
import { Button, buttonClass } from "./ui/button";
import { Kbd } from "./ui/badge";
import { NativeSelect } from "./ui/field";
import { Spinner } from "./ui/surface";
import { cn } from "./ui/utils";

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif)$/i;

const MAX_CHAT_CHARS = 32_000;
// Matches the per-message limit in _resolve_context_files.
const MAX_ATTACHMENTS = 10;

export type ChatAgentTarget = {
  id: string;
  name: string;
};

export type ChatMode = "auto" | "ask" | "team" | "plan";

export type ChatModelGroup = {
  provider: string;
  label: string;
  models: string[];
};

export type UploadedAttachmentMeta = {
  filename: string;
  context_file_id?: number;
  is_image: boolean;
  document_read?: DocumentRead;
};

export function GlobalChatBar({
  value,
  onChange,
  onSubmit,
  onCancel,
  onVoice,
  sessionId,
  onEnsureSession,
  projectId,
  disabled = false,
  allowDraftWhileBusy = false,
  onAttached,
  attachedFiles = [],
  attachedMeta = {},
  onRemoveAttachment,
  agents = [],
  selectedTarget = "auto",
  onSelectTarget,
  inputRef,
  mode,
  onModeChange,
  modelGroups,
  teamGroups,
  modelChoice,
  onModelChange,
  effort,
  effortOptions,
  onEffortChange,
  busyLabel,
  selectedSkills,
  onSkillsChange,
}: {
  value: string;
  onChange: (v: string) => void;
  onSubmit: () => void;
  onCancel?: () => void;
  onVoice: (t: string) => void;
  sessionId?: number | null;
  onEnsureSession?: () => Promise<number | null>;
  projectId?: number;
  disabled?: boolean;
  allowDraftWhileBusy?: boolean;
  onAttached?: (relativePaths: string[], meta?: UploadedAttachmentMeta[]) => void;
  attachedFiles?: string[];
  attachedMeta?: Record<string, UploadedAttachmentMeta>;
  onRemoveAttachment?: (path: string) => void;
  agents?: ChatAgentTarget[];
  selectedTarget?: string;
  onSelectTarget?: (target: string) => void;
  inputRef?: React.MutableRefObject<HTMLTextAreaElement | null>;
  mode: ChatMode;
  onModeChange: (mode: ChatMode) => void;
  modelGroups: ChatModelGroup[];
  teamGroups?: ChatModelGroup[];
  modelChoice: string;
  onModelChange: (choice: string) => void;
  effort: string;
  effortOptions: string[];
  onEffortChange: (effort: string) => void;
  busyLabel?: string;
  selectedSkills: string[];
  onSkillsChange: (paths: string[]) => void;
}) {
  const fileRef = useRef<HTMLInputElement | null>(null);
  const localInputRef = useRef<HTMLTextAreaElement | null>(null);
  const previewsRef = useRef<Record<string, string>>({});
  const skillsButtonRef = useRef<HTMLSpanElement | null>(null);
  const skillsPopoverRef = useRef<HTMLDivElement | null>(null);
  const uploadRef = useRef<AbortController | null>(null);
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [previews, setPreviews] = useState<Record<string, string>>({});
  const [skills, setSkills] = useState<{ path: string; name: string }[]>([]);
  const [skillsOpen, setSkillsOpen] = useState(false);
  const [skillsLoading, setSkillsLoading] = useState(false);
  const [skillsError, setSkillsError] = useState(false);

  const setTextareaRef = useCallback(
    (el: HTMLTextAreaElement | null) => {
      localInputRef.current = el;
      if (inputRef) inputRef.current = el;
    },
    [inputRef],
  );

  // Auto-grow textarea smoothly up to max-h-36 (144px) with visible scrollbar on overflow.
  useEffect(() => {
    const el = localInputRef.current;
    if (!el) return;
    el.style.height = "auto";
    const maxHeight = 144;
    el.style.height = `${Math.min(el.scrollHeight, maxHeight)}px`;
    el.style.overflowY = el.scrollHeight > maxHeight ? "auto" : "hidden";
  }, [value]);

  // Clean up object URLs no longer attached (revoke outside state updaters).
  useEffect(() => {
    const active = new Set(attachedFiles);
    const current = previewsRef.current;
    const removedUrls: string[] = [];
    const next: Record<string, string> = {};
    let changed = false;
    for (const [k, url] of Object.entries(current)) {
      if (active.has(k)) {
        next[k] = url;
      } else {
        removedUrls.push(url);
        changed = true;
      }
    }
    if (changed) {
      previewsRef.current = next;
      setPreviews(next);
      for (const url of removedUrls) {
        URL.revokeObjectURL(url);
      }
    }
  }, [attachedFiles]);

  // Revoke all remaining Object URLs on unmount.
  useEffect(() => {
    return () => {
      uploadRef.current?.abort();
      for (const url of Object.values(previewsRef.current)) {
        URL.revokeObjectURL(url);
      }
      previewsRef.current = {};
    };
  }, []);

  // Reset skills state when workspace project changes.
  useEffect(() => {
    setSkillsOpen(false);
    setSkills([]);
    setSkillsError(false);
  }, [projectId]);

  // Dismiss Skills popover on outside click or Escape.
  useEffect(() => {
    if (!skillsOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        skillsPopoverRef.current?.contains(target) ||
        skillsButtonRef.current?.contains(target)
      ) {
        return;
      }
      setSkillsOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSkillsOpen(false);
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [skillsOpen]);

  const toggleSkills = async () => {
    if (skillsOpen) {
      setSkillsOpen(false);
      return;
    }
    setSkillsOpen(true);
    setSkillsLoading(true);
    setSkillsError(false);
    try {
      const response = await apiFetch("/workspace/skills");
      if (!response.ok) throw new Error("Skills request failed");
      setSkills(await response.json());
    } catch {
      setSkillsError(true);
    } finally {
      setSkillsLoading(false);
    }
  };


  const attachFiles = async (files: FileList | File[] | null) => {
    const list = files ? Array.from(files) : [];
    if (!list.length) return;
    if (uploadRef.current || (disabled && !allowDraftWhileBusy)) {
      toast.info("Please wait for the current upload or chat to finish loading.");
      return;
    }
    if (list.length + attachedFiles.length > MAX_ATTACHMENTS) {
      toast.error("A message can include up to 10 attachments. Select fewer files.");
      if (fileRef.current) fileRef.current.value = "";
      return;
    }
    const ctrl = new AbortController();
    uploadRef.current = ctrl;
    setUploading(true);
    if (fileRef.current) fileRef.current.value = "";
    const finish = () => {
      if (uploadRef.current === ctrl) {
        uploadRef.current = null;
        if (!ctrl.signal.aborted) setUploading(false);
      }
    };
    let effectiveSessionId = sessionId ?? null;
    if (effectiveSessionId == null && onEnsureSession) {
      try {
        effectiveSessionId = await onEnsureSession();
      } catch {
        effectiveSessionId = null;
      }
    }
    if (ctrl.signal.aborted) return;
    // Never publish a chat attachment to the project-wide shared folder on failure.
    if (effectiveSessionId == null) {
      finish();
      toast.error("Could not open a chat for this attachment. Please try again.");
      return;
    }
    const uploaded: string[] = [];
    const uploadedMeta: UploadedAttachmentMeta[] = [];
    const failed: string[] = [];
    const images = new Map<string, File>();
    const usedNames = new Set(attachedFiles);
    for (const file of list) {
      if (ctrl.signal.aborted) return;
      try {
        const fd = new FormData();
        fd.append("file", file, attachmentName(file.name, usedNames));
        fd.append("session_id", String(effectiveSessionId));
        const res = await apiFetch("/workspace/context", {
          method: "POST", body: fd, timeoutMs: 30_000, signal: ctrl.signal,
        });
        if (ctrl.signal.aborted) return;
        if (!res.ok) {
          const detail = await parseApiError(res);
          failed.push(file.name);
          toast.error(
            `Failed to upload "${file.name}"${detail ? `: ${detail.slice(0, 120)}` : ""}`,
            { id: `upload-fail-${file.name}` },
          );
          continue;
        }
        const body = await res.json();
        const rel = (body.relative_path as string) || (body.filename as string) || file.name;
        const isImg = IMAGE_EXT_RE.test(rel);
        usedNames.add(rel);
        uploaded.push(rel);
        uploadedMeta.push({
          filename: rel,
          context_file_id: typeof body.id === "number" ? body.id : undefined,
          is_image: isImg,
          document_read: body.document_read ?? undefined,
        });
        if (isImg) {
          images.set(rel, file);
        }
      } catch {
        if (ctrl.signal.aborted) return;
        failed.push(file.name);
        toast.error(
          `Upload error for "${file.name}" — backend unreachable.`,
          { id: `upload-err-${file.name}` },
        );
      }
    }
    if (ctrl.signal.aborted) return;
    finish();
    if (images.size) {
      const nextPreviews = Object.fromEntries(
        Array.from(images, ([path, file]) => [path, URL.createObjectURL(file)]),
      );
      const prev = previewsRef.current;
      for (const [k, newUrl] of Object.entries(nextPreviews)) {
        if (prev[k] && prev[k] !== newUrl) {
          URL.revokeObjectURL(prev[k]);
        }
      }
      const merged = { ...prev, ...nextPreviews };
      previewsRef.current = merged;
      setPreviews(merged);
    }
    if (uploaded.length) {
      onAttached?.(uploaded, uploadedMeta);
      if (uploadedMeta.some((file) => file.document_read?.partial)) {
        toast.warning("Only part of the text was extracted. Check files marked Partial before sending.");
      } else if (failed.length === 0) {
        const imgCount = images.size;
        toast.success(
          imgCount === uploaded.length
            ? `${imgCount} screenshot${imgCount > 1 ? "s" : ""} attached`
            : `${uploaded.length} file${uploaded.length > 1 ? "s" : ""} attached to session context`,
          { duration: 2200 },
        );
      }
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const pastedImages: File[] = [];
    for (const item of Array.from(items)) {
      if (item.kind === "file" && item.type.startsWith("image/")) {
        const blob = item.getAsFile();
        if (!blob) continue;
        const ext = (item.type.split("/")[1] || "png").replace("jpeg", "jpg").replace(/[^a-z0-9]/gi, "") || "png";
        const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
        const name = blob.name && blob.name !== "image.png" ? blob.name : `screenshot-${stamp}.${ext}`;
        pastedImages.push(new File([blob], name, { type: item.type }));
      }
    }
    if (pastedImages.length > 0) {
      e.preventDefault();
      void attachFiles(pastedImages);
    }
  };

  const sendDisabled = !value.trim() || disabled || uploading;
  const targetPlaceholder =
    selectedTarget === "auto"
      ? mode === "ask" ? "Ask about files, code or project structure…" : mode === "plan" ? "What should the plan cover? No files will be changed." : mode === "team" ? "Describe the outcome and how to verify it…" : "Ask a question or describe a task…"
      : selectedTarget === "all"
      ? "Assign the same task to every enabled worker…"
      : `Send directly to @${selectedTarget} with shared session context…`;

  return (
    <div className="shrink-0 border-t border-line bg-surface-panel px-3 pb-3 pt-2.5 sm:px-4">
      <div className="@container mx-auto w-full max-w-3xl">
        {/* Target routing bar + active brain indicator */}
        <div className="mb-2 flex flex-col gap-1.5">
          <div className="flex w-full flex-wrap items-center gap-1.5">
            <NativeSelect aria-label="Route to" value={selectedTarget} onChange={e=>onSelectTarget?.(e.target.value)}
              wrapperClassName="max-w-[11rem]">
              <option value="auto">Orchestrator</option>
              {agents.map(a=><option key={a.id} value={a.id}>@{a.id}{a.id==="gemini"?" (Antigravity)":""}</option>)}
              {agents.length>1 && <option value="all">All agents</option>}
            </NativeSelect>
            {selectedTarget === "auto" && (
              <NativeSelect
                aria-label="Chat mode"
                tone="accent"
                value={mode}
                onChange={(event) => onModeChange(event.target.value as ChatMode)}
              >
                <option value="auto">Auto</option>
                <option value="ask">Ask project</option>
                <option value="plan">Plan only</option>
                <option value="team">Team workflow</option>
              </NativeSelect>
            )}
            {selectedTarget !== "all" && (
              <NativeSelect
                aria-label={selectedTarget === "auto" ? mode === "ask" ? "Project model" : "Planner model" : "Worker model"}
                value={modelChoice}
                onChange={(event) => onModelChange(event.target.value)}
                wrapperClassName="max-w-[9.5rem] @lg:max-w-[14rem]"
                title={modelChoice ? modelChoice.split("|").filter(Boolean).join(" · ") : "Model · Auto"}
              >
                <option value="">Model · Auto</option>
                {modelGroups.map((group) => (
                  <optgroup key={group.provider} label={group.label}>
                    <option value={group.provider + "|"}>{group.label} · CLI default</option>
                    {group.models.map((model) => (
                      <option key={model} value={group.provider + "|" + model}>{model}</option>
                    ))}
                  </optgroup>
                ))}
                {modelChoice && !modelGroups.some((group) =>
                  modelChoice === group.provider + "|" || group.models.some((model) => modelChoice === group.provider + "|" + model),
                ) && <option value={modelChoice}>{modelChoice.split("|")[1] || modelChoice.split("|")[0]}</option>}
              </NativeSelect>
            )}
            {effortOptions.length > 0 && (
              <NativeSelect
                aria-label="Reasoning effort"
                value={effort}
                onChange={(event) => onEffortChange(event.target.value)}
                className="capitalize"
              >
                <option value="">Effort · Default</option>
                {effortOptions.map((option) => <option key={option} value={option}>{option}</option>)}
              </NativeSelect>
            )}
            <span ref={skillsButtonRef} className="inline-flex">
              <Button
                size="sm"
                variant={selectedSkills.length ? "accent" : "secondary"}
                aria-expanded={skillsOpen}
                onClick={() => void toggleSkills()}
              >
                Skills{selectedSkills.length ? " (" + selectedSkills.length + ")" : ""}
              </Button>
            </span>
            {projectId && <ProjectInstructions key={projectId} id={projectId} groups={teamGroups ?? modelGroups} draft={value} mode={mode} target={selectedTarget}/>}
          </div>
          {selectedTarget === "auto" && (
            <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-fg-subtle">
              {mode === "auto" ? (projectId ? "Auto can read, edit and run commands in this project." : "Open a project to start.")
                : mode === "plan" ? "Draft from chat and attachments. No project inspection or edits."
                : mode === "team" ? "Assign work to agents that can edit files and run commands."
                : "Read-only. Ask about files in the open project."}
              {projectId && (mode === "auto" || mode === "ask") && (
                <button type="button" className={buttonClass("link", "xs", "text-xs font-semibold")}
                  onClick={() => onModeChange(mode === "ask" ? "auto" : "ask")}>
                  {mode === "ask" ? "Allow edits in Auto" : "Ask without editing"}
                </button>
              )}
            </p>
          )}
        </div>

        {skillsOpen && (
          <div ref={skillsPopoverRef} role="group" aria-label="Workspace skills" className="mb-2 max-h-40 space-y-0.5 overflow-auto rounded-lg border border-line bg-surface-raised p-1.5 text-xs">
            {skillsLoading ? <p role="status" className="flex items-center gap-2 px-1.5 py-1 text-fg-subtle"><Spinner className="size-3" /> Checking workspace skills…</p>
              : skillsError ? <p role="alert" className="px-1.5 py-1 text-rose-700 dark:text-rose-300">Could not load workspace skills.</p> :
              skills.length === 0 ? <p className="px-1.5 py-1 text-fg-subtle">No SKILL.md files found in this workspace.</p> : skills.map((skill) => (
              <label key={skill.path} className="flex cursor-pointer items-start gap-2 rounded-md px-1.5 py-1 font-normal hover:bg-surface-hover">
                <input
                  type="checkbox"
                  checked={selectedSkills.includes(skill.path)}
                  onChange={(event) => onSkillsChange(event.target.checked
                    ? [...selectedSkills, skill.path]
                    : selectedSkills.filter((path) => path !== skill.path))}
                  disabled={selectedSkills.length >= 5 && !selectedSkills.includes(skill.path)}
                  className="mt-0.5 accent-[var(--accent-solid)]"
                />
                <span className="min-w-0"><span className="font-medium text-fg">{skill.name}</span><span className="ml-2 break-all text-fg-subtle">{skill.path}</span></span>
              </label>
            ))}
          </div>
        )}

        {/* Attached context chips & image thumbnails */}
        {attachedFiles.length > 0 && (
          <div className="mb-2 flex flex-wrap items-center gap-1.5">
            {attachedFiles.map((fp) => {
              const previewUrl = previews[fp];
              const isImg = Boolean(previewUrl) || IMAGE_EXT_RE.test(fp);
              return (
                <span
                  key={fp}
                  title={fp}
                  className="inline-flex h-7 max-w-full items-center gap-1.5 rounded-md border border-line bg-surface-raised pl-1.5 pr-1 font-mono text-2xs text-fg-muted"
                >
                  {previewUrl ? (
                    <img src={previewUrl} alt={fp} className="size-5 rounded-xs object-cover" />
                  ) : isImg ? (
                    <ImageIcon className="h-3.5 w-3.5 text-violet-500" />
                  ) : null}
                  <span className="max-w-[160px] truncate">{fp}</span>
                  <DocumentReadStatus status={attachedMeta[fp]?.document_read} />
                  {onRemoveAttachment && (
                    <button
                      type="button"
                      onClick={() => onRemoveAttachment(fp)}
                      aria-label={"Remove " + fp}
                      className="inline-flex size-5 items-center justify-center rounded-xs text-fg-subtle hover:bg-surface-hover hover:text-fg"
                    >
                      <X className="size-3" />
                    </button>
                  )}
                </span>
              );
            })}
          </div>
        )}

        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (sendDisabled) return;
            if (value.length > MAX_CHAT_CHARS) {
              toast.error(`Message exceeds ${MAX_CHAT_CHARS} characters.`);
              return;
            }
            onSubmit();
          }}
          onDragOver={(e) => {
            e.preventDefault();
            if (!dragging) setDragging(true);
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              setDragging(false);
            }
          }}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            if (e.dataTransfer?.files?.length) {
              void attachFiles(e.dataTransfer.files);
            }
          }}
          className="flex items-end gap-2"
        >
          <div className={cn(
            "flex-1 overflow-hidden rounded-xl border bg-surface-raised shadow-xs transition-[border-color,box-shadow] focus-ring-within",
            dragging ? "border-focus-ring ring-2 ring-focus-ring/25" : "border-line-strong",
          )}>
            <textarea
              ref={setTextareaRef}
              value={value}
              onChange={(e) => onChange(e.target.value)}
              onPaste={handlePaste}
              onKeyDown={(e) => {
                if (
                  e.key === "Enter" && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey &&
                  !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229
                ) {
                  e.preventDefault();
                  e.currentTarget.form?.requestSubmit();
                }
              }}
              placeholder={targetPlaceholder}
              rows={2}
              disabled={disabled && !allowDraftWhileBusy}
              aria-label="Message"
              className="block max-h-36 w-full resize-none bg-transparent px-3.5 pt-3 text-sm leading-relaxed text-fg outline-none placeholder:text-fg-subtle disabled:opacity-60"
            />
            <div className="flex items-center justify-between gap-2 px-2 pb-2 pt-1">
              <div className="flex items-center gap-1.5">
                <input
                  ref={fileRef}
                  type="file"
                  accept=".png,.jpg,.jpeg,.webp,.gif,.txt,.md,.py,.js,.ts,.tsx,.jsx,.json,.yaml,.yml,.html,.css,.xml,.csv,.pdf,.docx"
                  className="hidden"
                  multiple
                  onChange={(e) => void attachFiles(e.target.files)}
                />
                <button
                  type="button"
                  onClick={() => fileRef.current?.click()}
                  disabled={uploading || (disabled && !allowDraftWhileBusy)}
                  title="Attach files or screenshots (or paste with Ctrl+V)"
                  className={buttonClass("ghost", "sm")}
                >
                  {uploading ? <Spinner className="size-3" /> : <Paperclip className="size-3.5" />}
                  {uploading ? "Uploading…" : "Attach"}
                </button>
                <span className="hidden items-center gap-1 whitespace-nowrap text-2xs text-fg-subtle @2xl:flex">
                  <Kbd><CornerDownLeft className="size-2.5" /></Kbd> send
                  <Kbd className="ml-1.5">Shift+Enter</Kbd> new line
                  <Kbd className="ml-1.5">{formatShortcut("⌘ V")}</Kbd> image
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                <VoiceButton
                  disabled={disabled || uploading}
                  insertIntoDraft={!!value.trim()}
                  onTranscript={(t) => {
                    if (disabled || uploading) return;
                    if (value.trim() || t.length > MAX_CHAT_CHARS) {
                      onChange(value ? value + (value.endsWith(" ") ? "" : " ") + t : t);
                      localInputRef.current?.focus();
                    } else {
                      onVoice(t);
                    }
                  }}
                />
                {disabled && onCancel && !uploading ? (
                  <button
                    type="button"
                    onClick={onCancel}
                    title="Stop current request"
                    className={buttonClass("primary", "md", "bg-rose-600 hover:bg-rose-700")}
                  >
                    <Square className="size-3 fill-current" />
                    Stop
                  </button>
                ) : (
                  <button
                    type="submit"
                    disabled={sendDisabled}
                    className={buttonClass("primary", "md", "disabled:opacity-40")}
                  >
                    {disabled && !uploading ? <Spinner className="size-3" /> : <ArrowUp className="size-3.5" />}
                    {uploading ? "Uploading…" : disabled ? (busyLabel ?? "Working…") : mode==="plan" && selectedTarget==="auto" ? "Draft plan" : "Send"}
                  </button>
                )}
              </div>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
