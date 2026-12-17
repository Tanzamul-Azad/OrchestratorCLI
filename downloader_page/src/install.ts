/// <reference types="vite/client" />
const verify = document.querySelector<HTMLDetailsElement>("#verify")!;
function revealChecksum() {
  if (location.hash === "#verify") verify.open = true;
}
window.addEventListener("hashchange", revealChecksum);
document.querySelectorAll('a[href="#verify"]').forEach(link => {
  link.addEventListener("click", () => { verify.open = true; });
});
revealChecksum();

// Keep the design demo available locally without shipping its dependencies to testers.
if (import.meta.env.DEV && location.pathname === "/demo") {
  const root = document.createElement("div");
  root.id = "root";
  document.body.replaceChildren(root);
  void import("./main");
}

// This is a local, interactive example. It never starts an agent.
const steps = document.querySelector<HTMLOListElement>("#steps")!;
const brief = document.querySelector<HTMLElement>("#brief")!;
const calls = document.querySelector<HTMLElement>("#calls")!;
const original = steps.cloneNode(true);
const example = brief.textContent;
const note = document.querySelector<HTMLElement>("#mode-note")!;
const buttons = document.querySelectorAll<HTMLButtonElement>("[data-mode]");
type Mode = { note: string; brief?: string; calls?: string; step?: [string, string, string] };
const modes: Record<string, Mode> = {
  ask: {
    note: "Ask project: answers questions about your files without changing them.",
    brief: "Where is the cart total calculated?",
    calls: "1 answer",
    step: ["Answer", "Sol", "One helper reads the project and replies. No files change."],
  },
  plan: {
    note: "Plan only: a plan to read first, with no edits.",
    calls: "1 plan",
    step: ["Plan", "Astra", "Map the form, API and acceptance checks. No files change."],
  },
  auto: {
    note: "Auto: picks one helper for small jobs or a team for bigger ones, and can edit files.",
    brief: "Fix the total in cart.js. Change only cart.js.",
    calls: "1 assignment",
    step: ["Debug", "Sol", "One worker receives the project instructions, edits the named file and reports its checks. Auto can skip a separate planning call for this scope."],
  },
  team: {
    note: "Team workflow: a planner, helpers and a final reviewer. It uses the most usage.",
  },
};
buttons.forEach(button => button.addEventListener("click", () => {
  const mode = modes[button.dataset.mode ?? "team"];
  buttons.forEach(b => b.setAttribute("aria-pressed", String(button === b)));
  note.textContent = mode.note;
  brief.textContent = mode.brief ?? example;
  calls.textContent = mode.calls ?? "5 stages";
  if (!mode.step) {
    steps.replaceChildren(...Array.from(original.cloneNode(true).childNodes));
    return;
  }
  const item = document.createElement("li");
  for (const [tag, text] of [["b", mode.step[0]], ["span", mode.step[1]], ["p", mode.step[2]]]) {
    const element = document.createElement(tag);
    element.textContent = text;
    item.append(element);
  }
  steps.replaceChildren(item);
}));
