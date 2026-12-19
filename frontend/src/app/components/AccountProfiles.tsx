import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { apiFetch } from "../lib/api";
import { parseApiError } from "../lib/apiErrors";
import { InlineLoginTerminal, type ActiveLoginTerm } from "./Onboarding";

type Profile = {slug:string; profile:string; label:string; active:number; account?:string; remaining?:number};
type Usage = Pick<Profile,"slug"|"profile"|"account"> & {model:string; tokens:number | null; calls:number};
type Login = ActiveLoginTerm & {profile:string; previous?:string};
const names: Record<string,string> = {codex:"ChatGPT", claude:"Claude", gemini:"Google"};
const button = "rounded-md border border-zinc-300 px-2 py-1 text-xs hover:bg-zinc-500/10 disabled:opacity-50 dark:border-zinc-700";

async function request(path:string, body?:object) {
  const response = await apiFetch("/onboarding/" + path, {
    method: body ? "POST" : "GET",
    timeoutMs: 25000,
    headers: body ? {"Content-Type":"application/json"} : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) {
    throw new Error((await parseApiError(response)) || "Account request failed.");
  }
  return response.json();
}

export function AccountProfiles() {
  const [data,setData] = useState<{profiles:Profile[]; usage:Usage[]}>({profiles:[],usage:[]});
  const [login,setLogin] = useState<Login>();
  const [busy,setBusy] = useState(false);
  const [isChecking, setIsChecking] = useState(false);
  const [adding,setAdding] = useState("");
  const [label,setLabel] = useState("");
  const [feedback,setFeedback] = useState("");
  const active = useRef<Login>();
  const mounted = useRef(false);
  const running = useRef(false);
  const refreshId = useRef(0);
  const checking = useRef(false);

  async function refresh(verify=false) {
    const id = ++refreshId.current;
    const snapshot = await request("accounts");
    if (!mounted.current || id !== refreshId.current) return;
    setData(snapshot);
    if (verify) {
      await Promise.allSettled(
        snapshot.profiles
          .filter((p: Profile) => p.active)
          .map((p: Profile) => request("accounts/" + p.slug + "/" + p.profile + "/verify", {})),
      );
      const verified = await request("accounts");
      if (mounted.current && id === refreshId.current) setData(verified);
    }
  }
  function close() {
    const session = active.current;
    active.current = undefined;
    if (session) void apiFetch("/runtimes/" + session.runtimeId,{method:"DELETE"}).catch(() => {});
    setLogin(undefined);
    setFeedback("");
    setIsChecking(false);
  }
  useEffect(() => {
    mounted.current = true;
    void run(() => refresh(true));
    return () => {
      mounted.current = false;
      close();
    };
  }, []);

  async function run(action:()=>Promise<void>) {
    if (running.current || !mounted.current) return;
    running.current = true;
    setBusy(true);
    try {await action();}
    catch (err) {if (mounted.current) toast.error(err instanceof Error ? err.message : "Account check failed.");}
    finally {running.current = false; if (mounted.current) setBusy(false);}
  }

  async function signIn(slug:string,profile:string,previous?:string) {
    if (!mounted.current) return;
    const result = await request("cli-login/" + slug + "?profile=" + profile, {});
    if (!mounted.current) {
      await apiFetch("/runtimes/" + result.runtime_id, {method:"DELETE"}).catch(() => {});
      return;
    }
    const session = {slug, profile, previous, runtimeId:result.runtime_id, wsUrl:result.ws_url,
      name:result.name, authHint:result.auth_hint};
    active.current = session;
    setLogin(session);
  }

  async function verify(manual = false) {
    const session = active.current;
    if (!session || checking.current) return;
    checking.current = true;
    if (manual) setIsChecking(true);
    try {
      const result = await request("accounts/" + session.slug + "/" + session.profile + "/verify",{});
      if (session !== active.current) return;
      if (!result.account) {
        if (manual) setFeedback("Finish signing in, then check again.");
        return;
      }
      if (session.previous === result.account) {
        if (manual) setFeedback("The original account is still active. Choose another account in the provider sign-in.");
        return;
      }
      close();
      await refresh();
      toast.success(result.active ? "Account verified." : "Account verified. Choose Use account to switch.");
    } catch {
      if (manual && session === active.current) setFeedback("Unable to verify yet. Check again.");
    } finally {
      checking.current = false;
      setIsChecking(false);
    }
  }
  useEffect(() => {
    if (!login) return;
    const handle=window.setInterval(() => void verify(false),5000);
    return () => window.clearInterval(handle);
  },[login]);

  return <section aria-label="CLI accounts" className="mb-6 text-xs">
    <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
      <p className="text-fg-subtle">New tasks use the selected login. When it reaches its limit, approve another login for just that task. Reopen terminals after changing the default.</p>
      <button className={button} disabled={busy || !!login} onClick={() => void run(() => refresh(true))}>Refresh accounts</button>
    </div>
    {data.profiles.map(p => {
      const rows = data.usage.filter(u => u.slug === p.slug && u.profile === p.profile);
      return <div key={p.slug+p.profile} className="border-b border-zinc-200 py-3 dark:border-zinc-800">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <strong>{names[p.slug]} · {p.label}</strong>
            {!!p.active && <span className="ml-2 font-medium text-accent-fg">Selected</span>}
            <div className="mt-1 text-fg-subtle">{p.account || (busy ? "Checking account…" : "Identity unverified")}
              {p.account && p.remaining != null && " · " + Math.round(p.remaining*100) + "% remaining"}
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            {!p.active && <button className={button} disabled={busy || !!login} onClick={() => void run(async () => {
              await request("accounts/"+p.slug+"/"+p.profile+"/verify?activate=true",{});
              await refresh(true);
              toast.success(names[p.slug] + " profile selected for new tasks.");
            })}>Use account</button>}
            {(!p.account || p.slug === "gemini") && <button className={button} disabled={busy || !!login}
              onClick={() => void run(() => signIn(p.slug,p.profile,p.account))}>{p.account ? "Change Google login" : "Sign in"}</button>}
            {!!p.active && p.slug !== "gemini" && <button className={button} disabled={busy || !!login} onClick={() => {
              setAdding(p.slug);setLabel("");
            }}>Add {names[p.slug]} account</button>}
          </div>
        </div>
        {adding === p.slug && !!p.active && <form className="mt-3 flex flex-wrap gap-2" onSubmit={e=>{
          e.preventDefault();
          void run(async () => {
            const result=await request("accounts/"+p.slug,{label});
            setAdding("");await refresh();await signIn(p.slug,result.profile);
          });
        }}>
          <input required maxLength={48} autoFocus className="min-w-0 rounded border border-zinc-500/50 bg-transparent px-2 py-1"
            placeholder="Profile name, e.g. Work" value={label} onChange={e=>setLabel(e.target.value)} />
          <button className={button} disabled={!label.trim() || busy || !!login}>Start sign-in</button>
          <button type="button" onClick={()=>setAdding("")}>Cancel</button>
        </form>}
        {login?.slug === p.slug && login.profile === p.profile && <InlineLoginTerminal
          key={login.runtimeId}
          session={login}
          onClose={close}
          onVerified={() => void verify(true)}
          onRetry={() => {
            const current = active.current;
            if (!current) return;
            close();
            void run(() => signIn(current.slug, current.profile, current.previous));
          }}
          verification={feedback}
          checking={isChecking}
        />}
        {rows.length > 0 && <details className="mt-2 text-fg-subtle">
          <summary className="cursor-pointer">Usage by account and model · {rows.reduce((s,r)=>s+r.calls,0)} {rows.reduce((s,r)=>s+r.calls,0)===1?"call":"calls"}
            {rows.every(r=>r.tokens!=null) && " · "+rows.reduce((s,r)=>s+(r.tokens||0),0).toLocaleString()+" CLI tokens"}</summary>
          {rows.map(r => <div className="mt-1 flex flex-wrap justify-between gap-1" key={r.account + r.model}>
            <span>{r.account} · {r.model}</span><span>{r.calls} {r.calls===1?"call":"calls"} · {r.tokens == null ? "unreported" : r.tokens.toLocaleString()+" CLI tokens"}</span>
          </div>)}
        </details>}
      </div>;
    })}
    <p className="mt-2 leading-relaxed text-fg-subtle">Usage covers completed CLI calls recorded on this device. Provider billing and reset windows can differ. Google uses its current CLI login.</p>
  </section>;
}
