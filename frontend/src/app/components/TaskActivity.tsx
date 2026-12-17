import { useRef, useState } from "react";
import { ArrowRight, LoaderCircle, PauseCircle } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "../lib/api";
import { usePolling } from "../lib/usePolling";

type Ticket = {
  id: string; slug: string; source: string; project: string; title: string; task: string;
  session: number; kind: "chat" | "worker";
  options: {profile: string; label: string; account: string}[];
};
type Handoff = {from:string; to:string; options:string[]; tokens:number; changed_files:number; reset_at:number|null};
type Job = {id:number;execution_id?:string;hold?:{used?:number;next?:number;cap:number;proposed:number;repeat?:boolean};handoff?:Handoff;session_id: number; agent: string; project: string; task?: string; title: string; status: string; reason?: string};
type Activity = {jobs: Job[]; approvals: Ticket[]};
type Profile = {slug: string; label: string; active: number; remaining?: number; account?: string; profile: string};
type Receipt = {slug: string; profile: string; tokens: number | null; calls: number; account: string};
const names: Record<string,string> = {codex:"Codex", claude:"Claude", gemini:"Antigravity"};

export function TaskActivity({monitor, busy, openMonitor}: {monitor:boolean; busy:boolean; openMonitor:()=>void}) {
  const [data,setData] = useState<Activity>({jobs:[],approvals:[]});
  const [saving,setSaving] = useState("");
  const [offline,setOffline] = useState(false);
  const revision = useRef(0);
  async function refresh(signal?:AbortSignal) {
    const id = ++revision.current;
    try {
      const res = await apiFetch("/orchestrator/activity",{signal,timeoutMs:4000});
      if (!res.ok) throw new Error();
      const next = await res.json();
      if (!signal?.aborted && id === revision.current) {setData(next);setOffline(false);}
    } catch {if (!signal?.aborted && id === revision.current) setOffline(true);}
  }
  usePolling(refresh,busy || data.jobs.length || monitor ? 1800 : 6500);
  async function decide(ticket: Ticket, profile: string | null) {
    if (saving) return;
    setSaving(ticket.id);
    try {
      const res = await apiFetch("/orchestrator/activity/" + ticket.id,{
        method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({profile}),timeoutMs:22000,
      });
      const result = await res.json();
      if (!res.ok) throw new Error(result.detail || "Could not confirm this choice.");
      toast.success(profile ? "Resuming with the selected login." : "Stopped this task.");
    } catch (e) {toast.error(e instanceof Error ? e.message : "Refresh to check the decision.");}
    finally {await refresh();setSaving("");}
  }
  async function decideBudget(job:Job,resume:boolean){
    if (saving) return;
    setSaving("budget-"+job.id);
    try {
      const r=await apiFetch("/orchestrator/budget/"+job.id,{
        method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({resume}),
      });
      if(!r.ok) throw Error();
      toast.success(resume?"Approved for this request only.":"Stopped remaining assignments.");
    } catch {toast.error("Could not update this pause. Refresh and try again.");}
    finally {await refresh();setSaving("");}
  }
  async function decideHandoff(job:Job, action:"handoff"|"wait"|"stop", agent?:string){
    if (saving) return;
    setSaving("handoff-"+job.id);
    try {
      const r=await apiFetch("/orchestrator/handoff/"+job.id,{
        method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({action,agent}),
      });
      const result=await r.json().catch(()=>({}));
      if(!r.ok) throw Error(typeof result.detail==="string"?result.detail:"");
      toast.success(action==="handoff"?"Handing off to "+(names[agent ?? ""] ?? "the next agent")+".":action==="wait"?"Waiting for the quota reset.":"Stopped this task.");
    } catch (e) {toast.error(e instanceof Error && e.message ? e.message : "Could not update this pause. Refresh and try again.");}
    finally {await refresh();setSaving("");}
  }
  async function stopJob(job: Job) {
    if (!job.execution_id || saving) return;
    setSaving("stop-" + job.execution_id);
    try {
      const r = await apiFetch("/orchestrator/runs/" + encodeURIComponent(job.execution_id) + "/cancel", { method: "POST" });
      if (!r.ok) throw Error();
      toast.info("Stopped background task.");
    } catch { toast.error("Could not stop background task."); }
    finally { await refresh(); setSaving(""); }
  }
  const running = data.jobs.filter(j=>j.status==="running").length;
  if (!monitor && !data.approvals.length && !data.jobs.length) return null;
  return <div className="max-h-[38vh] shrink-0 overflow-y-auto border-b border-zinc-200 text-xs dark:border-white/10">
    {data.jobs.map(j=>j.hold && <section key={j.id} aria-label="Budget approval" className="border-l-4 border-amber-500 bg-amber-50 px-5 py-3 dark:bg-amber-400/10">
      <h3 className="font-semibold">{j.reason}</h3>
      <p className="my-1">{j.project} / {j.title} · {j.task}</p>
      {j.hold.next!=null && <p>Reported or reserved {j.hold.used?.toLocaleString()} · Next estimate {j.hold.next.toLocaleString()} · Token budget {j.hold.cap.toLocaleString()}</p>}
      <div className="mt-2 flex flex-wrap gap-2">
        <button disabled={!!saving||offline} className="rounded-md bg-violet-700 px-3 py-2 text-white" onClick={()=>void decideBudget(j,true)}>
          {j.hold.proposed>j.hold.cap?"Raise to "+j.hold.proposed.toLocaleString()+" for this run":"Resume this run"}
        </button>
        <button disabled={!!saving||offline} className="rounded-md border border-zinc-400 px-3 py-2" onClick={()=>void decideBudget(j,false)}>Stop pending work</button>
      </div>
    </section>)}
    {data.jobs.map(j=>j.handoff && <section key={"handoff-"+j.id} aria-label="Quota handoff" className="border-l-4 border-amber-500 bg-amber-50 px-5 py-3 dark:bg-amber-400/10">
      <h3 className="flex items-center gap-2 font-semibold"><PauseCircle size={16}/> {names[j.handoff.from]} reached its limit</h3>
      <p className="mt-1 break-words">{j.project} / {j.title} · {j.task}</p>
      <p className="mt-1 leading-5 text-zinc-600 dark:text-zinc-300">
        Another agent needs about {j.handoff.tokens.toLocaleString()} tokens to catch up
        {j.handoff.changed_files ? ", including "+j.handoff.changed_files+(j.handoff.changed_files===1?" changed file":" changed files") : ""}.
        {j.handoff.reset_at ? " "+names[j.handoff.from]+" resets at "+new Date(j.handoff.reset_at*1000).toLocaleTimeString([],{hour:"2-digit",minute:"2-digit"})+"." : " The reset time is unknown."}
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        {j.handoff.options.map(agent=><button type="button" key={agent} disabled={!!saving||offline}
          className="flex items-center gap-1 rounded-md bg-violet-700 px-3 py-2 font-medium text-white hover:bg-violet-600 disabled:opacity-60"
          onClick={()=>void decideHandoff(j,"handoff",agent)}>Hand off to {names[agent]} <ArrowRight size={14}/></button>)}
        {j.handoff.reset_at && <button type="button" disabled={!!saving||offline} className="rounded-md border border-zinc-400/60 px-3 py-2"
          onClick={()=>void decideHandoff(j,"wait")}>Wait for {names[j.handoff.from]}</button>}
        <button type="button" disabled={!!saving||offline} className="rounded-md border border-zinc-400/60 px-3 py-2"
          onClick={()=>void decideHandoff(j,"stop")}>Stop task</button>
        {saving==="handoff-"+j.id && <LoaderCircle className="animate-spin self-center" size={14}/>}
      </div>
    </section>)}
    {data.approvals.map(t=><section key={t.id} aria-label="Account approval" className="border-l-4 border-amber-500 bg-amber-50 px-5 py-3 dark:bg-amber-400/10">
      <h3 className="flex items-center gap-2 font-semibold"><PauseCircle size={16}/> {names[t.slug]} reached its limit · {t.source}</h3>
      <p className="mt-1 break-words">{t.project} / {t.title} · {t.task}</p>
      <p className="mt-1 leading-5 text-zinc-600 dark:text-zinc-300">Share this task’s context and use another login’s quota once. Your default stays selected.
        {t.kind==="chat" && " Chat approvals expire after 90 seconds."}</p>
      <div className="mt-2 flex flex-wrap gap-2">{t.options.map(o=><button type="button" key={o.profile} disabled={!!saving || offline}
        className="flex items-center gap-1 rounded-md bg-violet-700 px-3 py-2 font-medium text-white hover:bg-violet-600 disabled:opacity-60"
        onClick={()=>void decide(t,o.profile)}>Resume with {o.label} · {o.account} <ArrowRight size={14}/></button>)}
        <button className="rounded-md border border-zinc-400/60 px-3 py-2" disabled={!!saving || offline} onClick={()=>void decide(t,null)}>Stop task</button>
        {saving===t.id && <LoaderCircle className="animate-spin self-center" size={14}/>}
      </div>
    </section>)}
    {(monitor || data.jobs.length>0) && <div className="bg-white px-5 py-2 dark:bg-[#101217]">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium">{offline ? "Reconnecting to task monitor…" : data.jobs.length ? running+" running · "+(data.jobs.length-running)+" queued or waiting" : "No background tasks"}</span>
        {!monitor && <button onClick={openMonitor} className="font-medium text-violet-700 dark:text-violet-300">Open monitor →</button>}
      </div>
      {monitor && data.jobs.map((j,i)=><div key={i} className="mt-2 flex flex-wrap items-center gap-x-3 border-t border-zinc-500/15 pt-2">
        <span className="font-medium text-violet-700 dark:text-violet-300">{names[j.agent]}</span>
        <span className="min-w-0 grow truncate">{j.project} / {j.title} · {j.task || "Assignment"}</span>
        <span>{j.reason || j.status}</span>
        {j.execution_id && <button type="button" disabled={!!saving || offline}
          onClick={()=>void stopJob(j)}
          className="rounded border border-rose-500/30 bg-rose-500/10 px-2 py-0.5 text-[11px] font-medium text-rose-700 hover:bg-rose-500/20 disabled:opacity-50 dark:text-rose-300">
          Stop
        </button>}
      </div>)}
    </div>}
  </div>;
}

export function AccountMonitor() {
  const [data,setData] = useState<{profiles:Profile[];usage:Receipt[]}>();
  const [failed,setFailed] = useState(false);
  usePolling(async signal=>{
    try {
      const res=await apiFetch("/onboarding/accounts",{signal,timeoutMs:8000});
      if (!res.ok) throw new Error();
      const next=await res.json();
      if (!signal.aborted) {setData(next); setFailed(false);}
    } catch {if (!signal.aborted) setFailed(true);}
  },15000);
  return <section aria-label="Quota monitor">
    <h2 className="text-base font-semibold">Account usage</h2>
    <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">Completed calls on this device · CLI tokens can include cached input. Remaining quota comes from the selected login when available.</p>
    {failed ? <p role="status">Usage unavailable. Reconnecting…</p> : !data ? <p role="status">Checking accounts…</p> :
      <div className="mt-3 divide-y divide-zinc-500/15 text-xs">
        {data.profiles.map(p=>{
          const rows=data.usage.filter(r=>r.slug===p.slug && r.profile===p.profile);
          const tokens=rows.reduce((s,r)=>s+(r.tokens??0),0);
          const calls=rows.reduce((s,r)=>s+r.calls,0);
          const pct=p.remaining == null ? null : Math.round(p.remaining*100);
          return <div key={p.slug+p.profile} className="flex flex-wrap items-center justify-between gap-x-6 gap-y-1 py-2.5">
            <div className="min-w-44 flex-1"><span className="font-medium">{names[p.slug]} · {p.label}</span>
              {!!p.active && <span className="ml-2 text-violet-600 dark:text-violet-300">Selected</span>}
              {p.account && <div className="mt-0.5 text-zinc-500 dark:text-zinc-400">{p.account}</div>}</div>
            <span className="tabular-nums">{calls} {calls===1?"call":"calls"}{tokens ? " · "+tokens.toLocaleString()+" tokens" : ""}</span>
            <div className="w-32 text-right tabular-nums">
              {pct==null ? (p.active?"No estimate":"Inactive") : <>{pct}% remaining<div className="mt-1 h-1 overflow-hidden rounded-full bg-zinc-500/20">
                <div className={pct<=15?"h-full bg-amber-500":"h-full bg-emerald-500"} style={{width:pct+"%"}}/></div></>}
            </div>
          </div>;
        })}
      </div>}
  </section>;
}
