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
const buttons = document.querySelectorAll<HTMLButtonElement>("[data-mode]");
buttons.forEach(button => button.addEventListener("click", () => {
  const quick = button.dataset.mode === "quick";
  buttons.forEach(b => b.setAttribute("aria-pressed", String(button === b)));
  brief.textContent = quick ? "Fix the total in cart.js. Change only cart.js." : example;
  calls.textContent = quick ? "1 assignment" : "5 stages";
  if (!quick) {
    steps.replaceChildren(...Array.from(original.cloneNode(true).childNodes));
    return;
  }
  const item = document.createElement("li");
  for (const [tag, text] of [["b","Debug"],["span","Sol"],["p","One worker receives the project instructions, edits the named file and reports its checks. Auto can skip a separate planning call for this scope."]]) {
    const element = document.createElement(tag);
    element.textContent = text;
    item.append(element);
  }
  steps.replaceChildren(item);
}));
