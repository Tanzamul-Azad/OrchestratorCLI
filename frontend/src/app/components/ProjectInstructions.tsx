import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { SlidersHorizontal } from "lucide-react";
import { buttonClass } from "./ui/button";
import { fieldClass } from "./ui/field";
import { DialogFooter, DialogHeader, TabRow, dialogClass } from "./ui/surface";
import { toast } from "sonner";
import { apiFetch } from "../lib/api";
import type { ChatModelGroup } from "./GlobalChatBar";

const lanes = {planner: "Lead agent", quick: "Quick answers", ask: "Ask mode"};
const roles = {
  requirements: "Requirements", architecture: "Architecture", design: "UI & design",
  implementation: "Implementation", debugging: "Debugging", routine: "Small tasks", testing: "Tests", review: "Final review",
};
type Choice = {agent:string; model:string; effort:string};
type Quality = "fast"|"balanced"|"best";
const qualities: [Quality,string,string][] = [
  ["fast","Fast","Lighter models and low effort on small tasks. Fewest tokens."],
  ["balanced","Balanced","Lighter Claude model on small tasks; every edit uses each CLI's own effort."],
  ["best","Best","Each CLI's own model and effort, as when you use it directly. Most tokens."],
];
type Setup = {routes:Record<string,Choice>; budget:number; adapt:boolean; inline_small_files:boolean; share_new_sources:boolean; decisions:string; isolated:boolean|null; worker_mcp?:boolean; quality?:Quality; instructions:string;
  handoff?:Record<string,string[]>; handoff_ask_above?:number};
const agentNames: Record<string,string> = {claude:"Claude", codex:"Codex", gemini:"Antigravity"};
const defaultTakeover: Record<string,string[]> = {claude:["codex","gemini"], codex:["claude","gemini"], gemini:["claude","codex"]};
const askChoices: [number,string][] = [[-1,"Never: hand off automatically"],[15000,"When catching up needs over 15k tokens"],[30000,"When catching up needs over 30k tokens"],[60000,"When catching up needs over 60k tokens"],[0,"Always ask"]];
const field = fieldClass + " h-8 py-0 text-xs font-normal [&:is(textarea)]:h-auto [&:is(textarea)]:py-2";
const tabs = ["Roles", "Memory", "Limits"] as const;

export function ProjectInstructions({id,groups,draft,mode,target}:{id:number;groups:ChatModelGroup[];draft:string;mode:string;target:string}) {
  const [saved,setSaved]=useState<Setup>();
  const [form,setForm]=useState<Setup>();
  const [tab,setTab]=useState<typeof tabs[number]>("Roles");
  const [saving,setSaving]=useState(false);
  const [error,setError]=useState("");
  const [retry,setRetry]=useState(0);
  const dialog=useRef<HTMLDialogElement>(null);
  const path="/workspace/projects/"+id;
  useEffect(()=>{
    const ctrl=new AbortController();
    setError("");
    void Promise.all(["team","instructions"].map(async key=>{
      const r=await apiFetch(path+"/"+key,{signal:ctrl.signal});
      if(!r.ok)throw Error();
      return r.json();
    })).then(([team,memory])=>{
      if(!ctrl.signal.aborted)setSaved({...team,instructions:memory.text});
    }).catch(()=>{if(!ctrl.signal.aborted)setError("Could not load team settings.");});
    return ()=>ctrl.abort();
  },[path,retry]);
  const choices=groups.filter(g=>["codex-cli","claude-cli","gemini-cli"].includes(g.provider));
  function setRoute(role:string,value:string,effort="") {
    if(!form)return;
    const routes={...form.routes};
    const [agent,model]=value.split("|");
    if(agent) routes[role]={agent,model,effort}; else delete routes[role];
    setForm({...form,routes});
  }
  function example(){
    if(!form)return;
    const routes={...form.routes};
    for(const [role,agent,variant] of [
      ["planner","codex","astra"],["design","claude","sonnet"],["architecture","claude","opus"],
      ["implementation","gemini","neon"],["debugging","codex","sol"],["routine","codex","sol"],["review","claude","opus"],
    ]){
      const group=choices.find(g=>g.provider===agent+"-cli");
      if(!group || routes[role])continue;
      const model=group.models.find(m=>m.includes(variant));
      if(model) routes[role]={agent,model,effort:""};
    }
    setForm({...form,routes});
  }
  async function save(){
    if(!form || saving)return;
    setSaving(true);
    setError("");
    try{
      const res=await apiFetch(path+"/team",{method:"PUT",headers:{"Content-Type":"application/json"},body:JSON.stringify(form)});
      const value=await res.json().catch(()=>({}));
      if(!res.ok) {setError(typeof value.detail==="string"?value.detail:"Check model choices and budget.");return;}
      setSaved({...value,instructions:form.instructions.trim()});
      dialog.current?.close();
      toast.success("Project team saved for future requests.");
    }catch{setError("Could not save. Check the local engine and retry.");}
    finally{setSaving(false);}
  }
  const singleRead = /^(please )?(read[- ]only|explain|summari[sz]e) [\w/-]+\.\w+/i.test(draft);
  const lightweight = (mode==="auto" && singleRead) || target!=="auto" || /^@/.test(draft) || (mode==="auto" && /^(please )?(fix|update|edit|change) /i.test(draft) && / (change|edit|modify|update) only /i.test(draft));
  const estimate= Math.ceil((draft.length+(saved?.instructions.length??0)+(saved?.decisions.length??0))/3)
    +(lightweight?55000:mode==="team"?118000:16000)
    +(saved?.inline_small_files && lightweight?4608:0);
  const deciding = mode === "auto" && !lightweight;
  const over = !deciding && Boolean(saved?.budget && estimate>saved.budget);
  return <>
    <button type="button" className={buttonClass("accent", "sm")}
      onClick={()=>{if(!saved){setRetry(n=>n+1);return;}setError("");setForm(saved);dialog.current?.showModal();}}>
      <SlidersHorizontal size={13}/>{!saved && error?"Retry team setup":"Team & instructions"}
    </button>
    {saved && draft.trim() && <span className={"text-xs tabular-nums "+(over?"text-amber-700 dark:text-amber-300":"text-fg-subtle")} title={deciding ? "Auto checks scope and capacity on send. The budget is checked before each assignment." : "Rough estimate. Tool calls and history can change actual usage."}>
      {deciding ? "Auto · decides on send" : <>{over?"Check limit · ":""}~{Math.ceil(estimate/1000)}k {lightweight?"worker":mode==="team"?"team":"first call"}</>}{saved.budget?" / "+saved.budget.toLocaleString()+" cap":""}
    </span>}
    {createPortal(<dialog ref={dialog} aria-label="Team & instructions" onCancel={e=>{if(saving)e.preventDefault();}} className={dialogClass + " w-[min(94vw,650px)]"}>
      {form && <div className="flex max-h-[88vh] flex-col text-ui">
        <DialogHeader title="Team & instructions" icon={SlidersHorizontal} closeDisabled={saving} onClose={()=>dialog.current?.close()}/>
        <TabRow label="Team settings" tabs={tabs} value={tab} onChange={setTab}/>
        <div className="space-y-4 overflow-y-auto px-5 py-4">
          {tab==="Roles" && <>
            <fieldset className="space-y-2">
              <legend className="text-xs font-medium">Quality</legend>
              <div role="radiogroup" aria-label="Quality" className="grid grid-cols-3 gap-1 rounded-lg border border-line p-1">
                {qualities.map(([value,label])=><button type="button" key={value} role="radio" aria-checked={(form.quality||"balanced")===value}
                  onClick={()=>setForm({...form,quality:value})}
                  className={"rounded-md py-1.5 text-xs "+((form.quality||"balanced")===value?"bg-accent-solid font-medium text-white":"text-fg-muted hover:bg-muted")}>{label}</button>)}
              </div>
              <p className="text-xs text-fg-muted">{qualities.find(q=>q[0]===(form.quality||"balanced"))?.[2]} A model you choose below always wins.</p>
            </fieldset>
            <p className="rounded-lg border border-line px-3 py-2 text-xs leading-relaxed text-fg-muted">
              <span className="font-semibold text-fg">Lead agent</span> handles every Auto request in this project: it reads, edits and runs commands itself, and can hand work to the other agents. On Auto, the strongest signed-in agent leads: Claude Code, then Codex, then Antigravity. If the lead is signed out or out of quota, the next one takes over. A model picked in the chat always wins. The other roles apply to Team workflow.
            </p>
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-fg-muted">
              <span>Choose a model per role. Auto uses eligible agents.</span>
              <button type="button" onClick={example} disabled={!choices.length} className={buttonClass("link", "xs", "text-xs font-semibold")}>Fill available examples</button>
            </div>
            {!choices.length && <p className="text-xs text-amber-700 dark:text-amber-300">Connect a provider in Settings to choose models.</p>}
            <div className="divide-y divide-line">
              {Object.entries({...lanes,...roles}).map(([role,title])=>{
                const r=form.routes[role];
                const value=r?r.agent+"|"+r.model:"";
                const known=choices.some(g=>g.provider===r?.agent+"-cli" && (!r.model || g.models.includes(r.model)));
                return <div key={role} className="grid grid-cols-[minmax(0,1fr)_96px] items-center gap-2 py-2 sm:grid-cols-[120px_minmax(0,1fr)_96px]">
                  <label className="col-span-2 text-xs font-semibold text-fg sm:col-span-1" htmlFor={"role-"+role}>{title}</label>
                  <select id={"role-"+role} value={value} onChange={e=>setRoute(role,e.target.value)} className={field}>
                    <option value="">Auto</option>
                    {r&&!known&&<option value={value}>Unavailable · {r.model||r.agent}</option>}
                    {choices.map(g=><optgroup label={g.label} key={g.provider}>
                      <option value={g.provider.replace(/-cli$/,"")+"|"}>{g.label} · default</option>
                      {g.models.map(m=><option key={m} value={g.provider.replace(/-cli$/,"")+"|"+m}>{g.label} · {m}</option>)}
                    </optgroup>)}
                  </select>
                  <select className={field} disabled={!r||r.agent==="gemini"} aria-label={title+" effort"} value={r?.effort||""} onChange={e=>setRoute(role,value,e.target.value)}>
                    <option value="">Effort</option>{["low","medium","high","xhigh","max"].map(e=><option key={e}>{e}</option>)}
                  </select>
                </div>;
              })}
            </div>
            <p className="text-xs leading-relaxed text-fg-subtle">Worker choices are preferences. Capacity and independent review can require a different agent. Antigravity effort is part of the model name. Availability depends on your account.</p>
          </>}
          {tab==="Memory" && <>
            <p className="text-xs leading-relaxed text-fg-muted">These notes follow this project across chats and agent changes. Participating providers receive them. Leave out secrets.</p>
            <label className="block">Instructions<textarea rows={5} maxLength={4000} className={field+" mt-2"} placeholder="Conventions, boundaries, test commands…" value={form.instructions} onChange={e=>setForm({...form,instructions:e.target.value})}/></label>
            <label className="block">Saved decisions<textarea rows={5} maxLength={3000} className={field+" mt-2"} placeholder="Record decisions the next agent must keep…" value={form.decisions} onChange={e=>setForm({...form,decisions:e.target.value})}/></label>
          </>}
          {tab==="Limits" && <>
            <label className="block font-medium">Token budget per request<input className={field+" mt-2"} type="number" min={0} max={10000000} step={1} value={Number.isFinite(form.budget) ? form.budget : ""} onChange={e=>setForm({...form,budget:e.target.valueAsNumber})}/></label>
            {(!Number.isInteger(form.budget) || form.budget < 0 || form.budget > 10000000) && (
              <p role="alert" className="text-xs text-rose-700 dark:text-rose-300">
                Enter a whole number between 0 and 10,000,000.
              </p>
            )}
            <p className="text-xs leading-relaxed">Includes cached input. Zero turns off the budget. Estimates are checked between assignments. A call already running can exceed the budget. This cannot limit provider billing.</p>
            <label className="flex items-start gap-2"><input type="checkbox" checked={!!form.inline_small_files} onChange={e=>setForm({...form,inline_small_files:e.target.checked})}/>
              <span>Include small files to save a read
                <span className="block mt-1 text-xs leading-relaxed text-fg-muted">For a single-file Auto edit or “Read only file.csv”, send the named file (up to 4 KB) directly to the worker. Enable only for projects safe to share. This reads the file before the CLI asks for access.</span>
              </span>
            </label>
            <label className="flex items-start gap-2"><input type="checkbox" checked={!!form.share_new_sources} onChange={e=>setForm({...form,share_new_sources:e.target.checked})}/>
              <span>Reuse new files in testing and review
                <span className="block mt-1 text-xs leading-relaxed text-fg-muted">When edits run in parallel, send up to 16 KB of new code directly to testers and the final reviewer, including fallback providers. Only files named in your request and created in this run qualify. This can save a read but increase uncached input. Enable only for trusted projects.</span>
              </span>
            </label>
            <label className="flex items-start gap-2"><input type="checkbox" checked={form.adapt} onChange={e=>setForm({...form,adapt:e.target.checked})}/>Use project history for unassigned roles. When success rates match, prefer lower median token usage for similar tasks.</label>
            <label className="block font-medium">Parallel edits
              <select className={field+" mt-2"} value={form.isolated===true?"any":form.isolated===false?"off":"auto"}
                onChange={e=>setForm({...form,isolated:e.target.value==="any"?true:e.target.value==="off"?false:null})}>
                <option value="auto">Automatic: git worktrees</option>
                <option value="any">Also single-file copies outside git</option>
                <option value="off">Off: one edit at a time</option>
              </select>
              <span className="mt-1 block text-xs font-normal leading-relaxed text-fg-muted">Independent edits run at the same time. In a git project each gets its own worktree with your installed dependencies linked in, and only its own files are merged back.</span>
            </label>
            <label className="flex items-start gap-2"><input type="checkbox" checked={!!form.worker_mcp} onChange={e=>setForm({...form,worker_mcp:e.target.checked})}/>
              <span>Workers may use MCP servers
                <span className="block mt-1 text-xs leading-relaxed text-fg-muted">Off: Claude Code workers skip your MCP servers and plugins, which saves about 10,000 tokens on every step. Turn on if this project needs them; Claude Code's own approval rules still apply.</span>
              </span>
            </label>
            <p className="text-xs leading-relaxed">Single-file copies outside git contain declared source files and project guidance only, so leave them off for tasks that need a full build. Conflicting changes stop the handoff.</p>
            <TakeoverSettings form={form} setForm={setForm}/>
          </>}
        </div>
        <DialogFooter>
          {error&&<span role="alert" className="mr-auto text-xs text-rose-700 dark:text-rose-300">{error}</span>}
          <button type="button" className={buttonClass("ghost", "md")} disabled={saving} onClick={()=>dialog.current?.close()}>Cancel</button>
          <button type="button" disabled={saving || !Number.isInteger(form.budget) || form.budget<0 || form.budget>10000000} onClick={save} className={buttonClass("primary", "md")}>{saving?"Saving…":"Save team"}</button>
        </DialogFooter>
      </div>}
    </dialog>,document.body)}
  </>;
}

function TakeoverSettings({form,setForm}:{form:Setup; setForm:(next:Setup)=>void}) {
  const ask = form.handoff_ask_above ?? 30000;
  const choices = askChoices.some(([value])=>value===ask) ? askChoices : [...askChoices,[ask,"When catching up needs over "+ask.toLocaleString()+" tokens"] as [number,string]];
  function order(agent:string) {
    const custom = (form.handoff?.[agent] ?? []).filter(a=>a!==agent && agentNames[a]);
    return [...new Set([...custom, ...defaultTakeover[agent]])];
  }
  function setFirst(agent:string, first:string) {
    const rest = defaultTakeover[agent].filter(a=>a!==first);
    setForm({...form, handoff:{...(form.handoff ?? {}), [agent]:[first,...rest]}});
  }
  const compact = field.replace(" w-full", "") + " w-36";
  return <section aria-labelledby="takeover-title" className="space-y-2 border-t border-line pt-4">
    <h3 id="takeover-title" className="text-sm font-semibold">When a limit is reached</h3>
    <p className="text-xs leading-relaxed">If an agent runs out of quota during a task, another login of the same CLI is offered first. Otherwise the next agent below takes over with the saved progress.</p>
    {Object.keys(agentNames).map(agent=>{
      const [first,second] = order(agent);
      return <label key={agent} className="flex items-center gap-3 text-xs">
        <span className="w-24 shrink-0 font-medium">{agentNames[agent]}</span>
        <span aria-hidden className="text-fg-subtle">→</span>
        <select aria-label={"First takeover for "+agentNames[agent]} className={compact} value={first} onChange={e=>setFirst(agent,e.target.value)}>
          {defaultTakeover[agent].map(a=><option key={a} value={a}>{agentNames[a]}</option>)}
        </select>
        <span className="truncate text-fg-muted">then {agentNames[second]}</span>
      </label>;
    })}
    <label className="block text-xs">Ask before handing off
      <select className={field+" mt-1"} value={ask} onChange={e=>setForm({...form, handoff_ask_above:Number(e.target.value)})}>
        {choices.map(([value,label])=><option key={value} value={value}>{label}</option>)}
      </select>
    </label>
    <p className="text-xs leading-relaxed text-fg-muted">Catching up means reading the interrupted work and the changed files again. When that costs more than this, the task pauses and you choose: hand off, wait for the reset, or stop.</p>
  </section>;
}
