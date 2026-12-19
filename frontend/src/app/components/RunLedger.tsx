import type { Msg, CliUsage } from "./ChatView";
import { ChevronDown } from "lucide-react";

type Stage = {
  label: string;
  provider?: string;
  account?: string | null;
  status: string;
  tokens?: number | null;
  usage?: CliUsage | null;
  start?: string;
  end?: string;
};

const format = (n: number) => n.toLocaleString();

export function stagesFor(m: Msg): Stage[] {
  const rows: Stage[] = (m.rejected_planners ?? []).map(p => ({
    label: "Plan retry", provider: p.provider_id, status: "rejected", tokens: p.reported_tokens,
    usage: p.cli_usage,
  }));
  // Older failed plans also copied the last rejection to the top-level receipt.
  const rejectedOnly = m.plan_quality === "degraded" && m.plan_quality_reason === "invalid plan" && rows.length > 0;
  if (!rejectedOnly && (m.provider_id || m.reported_tokens != null)) rows.push({
    label: "Plan", provider: m.provider_id, account: m.account, usage: m.cli_usage,
    tokens: m.reported_tokens, status: m.plan_quality === "degraded" ? "failed" : "done",
  });
  for (const d of m.divisions ?? []) {
    const label = d.task_id === "leader-review" ? "Final review" : d.task_id || d.role || "Work";
    const attempts = d.attempts ?? [];
    if (!attempts.length) rows.push({label, provider: d.short, status: d.status, tokens: d.reported_tokens});
    attempts.forEach((a, i) => rows.push({
      label, provider: a.agent, status: a.status, account: a.account, start: a.started_at, end: a.finished_at,
      usage: a.cli_usage, tokens: a.reported_tokens ?? (i === attempts.length - 1 ? d.reported_tokens : null),
    }));
  }
  return rows;
}

export function usageParts(row: Stage) {
  const u = row.usage;
  const provider = row.provider?.replace(/-cli$/, "");
  if (!provider || !["codex", "claude", "gemini"].includes(provider) || u?.input_tokens == null ||
      (provider === "claude" && u.cache_creation_input_tokens == null) ||
      u.cached_input_tokens == null || u.output_tokens == null || u.cached_input_tokens > u.input_tokens ||
      u.input_tokens + u.output_tokens !== row.tokens) return null;
  return [u.input_tokens - u.cached_input_tokens, u.cached_input_tokens, u.output_tokens];
}

// Matches CACHED_READ_WEIGHT in backend/services/orchestrator/policy.py: providers
// bill a cached input read at about a tenth of new input.
const CACHED_READ_WEIGHT = 0.1;

export function budgetSpend(rows: Stage[]) {
  return rows.reduce((sum, row) => {
    if (row.tokens == null) return sum;
    const cached = Math.min(row.usage?.cached_input_tokens ?? 0, row.tokens);
    return sum + Math.max(0, Math.round(row.tokens - cached * (1 - CACHED_READ_WEIGHT)));
  }, 0);
}

export function RunLedger({message}: {message: Msg}) {
  const rows = stagesFor(message);
  const total = rows.reduce((sum, row) => sum + (row.tokens ?? 0), 0);
  const spent = budgetSpend(rows);
  const budget = Math.max(0,...(message.divisions ?? []).map(d=>d.budget ?? 0));
  const estimate = (message.divisions ?? []).reduce((n,d)=>n+(d.estimate??0),message.reported_tokens??0);
  const partial = rows.some(row => row.tokens == null);
  const parts = rows.filter(row => row.tokens != null).map(usageParts);
  const breakdown = total > 0 && parts.every(Boolean) ?
    [0, 1, 2].map(i => parts.reduce((sum, entry) => sum + entry![i], 0)) : null;
  const cacheWrites = rows.reduce((sum, row) => sum + (row.usage?.cache_creation_input_tokens ?? 0), 0);
  const active = rows.filter(r => r.status === "running").length;
  const paused = (message.divisions ?? []).filter(d => d.status === "waiting").length;
  const failed = message.divisions?.some(d => d.status === "failed") ||
    (!message.divisions?.length && message.plan_quality === "degraded");
  const settled = message.divisions?.every(d => d.status === "done");
  const status = active ? active + " running" : paused ? "Waiting" : failed ? "Needs attention" : settled ? "Complete" : "Queued";
  return <details className="group rounded-lg border border-line bg-surface-raised">
    <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-2 gap-y-1 rounded-lg px-3 py-2.5 text-xs hover:bg-surface-hover">
      <span className={"inline-flex items-center gap-1.5 font-semibold " + (failed || paused ? "text-amber-700 dark:text-amber-300" : "text-teal-700 dark:text-teal-300")}><span className="size-1.5 rounded-full bg-current"/>{status}</span>
      <span className="text-fg-subtle">Run receipt</span>
      <span className="ml-auto font-medium tabular-nums text-fg">{total ? format(total) + " reported tokens" : "Usage pending"}</span>
      <ChevronDown size={14} className="text-fg-subtle transition-transform group-open:rotate-180"/>
    </summary>
    <div className="space-y-2.5 border-t border-line px-3 pb-3 pt-2.5 text-xs text-fg-muted">
      {budget>0 && <div className="space-y-1.5">
        <p className="flex flex-wrap justify-between gap-2"><span>Estimated {format(estimate)} · used {format(spent)}</span><span>Token budget {format(budget)}</span></p>
        <progress className="block h-1.5 w-full accent-violet-500" value={Math.min(spent,budget)} max={budget} aria-label="Budget used"/>
        {spent<total && <p>Cached input counts at a tenth toward the budget, as providers bill it.</p>}
        {spent>budget && <p className="text-amber-700 dark:text-amber-300">This request used more than its token budget. Further assignments require approval.</p>}
      </div>}
      {breakdown && <>
        {partial && <p>Breakdown for reported stages only</p>}
        <div className="flex h-1.5 overflow-hidden rounded-full" aria-hidden>
          {breakdown.map((n,i) => <span key={i} style={{width: n/total*100+"%"}} className={["bg-violet-500","bg-teal-500","bg-amber-500"][i]}/>)}
        </div>
        <div className="flex flex-wrap gap-x-3 gap-y-1 tabular-nums">
          {breakdown.map((n,i) => <span key={i} className="inline-flex items-center gap-1">
            <span className={"size-2 rounded-full "+["bg-violet-500","bg-teal-500","bg-amber-500"][i]}/>
            {format(n)} {["new input","cached input","output"][i]}
          </span>)}
        </div>
      </>}
      {cacheWrites > 0 && <p>{format(cacheWrites)} cache write tokens are included in new input.</p>}
      {rows.some(({usage:u}) => u?.input_tokens != null && (u.cached_input_tokens ?? 0) > u.input_tokens) &&
        <p>The CLI reported more cache reads than input tokens. Only the reported total is used for this stage.</p>}
      <ol className="divide-y divide-line">
        {rows.map((r,i) => {
          const seconds = r.end && r.start ? Math.round((Date.parse(r.end)-Date.parse(r.start))/1000) : null;
          return <li key={i} className="flex items-center justify-between gap-3 py-1.5">
            <div className="min-w-0 break-words"><strong className="font-semibold text-fg">{r.label}</strong> · {r.provider} {r.account && " · "+r.account}
              <div className="capitalize text-fg-subtle">{r.status}{seconds != null && Number.isFinite(seconds) && " · "+seconds+"s"}</div>
            </div>
            <span className="shrink-0 tabular-nums text-fg">{r.tokens == null ? "—" : format(r.tokens)}</span>
          </li>;
        })}
      </ol>
      <p className="text-fg-subtle">{partial && "Only stages with reported usage are counted. "}Input includes cached reads when reported. Check your provider for quota and billing.</p>
    </div>
  </details>;
}
