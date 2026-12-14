import { ProjectInstructions } from "./ProjectInstructions";
import { ArrowUp, CornerDownLeft, Paperclip, X } from "lucide-react";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { VoiceButton } from "./VoiceButton";
import { apiFetch } from "../lib/api";

const MAX_CHAT_CHARS = 32_000;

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

export function GlobalChatBar({
  value,
  onChange,
  onSubmit,
  onVoice,
  onPartial,
  sessionId,
  projectId,
  disabled = false,
  allowDraftWhileBusy = false,
  onAttached,
  attachedFiles = [],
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
  onVoice: (t: string) => void;
  onPartial: (t: string) => void;
  sessionId?: number | null;
  projectId?: number;
  disabled?: boolean;
  allowDraftWhileBusy?: boolean;
  onAttached?: (relativePaths: string[]) => void;
  attachedFiles?: string[];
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
  const [uploading, setUploading] = useState(false);
  const [skills, setSkills] = useState<{ path: string; name: string }[]>([]);
  const [skillsOpen, setSkillsOpen] = useState(false);
  const [skillsLoading, setSkillsLoading] = useState(false);
  const [skillsError, setSkillsError] = useState(false);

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


  const attachFiles = async (files: FileList | null) => {
    if (!files?.length) return;
    setUploading(true);
    const uploaded: string[] = [];
    const failed: string[] = [];
    for (const file of Array.from(files)) {
      try {
        const fd = new FormData();
        fd.append("file", file);
        const path = sessionId != null ? "/workspace/context" : "/workspace/shared";
        if (sessionId != null) {
          fd.append("session_id", String(sessionId));
        }
        const res = await apiFetch(path, { method: "POST", body: fd, timeoutMs: 30_000 });
        if (!res.ok) {
          const detail = await res.text().catch(() => "");
          failed.push(file.name);
          toast.error(
            `Failed to upload "${file.name}"${detail ? `: ${detail.slice(0, 120)}` : ""}`,
            { id: `upload-fail-${file.name}` },
          );
          continue;
        }
        const body = await res.json();
        const rel = (body.relative_path as string) || (body.filename as string) || file.name;
        uploaded.push(rel);
      } catch {
        failed.push(file.name);
        toast.error(
          `Upload error for "${file.name}" — backend unreachable.`,
          { id: `upload-err-${file.name}` },
        );
      }
    }
    setUploading(false);
    if (uploaded.length) {
      onAttached?.(uploaded);
      if (failed.length === 0) {
        toast.success(
          `${uploaded.length} file${uploaded.length > 1 ? "s" : ""} attached to shared context`,
          { duration: 2200 },
        );
      }
    }
    if (fileRef.current) fileRef.current.value = "";
  };

  const sendDisabled = !value.trim() || disabled || uploading;
  const targetPlaceholder =
    selectedTarget === "auto"
      ? mode === "ask" ? "Ask about files, code or project structure…" : mode === "plan" ? "What should the plan cover? No files will be changed." : mode === "team" ? "Describe the outcome and how to verify it…" : "Ask a question or describe a task…"
      : selectedTarget === "all"
      ? "Assign the same task to every enabled worker…"
      : `Send directly to @${selectedTarget} with shared session context…`;

  return (
    <div className="shrink-0 border-t border-zinc-200 bg-white px-3 py-2.5 dark:border-zinc-800/80 dark:bg-[#0E1014] sm:px-4">
      <div className="mx-auto w-full max-w-3xl">
        {/* Target routing bar + active brain indicator */}
        <div className="mb-2 flex flex-wrap items-center justify-between gap-1.5">
          <div className="flex w-full flex-wrap items-center gap-1.5">
            <select aria-label="Route to" value={selectedTarget} onChange={e=>onSelectTarget?.(e.target.value)}
              className="max-w-full rounded-md border border-zinc-500/20 bg-zinc-50 px-2 py-1 text-xs dark:bg-zinc-900">
              <option value="auto">Orchestrator</option>
              {agents.map(a=><option key={a.id} value={a.id}>@{a.id}</option>)}
              {agents.length>1 && <option value="all">All agents</option>}
            </select>
            {selectedTarget === "auto" && (
              <select
                aria-label="Chat mode"
                value={mode}
                onChange={(event) => onModeChange(event.target.value as ChatMode)}
                className="rounded-md border border-violet-500/25 bg-violet-50 px-2 py-1 text-xs font-medium text-violet-800 dark:bg-violet-950 dark:text-violet-200"
              >
                <option value="auto">Auto</option>
                <option value="ask">Ask project</option>
                <option value="plan">Plan only</option>
                <option value="team">Team workflow</option>
              </select>
            )}
            {selectedTarget !== "all" && (
              <select
                aria-label={selectedTarget === "auto" ? mode === "ask" ? "Project model" : "Planner model" : "Worker model"}
                value={modelChoice}
                onChange={(event) => onModelChange(event.target.value)}
                className="max-w-[15rem] rounded-md border border-zinc-200 bg-zinc-50 px-2 py-1 text-[11px] dark:border-zinc-800 dark:bg-zinc-900"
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
              </select>
            )}
            {effortOptions.length > 0 && (
              <select
                aria-label="Reasoning effort"
                value={effort}
                onChange={(event) => onEffortChange(event.target.value)}
                className="rounded-md border border-zinc-200 bg-zinc-50 px-2 py-1 text-[11px] capitalize dark:border-zinc-800 dark:bg-zinc-900"
              >
                <option value="">Effort · Default</option>
                {effortOptions.map((option) => <option key={option} value={option}>{option}</option>)}
              </select>
            )}
            <button
              type="button"
              aria-expanded={skillsOpen}
              onClick={() => void toggleSkills()}
              className="rounded-md border border-zinc-200 bg-zinc-50 px-2 py-1 text-[11px] dark:border-zinc-800 dark:bg-zinc-900"
            >
              Skills{selectedSkills.length ? " (" + selectedSkills.length + ")" : ""}
            </button>
            {projectId && <ProjectInstructions key={projectId} id={projectId} groups={teamGroups ?? modelGroups} draft={value} mode={mode} target={selectedTarget}/>}
          </div>
          {selectedTarget === "auto" && (
            <p className="flex flex-wrap items-center gap-x-2 text-xs text-zinc-500 dark:text-zinc-400">
              {mode === "auto" ? (projectId ? "Auto can read, edit and run commands in this project." : "Open a project to start.")
                : mode === "plan" ? "Draft from chat and attachments. No project inspection or edits."
                : mode === "team" ? "Assign work to agents that can edit files and run commands."
                : "Read-only. Ask about files in the open project."}
              {projectId && (mode === "auto" || mode === "ask") && (
                <button type="button" className="font-medium text-violet-700 underline dark:text-violet-300"
                  onClick={() => onModeChange(mode === "ask" ? "auto" : "ask")}>
                  {mode === "ask" ? "Allow edits in Auto" : "Ask without editing"}
                </button>
              )}
            </p>
          )}
        </div>

        {skillsOpen && (
          <div className="mb-2 max-h-40 space-y-1 overflow-auto rounded-lg border border-zinc-200 p-2 text-[11px] dark:border-zinc-800">
            {skillsLoading ? "Checking workspace skills…" : skillsError ? "Could not load workspace skills." :
              skills.length === 0 ? "No SKILL.md files found in this workspace." : skills.map((skill) => (
              <label key={skill.path} className="flex items-start gap-2 py-0.5">
                <input
                  type="checkbox"
                  checked={selectedSkills.includes(skill.path)}
                  onChange={(event) => onSkillsChange(event.target.checked
                    ? [...selectedSkills, skill.path]
                    : selectedSkills.filter((path) => path !== skill.path))}
                  disabled={selectedSkills.length >= 5 && !selectedSkills.includes(skill.path)}
                />
                <span>{skill.name}<span className="ml-2 text-zinc-500">{skill.path}</span></span>
              </label>
            ))}
          </div>
        )}

        {/* Attached context chips */}
        {attachedFiles.length > 0 && (
          <div className="mb-2 flex flex-wrap items-center gap-1.5">
            {attachedFiles.map((fp) => (
              <span
                key={fp}
                className="inline-flex items-center gap-1 rounded-md border border-zinc-200 bg-zinc-50 px-2 py-0.5 font-mono text-[10px] text-zinc-700 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300"
              >
                {fp}
                {onRemoveAttachment && (
                  <button
                    type="button"
                    onClick={() => onRemoveAttachment(fp)}
                    className="text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200"
                  >
                    <X className="h-2.5 w-2.5" />
                  </button>
                )}
              </span>
            ))}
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
          className="flex items-end gap-2"
        >
          <div className="flex-1 overflow-hidden rounded-xl border border-zinc-300 bg-zinc-50/70 transition focus-within:border-violet-500 focus-within:ring-2 focus-within:ring-violet-500/15 focus-within:bg-white dark:border-zinc-800 dark:bg-[#13161C] dark:focus-within:border-violet-500">
            <textarea
              ref={inputRef}
              value={value}
              onChange={(e) => onChange(e.target.value)}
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
              className="scrollbar-hide block max-h-36 w-full resize-none bg-transparent px-3.5 pt-2.5 text-[13.5px] leading-relaxed text-zinc-900 outline-none placeholder:text-zinc-400 disabled:opacity-60 dark:text-zinc-100 dark:placeholder:text-zinc-500"
            />
            <div className="flex items-center justify-between gap-2 px-2.5 py-1.5">
              <div className="flex items-center gap-1.5">
                <input
                  ref={fileRef}
                  type="file"
                  className="hidden"
                  multiple
                  onChange={(e) => void attachFiles(e.target.files)}
                />
                <button
                  type="button"
                  onClick={() => fileRef.current?.click()}
                  disabled={uploading}
                  title="Attach file to shared context"
                  className="flex items-center gap-1 rounded-md border border-zinc-200 bg-white px-2 py-1 text-[11px] text-zinc-600 hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800"
                >
                  <Paperclip className={`h-3 w-3 ${uploading ? "animate-spin" : ""}`} />
                  {uploading ? "Uploading…" : "Context"}
                </button>
                <span className="hidden items-center gap-1 font-mono text-[10px] text-zinc-400 lg:flex">
                  <CornerDownLeft className="h-2.5 w-2.5" /> Enter to send
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                <VoiceButton
                  onTranscript={(t) => {
                    onChange("");
                    onVoice(t);
                  }}
                  onPartial={onPartial}
                />
                <button
                  type="submit"
                  disabled={sendDisabled}
                  className="flex items-center gap-1.5 rounded-lg bg-violet-700 px-3 py-1.5 text-[12px] font-medium text-white transition hover:bg-violet-600 disabled:opacity-40"
                >
                  <ArrowUp className="h-3.5 w-3.5" />
                  {uploading ? "Uploading…" : disabled ? (busyLabel ?? "Working…") : mode==="plan" && selectedTarget==="auto" ? "Draft plan" : "Send"}
                </button>
              </div>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
