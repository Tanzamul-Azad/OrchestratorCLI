import { BookOpen, ChevronRight, X, ArrowDownLeft } from "lucide-react";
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
    example: "Find the Achievements section in this portfolio. Which file contains it and where would a scholarship photo go?",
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
      ["Budget and limits", "Set an estimated budget in Team & instructions. A running call can exceed the estimate. If a switch is proposed, review the destination account before approving it."],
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
    intro: "Use Ctrl on Windows. Use the Command key on macOS keyboards.",
    steps: [
      ["F1  /  Esc", "Open this guide or close it."],
      ["Ctrl + K  /  Ctrl + ,", "Open search or settings."],
      ["Ctrl + Shift + 1, 2 or 3", "Show Chat, Workspace or Monitor."],
      ["Ctrl + Shift + N", "Start a new chat in the current project."],
      ["Ctrl + Shift + L", "Switch between Plan only and Auto."],
      ["Ctrl + /", "Focus the message box. Enter sends a message. Shift + Enter starts a new line."],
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
      <button type="button" onClick={open} aria-haspopup="dialog" aria-label="What's inside" title="What's inside (F1)"
        className="inline-flex shrink-0 items-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium text-violet-700 hover:bg-violet-50 dark:text-violet-300 dark:hover:bg-violet-900/30">
        <BookOpen className="size-4" /><span className="hidden xl:inline">What's inside</span>
      </button>
      <dialog ref={dialog} aria-labelledby="guide-title" data-guide
        className="m-auto h-[min(580px,90dvh)] w-[min(830px,94vw)] rounded-2xl border border-zinc-200 bg-white p-0 text-zinc-900 shadow-2xl backdrop:bg-zinc-950/45 dark:border-zinc-700 dark:bg-[#111318] dark:text-zinc-100">
        <div className="flex h-full flex-col">
          <header className="flex items-center gap-3 border-b border-zinc-500/15 px-5 py-3">
            <BookOpen className="size-5 text-violet-500" />
            <h2 id="guide-title" className="flex-1 text-base font-semibold">What's inside</h2>
            <button type="button" aria-label="Close guide" onClick={() => dialog.current?.close()} className="rounded-md p-2 hover:bg-zinc-500/10"><X className="size-4" /></button>
          </header>
          <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
            <nav aria-label="Guide topics" className="hidden w-56 shrink-0 overflow-auto border-r border-zinc-500/15 bg-zinc-500/5 p-3 sm:block">
              {topics.map((item, i) => (
                <button type="button" key={item.title} onClick={() => select(i)} aria-current={index === i ? "page" : undefined}
                  className="mb-1 flex w-full items-center justify-between gap-1 rounded-lg px-3 py-2.5 text-left text-[13px] hover:bg-zinc-500/10 aria-[current=page]:bg-violet-500/10 aria-[current=page]:font-semibold aria-[current=page]:text-violet-700 dark:aria-[current=page]:text-violet-300">
                  {item.title}{index === i && <ChevronRight className="size-4 shrink-0" />}
                </button>
              ))}
            </nav>
            <select aria-label="Guide topic" value={index} onChange={e => select(Number(e.target.value))}
              className="m-3 rounded-lg border border-zinc-500/20 bg-white p-2 text-sm dark:bg-zinc-900 sm:hidden">
              {topics.map((item, i) => <option key={item.title} value={i}>{item.title}</option>)}
            </select>
            <article ref={article} tabIndex={0} className="min-h-0 flex-1 overflow-y-auto px-6 py-5 text-[13px] leading-relaxed sm:px-8 sm:py-7">
              <h3 aria-live="polite" className="text-xl font-semibold tracking-tight">{topic.title}</h3>
              <p className="mt-2 text-zinc-600 dark:text-zinc-400">{topic.intro}</p>
              <ol className="mt-5 space-y-4">
                {topic.steps.map(([title, body], i) => (
                  <li key={title} className="flex gap-3">
                    <span className="pt-0.5 font-mono text-xs text-violet-600 dark:text-violet-400">{String(i+1).padStart(2,"0")}</span>
                    <div><h4 className="font-semibold">{title}</h4><p className="text-zinc-600 dark:text-zinc-400">{body}</p></div>
                  </li>
                ))}
              </ol>
              {topic.example && (
                <div className="mt-5 border-l-2 border-violet-400 pl-4">
                  <p>{topic.example}</p>
                  <button type="button" disabled={!canDraft}
                    className="mt-2 inline-flex items-center gap-1 font-semibold text-violet-700 disabled:opacity-50 dark:text-violet-300"
                    onClick={() => { dialog.current?.close(); onDraft(topic.example!); }}>
                    <ArrowDownLeft className="size-4" />Draft in Ask project
                  </button>
                  {!canDraft && <p className="text-xs text-zinc-500">Open a project and start with an empty message to use this example.</p>}
                </div>
              )}
            </article>
          </div>
        </div>
      </dialog>
    </>
  );
}
