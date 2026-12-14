import { OrchestratorLogo } from "./OrchestratorLogo";

export function Loader({ visible }: { visible: boolean }) {
  if (!visible) return null;
  return (
    <div role="status" aria-label="Starting AI Orchestrator" className="fixed inset-0 z-[100] flex items-center justify-center bg-[#f8f7fc] dark:bg-[#101119]">
      <div className="flex flex-col items-center gap-4">
        <OrchestratorLogo size={44} />
        <div className="text-sm font-medium tracking-tight text-zinc-800 dark:text-zinc-100">
          AI Orchestrator
        </div>
        <div className="h-[2px] w-40 overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-800">
          <div className="h-full w-1/2 motion-safe:animate-pulse rounded-full bg-violet-600 dark:bg-violet-300" />
        </div>
      </div>
    </div>
  );
}
