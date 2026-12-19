import { BookOpen, ChevronRight, ArrowDownLeft } from "lucide-react";
import { buttonClass } from "./ui/button";
import { NativeSelect } from "./ui/field";
import { DialogHeader, dialogClass } from "./ui/surface";
import { formatShortcut, isMacPlatform } from "../lib/shortcuts";
import { useEffect, useRef, useState } from "react";

const topics = [
  {
    title: "Explore your project",
    intro: "Start with a question about a file you already know. You can check the answer before asking for a change.",
    steps: [
      ["Open a folder", "Choose Open beside Projects. Select the folder containing your project. Check its name at the top before you send anything."],
      ["Choose Ask project", "Keep Orchestrator selected and choose Ask project beside it. The connected CLI can read relevant files. It runs in read-only or planning mode."],
      ["Check the evidence", "Look for a relative path in the reply. If the answer is vague, ask for the file and line containing the exact text. To make a change, switch to Auto."],
    ],
    example: "Find the main entry point in this project. Cite the file path and explain how to start it.",
  },
  {
    title: "Choose a chat mode",
    intro: "The mode beside Orchestrator controls what a request can do.",
    steps: [
      ["Ask project", "Ask about existing code, content or structure. A connected CLI reads files as needed. Use the model menu to choose a specific CLI."],
      ["Plan only", "Draft a proposal from the conversation, saved instructions and attachments. First ask about the files in Ask project if the plan needs concrete evidence."],
      ["Auto", "General questions can get a direct answer. For tasks, Orchestrator can assign one worker or split work across a team. Workers can edit files and run commands."],
      ["Team workflow", "Request a plan with assignments and checks. Use it when a change spans several parts of the project. Extra workers and reviews can increase usage."],
    ],
    example: "Find where configuration or environment settings are loaded in this project. Cite the file path and list the key options.",
  },
  {
    title: "Accounts and models",
    intro: "A connected account gives a CLI access to a provider. The provider decides which models and limits are available.",
    steps: [
      ["Check the identity", "On the Accounts step, check the masked email when available. Select the accounts you want to use. Switch account opens the available profile or sign-in options."],
      ["Connect later", "Open Settings → Providers to check connections. Complete sign-in in the provider’s browser window and return to the app. You need one connected CLI to inspect a folder."],
      ["Pick a model", "Leave Model on Auto or select a provider and model. Effort appears on supported models. Choosing an agent in the route menu sends work directly to it and can allow edits."],
    ],
  },
  {
    title: "Share context and delegate",
    intro: "Keep follow-up questions in the same project chat so the agent can use earlier answers.",
    steps: [
      ["Keep decisions together", "Use Team & instructions to save project preferences. Include conventions and checks you expect on future tasks."],
      ["Give a precise task", "Name the feature, files to leave alone and how to verify the result. Use Context to attach specific material. Skills lets you choose instructions found in this project."],
      ["Review the result", "Compare the changed files with your request. Check which tests actually ran before keeping changes. Connected providers may receive prompts and relevant files. Keep secrets outside the project."],
    ],
    example: "Find the test files and summarize what they cover. Cite one existing test and one gap.",
  },
  {
    title: "Monitor work and usage",
    intro: "Open Monitor to follow a task alongside the conversation.",
    steps: [
      ["Execution timeline", "See which agents received assignments and how work moved between them. A direct answer may have no assignments."],
      ["Account usage", "Check available usage and capacity indicators. Reported tokens can include cached input. Estimates may differ from the provider’s billing or remaining quota."],
      ["Budget and limits", "Set a token budget in Team & instructions. A running call can exceed the estimate. If a switch is proposed, review the destination account before approving it."],
    ],
  },
  {
    title: "Terminals and troubleshooting",
    intro: "The terminal is an interactive shell. The app can call a CLI for a task while its terminal is closed.",
    steps: [
      ["Check your folder", "Open a terminal from Workspace and run pwd to see the current directory. Use git status in a Git project to check local changes."],
      ["Missing files", "Check the project at the top. Reopen the correct folder if it moved, select Ask project and include a relative path. Check file permissions if the CLI reports access denied."],
      ["No response", "Check the local engine indicator, open Monitor for pending approvals and check Settings → Providers for sign-in or quota issues."],
    ],
  },
  {
    title: "Keyboard shortcuts",
    intro: isMacPlatform()
      ? "Use these shortcuts while the app is focused."
      : "Use Ctrl on Windows and Linux. Shortcuts adapt automatically on macOS.",
    steps: [
      ["F1  /  Esc", "Open this guide or close it."],
      [`${formatShortcut("⌘ K")}  /  ${formatShortcut("⌘ ,")}`, "Open command palette or settings."],
      [`${formatShortcut("⌘ B")}  /  ${formatShortcut("⌘ J")}`, "Toggle the sidebar or workspace pane."],
      [formatShortcut("⌘ ⇧ 1 / 2 / 3"), "Show Chat, Workspace or Monitor."],
      [formatShortcut("⌘ ⇧ N"), "Start a new chat in the current project."],
      [formatShortcut("⌘ ⇧ L"), "Switch between Plan only and Auto."],
      [formatShortcut("⌘ /"), "Focus the message box. Enter sends a message. Shift + Enter starts a new line."],
    ],
  },
];

export function ProjectGuide({ onDraft, canDraft }: {
  onDraft: (prompt: string) => void;
  canDraft: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const article = useRef<HTMLElement>(null);
  const [index, setIndex] = useState(0);
  const topic = topics[index];
  const open = () => dialog.current?.showModal();
  useEffect(() => {
    const help = (event: KeyboardEvent) => {
      if (event.key !== "F1" || document.querySelector("dialog[open]")) return;
      event.preventDefault();
      open();
    };
    window.addEventListener("keydown", help);
    return () => window.removeEventListener("keydown", help);
  }, []);
  const select = (i: number) => {
    setIndex(i);
    article.current?.scrollTo(0, 0);
  };
  return (
    <>
      <button type="button" onClick={open} aria-haspopup="dialog" aria-label="Guide (F1)" title="What's inside (F1)"
        className={buttonClass("ghost", "sm", "text-accent-fg hover:bg-accent-soft hover:text-accent-fg")}>
        <BookOpen className="size-3.5" /><span className="hidden md:inline">Guide</span>
      </button>
      <dialog
        ref={dialog}
        aria-labelledby="guide-title"
        data-guide
        onClick={(e) => {
          if (e.target === dialog.current) dialog.current.close();
        }}
        className={dialogClass + " h-[min(580px,90dvh)] w-[min(830px,94vw)]"}
      >
        <div className="flex h-full flex-col">
          <DialogHeader title="What's inside" titleId="guide-title" icon={BookOpen} closeLabel="Close guide" onClose={() => dialog.current?.close()}>
            <span className="hidden text-xs text-fg-subtle sm:inline">F1 opens this guide</span>
          </DialogHeader>
          <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
            <nav aria-label="Guide topics" className="hidden w-56 shrink-0 overflow-auto border-r border-line bg-surface-sunken p-2 sm:block">
              {topics.map((item, i) => (
                <button type="button" key={item.title} onClick={() => select(i)} aria-current={index === i ? "page" : undefined}
                  className="mb-0.5 flex w-full items-center justify-between gap-1 rounded-md px-2.5 py-2 text-left text-ui text-fg-muted transition-colors hover:bg-surface-hover hover:text-fg aria-[current=page]:bg-surface-selected aria-[current=page]:font-semibold aria-[current=page]:text-accent-fg">
                  {item.title}{index === i && <ChevronRight className="size-4 shrink-0" />}
                </button>
              ))}
            </nav>
            <NativeSelect aria-label="Guide topic" size="md" value={index} onChange={e => select(Number(e.target.value))}
              wrapperClassName="m-3 sm:hidden">
              {topics.map((item, i) => <option key={item.title} value={i}>{item.title}</option>)}
            </NativeSelect>
            <article ref={article} tabIndex={0} className="min-h-0 flex-1 overflow-y-auto px-6 py-5 text-ui leading-relaxed sm:px-8 sm:py-7">
              <h3 aria-live="polite" className="text-xl font-semibold tracking-tight">{topic.title}</h3>
              <p className="mt-2 text-fg-muted">{topic.intro}</p>
              <ol className="mt-5 space-y-4">
                {topic.steps.map(([title, body], i) => (
                  <li key={title} className="flex gap-3">
                    <span className="pt-0.5 font-mono text-xs text-accent-fg">{String(i+1).padStart(2,"0")}</span>
                    <div><h4 className="text-ui font-semibold">{title}</h4><p className="text-fg-muted">{body}</p></div>
                  </li>
                ))}
              </ol>
              {topic.example && (
                <div className="mt-6 rounded-lg border border-line bg-surface-sunken p-4">
                  <p className="mb-1 text-2xs font-semibold uppercase tracking-wider text-fg-subtle">Example</p>
                  <p>{topic.example}</p>
                  <button type="button" disabled={!canDraft}
                    className={buttonClass("accent", "sm", "mt-3")}
                    onClick={() => { dialog.current?.close(); onDraft(topic.example!); }}>
                    <ArrowDownLeft className="size-3.5" />Draft in Ask project
                  </button>
                  {!canDraft && <p className="mt-2 text-xs text-fg-subtle">Open a project and start with an empty message to use this example.</p>}
                </div>
              )}
            </article>
          </div>
        </div>
      </dialog>
    </>
  );
}
