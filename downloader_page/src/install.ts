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
