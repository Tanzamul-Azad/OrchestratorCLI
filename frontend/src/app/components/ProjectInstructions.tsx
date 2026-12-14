import { useEffect, useState } from "react";
import { toast } from "sonner";
import { apiFetch } from "../lib/api";

export function ProjectInstructions({id}:{id:number}) {
  const [saved,setSaved]=useState<string>();
  const [text,setText]=useState("");
  const [open,setOpen]=useState(false);
  const [saving,setSaving]=useState(false);
  const [failed,setFailed]=useState(false);
  const [retry,setRetry]=useState(0);
  const path="/workspace/projects/"+id+"/instructions";
  useEffect(()=>{
    const ctrl=new AbortController();
    setFailed(false);
    void apiFetch(path,{signal:ctrl.signal}).then(async r=>{
      if (!r.ok) throw new Error();
      const value=await r.json();
      if (!ctrl.signal.aborted) {setSaved(value.text);setText(value.text);}
    }).catch(()=>{if(!ctrl.signal.aborted)setFailed(true);});
    return ()=>ctrl.abort();
  },[path,retry]);
  async function save() {
    setSaving(true);
    try {
      const res=await apiFetch(path,{method:"PUT",headers:{"Content-Type":"application/json"},body:JSON.stringify({text})});
      if(!res.ok)throw new Error();
      const value=await res.json();
      setText(value.text);setSaved(value.text);setOpen(false);
      toast.success("Project instructions updated for future requests.");
    } catch {toast.error("Could not save project instructions.");}
    finally {setSaving(false);}
  }
  return <>
    <button type="button" aria-expanded={open} className="rounded-md border border-zinc-500/25 px-2 py-1 text-xs hover:bg-zinc-500/10"
      onClick={()=>setOpen(!open)}>{saved && <span className="text-violet-500">● </span>}Instructions</button>
    {open && <div className="order-last w-full rounded-lg border border-zinc-500/20 p-3 text-xs">
      <label className="block font-medium">Project instructions
        <span className="my-1 block font-normal text-zinc-500 dark:text-zinc-400">Shared with the provider and workers on each new request in this project. Keep secrets out.</span>
        <textarea rows={3} maxLength={4000} value={text} disabled={saving || saved===undefined}
          onChange={e=>setText(e.target.value)} placeholder="Coding conventions, test commands and constraints…"
          className="mt-1 block w-full rounded-md border border-zinc-500/25 bg-transparent p-2 text-sm font-normal"/>
      </label>
      <div className="mt-2 flex items-center justify-end gap-3">
        {failed && <button onClick={()=>setRetry(n=>n+1)}>Load failed · Retry</button>}
        <span className="mr-auto tabular-nums text-zinc-500">{text.length} / 4,000</span>
        <button disabled={saving} onClick={()=>{setText(saved??"");setOpen(false);}}>Cancel</button>
        <button className="rounded-md bg-violet-700 px-3 py-1.5 text-white disabled:opacity-50" disabled={saving || saved===undefined}
          onClick={()=>void save()}>Save instructions</button>
      </div>
    </div>}
  </>;
}
