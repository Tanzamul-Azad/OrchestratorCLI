# Orchestration plan: fast answers, relay teams and shared memory

Status: proposal, 17 December 2026. Based on a local run of `main` (dd88e91) on Windows 10 with Claude Code 2.1.333, Codex CLI 0.154.0 and Antigravity CLI 1.5.31.

## The goal

Working in Orchestrator should feel like working in Claude Code:

1. **One chat.** You type and it answers. Simple things come back in a couple of seconds.
2. **Big tasks get split.** A planner breaks the work down. Workers build it, a tester checks it and a reviewer signs off. Each step passes its result to the next automatically.
3. **More specialists than one CLI.** Claude, Codex and Antigravity models each take the roles they do best.
4. **No re-explaining.** If you switch from Gemini to Claude, or a worker hands off to another, the new model already knows the project, the decisions and the current step.
5. **No wasted tokens.** No model gets the whole history when a short summary will do.

## Where we are today (measured)

| Request | Route today | First text | Total | Reported tokens |
| --- | --- | ---: | ---: | ---: |
| "hi" | Local reply, no model | instant | 0.0 s | 0 |
| General question (one sentence) | Auto → Claude Haiku, tools off | 2.7 s | 3.7 s | 5,808 |
| "What does this project do?" | Auto → Ask project, Claude Sonnet, read-only | 3.0 s | 5.3 s | 9,033 |
| Scoped edit plus tests | Auto → one worker | streaming | 19–30 s | 61–65k |
| Same task in Team mode | Planner → worker → tester → review | streaming | 62 s | 95k |

The last two rows are from [Auto routing](AUTO_ROUTING.md).

After the 17 Dec speed work (same machine, live app, same questions):

| Request | First text | Total | Change |
| --- | ---: | ---: | --- |
| General question (Claude Haiku) | 2.2 s | 2.4 s | 1.3 s faster in total |
| "What does this project do?" (Ask, Claude Sonnet) | 1.9 s | 3.3 s | 2.0 s faster in total |
| Follow-up that reads files (resumed session) | 5.0 s | 5.0 s | 0.8 s faster |
| Codex read-only question, provider level | n/a | 6.9–9.3 s | was 11.6–12.9 s |

What changed:

- **Return at the final event.** Every CLI kept working after its answer was final. Claude Code writes a post-turn summary with a second model call, 2–4 s before its `result`. Codex exits about 2 s after `turn.completed`, and Antigravity about 1 s after `result`. The app now returns at that final event, while the process finishes in the background. A resumed session waits for its previous process before it starts. Isolated copies, and projects with a Claude `Stop` hook, still wait for the process to exit.
- **No blocking sign-in checks.** A sign-in verified in the last 30 minutes is served at once while a fresh check runs in the background. The backend also runs all three checks at startup.

Raw CLI cost of answering "4", measured outside the app:

| CLI call | Wall time | Model time | Context loaded |
| --- | ---: | ---: | ---: |
| `claude -p` Haiku, tools off | 5.3 s | 1.6 s | about 4k tokens |
| `claude -p` Sonnet, default tools | 6.7 s | 1.2 s | about 53k tokens |
| Codex `exec`, low effort (from app receipts) | about 4.5 s | n/a | about 14k tokens |
| `agy models` (used as the health check) | 7.5 s | n/a | n/a |

**What this means**

- **Startup is the bottleneck.** Most of each wait is starting a new CLI process, about 3.5 s per call. Every worker, tester and reviewer pays it again. That is why a three-step relay feels slow even when each model answers quickly.
- **Tools cost tokens.** Claude Code with its full tool set loads about 53k tokens before reading the question. The quick path already turns tools off, so keep it that way. Use the full tool set only for workers that edit files.
- **Routing already works.** The local router in `intent.py` and `auto.py` handles English, Bangla and Banglish and avoids an extra planner call. Build on it rather than replacing it.
- **Context is only partly continuous.** A provider resumes its own native session in Ask mode and for single workers. Every other switch replays the last 5 to 10 raw messages, and nothing summarises decisions automatically. See [Context continuity](#3-context-continuity).

## 1. Lanes: how each request is handled

Every message goes to exactly one lane. Local rules choose the lane in under 50 ms. Only uncertain requests pay for a planner call.

| Lane | Examples | Who answers | Target |
| --- | --- | --- | --- |
| **0 · Instant** | hi, thanks, status, repo link, help, `2+2` | Local code, no model | < 100 ms |
| **1 · Quick answer** | "What is a closure?", translate, explain an error message | Fast tier, tools off, no project access | first text < 1.5 s, total < 3 s |
| **2 · Ask project** | "Where is login handled?", "What does this repo do?" | Balanced tier, read-only, workspace digest, native resume | first text < 2.5 s |
| **3 · Scoped edit** | Fix one bug, change one file, add one function and its test | One worker in the role's tier, checks run in the same pass | progress < 2 s, done 15–40 s |
| **4 · Feature** | A feature across 2–6 files, or a refactor | Feature playbook (section 2) | progress < 2 s |
| **5 · Project** | "Build the app", migrations, multi-service work | Team playbook (section 2), user approves the plan | plan < 30 s, then streaming |

Rules:

- A direct mention such as `@claude` or `@codex` always wins. Read-only wording always forces a read-only lane.
- Anything risky goes to lane 5 with plan approval: deploy, delete, migrate, auth, payment or secrets. `_RISK` in `auto.py` already detects these words.
- If a lane-3 worker reports that the job is bigger than expected, it escalates to lane 4 instead of guessing.

## 2. Roles, models and the relay

### Model tiers

Roles ask for a **tier**. The tier is then mapped to the best model the user's accounts can reach. Names come from each CLI's catalogue at runtime and are never hard-coded in routing.

| Tier | Claude Code | Codex | Antigravity | Use |
| --- | --- | --- | --- | --- |
| fast | claude-haiku-5-5 | account default, low effort | gemini-4-hydrogen-low | quick answers, summaries, simple tests |
| balanced | claude-sonnet-5-5 | account default, medium effort | gemini-4-carbon-medium | ask project, implementation, UI |
| deep | claude-opus-5-5 | strongest model, high effort | gemini-4-neon-high | planning, architecture, final review |

Measured history from `policy.history` can promote or demote a provider for a role in each project. That is already implemented as adaptive routing.

### Roster

The roster has 11 roles, against one generalist in a single CLI. Default provider preferences follow `cli_benchmarks.json`. They are overridable in Team & instructions → Roles.

| Role | Tier | Default provider | Job | Output (handoff card) |
| --- | --- | --- | --- | --- |
| Router | none (local) | — | Choose the lane | lane, reason |
| Planner | deep | Claude | Split the work, set dependencies and checks | plan with tasks, files and checks |
| Architect | deep | Claude | Interfaces and failure cases, only for lane 5 | decisions list |
| Backend builder | balanced | Codex | APIs, scripts, data | files changed, notes |
| Frontend builder | balanced | Antigravity | UI, CSS, accessibility | files changed, notes |
| Debugger | balanced | Codex | Reproduce and fix a failure | root cause, fix, evidence |
| Tester | fast | Codex | Run the declared checks and report exact results | pass/fail receipt |
| Reviewer | deep | different provider from the builder | Compare the result with the brief | approve or change list |
| Researcher | balanced | Antigravity | Read docs and the web, read-only | findings with sources |
| Docs writer | fast | Claude | README, changelog, comments | files changed |
| Memory keeper | fast | cheapest available | Update the project memory and session ledger after each step | memory diff |

### Playbooks: who passes to whom

A playbook is a small declarative pipeline stored as JSON in the project settings. The engine runs it step by step. When one step finishes, its handoff card goes automatically to every step that depends on it.

```yaml
feature:                        # lane 4
  - id: plan
    role: planner
    output: tasks               # tasks[] with owns_files, reads_files, checks
  - id: build
    role: by_task               # backend or frontend builder per task
    for_each: plan.tasks        # independent tasks run in parallel
  - id: test
    role: tester
    needs: [build]
  - id: fix
    role: debugger
    needs: [test]
    when: test.failed
    max_loops: 2                # then stop and ask the user
  - id: review
    role: reviewer
    needs: [test, fix]
    provider_not: build         # independent check

project:                        # lane 5: same as feature, plus
  - architect after plan
  - user approval after plan
  - docs writer after review
```

`workflow.py` already has most of the parts: dependencies (`depends_on`), parallel groups, isolated edits, a final review and retries. A playbook turns today's fixed Team flow into data, so users and templates can change who passes to whom without code changes.

### Handoff cards (the next agent gets exactly what it needs)

Every step ends with a JSON card. The engine already asks workers for a JSON report, so this extends that report.

```json
{
  "step": "build:api",
  "status": "done",
  "summary": "Added POST /orders with validation. 40-word limit.",
  "files": [{"path": "api/orders.py", "sha256": "…", "change": "modified"}],
  "checks": [{"cmd": "pytest tests/test_orders.py", "result": "5 passed"}],
  "decisions": ["Amounts stored as integer cents"],
  "open_questions": [],
  "next": "tester can run pytest tests/test_orders.py"
}
```

The next step receives:

- its own brief
- the cards of the steps it depends on (about 200–400 tokens each)
- the project memory (section 3)
- the files it owns or reads

It does not get the planner's transcript or the other workers' raw output. That is the main token saving of the relay.

### Agents talking to each other

Workers do not chat freely, because that burns tokens. They use the existing A2A bus (`services/agents/a2a.py`) in two bounded ways:

1. **Ask the lead.** A worker can post at most 2 questions per step. The planner answers from memory, or the step pauses and the question appears in chat for the user.
2. **Notify.** A worker can publish a decision, for example "the API returns cents", to the session ledger. Later steps see it in their card inputs.

## 3. Context continuity

### What happens today

| Path | What the model receives | Native resume |
| --- | --- | --- |
| Quick answer | Short system prompt, instructions, last 5 messages | No |
| Ask project, first turn | System prompt, workspace digest (≤ 2,600 chars), instructions, last 5 messages | Session saved |
| Ask project, later turns | The new question, plus any turns the session missed (fixed 17 Dec, see below) | Yes |
| Planner | System prompt (about 3.4k chars), last 10 messages, digest, worker list. Repeated on every call. | Never |
| Single worker | Last 12 messages, up to 6,000 chars of earlier outputs, plan, rules, instructions | Yes, when it has no dependencies |
| Team or dependent worker | Full prompt plus up to 10,000 chars of parent outputs | Never |
| Account or quota switch | Full prompt plus the interrupted attempt's partial output (≤ 8,000 chars) and git status | No, the new account starts cold |
| User picks another provider | Cold prompt: instructions plus the last 5 raw messages, each cut to about 2,900 chars | No |

Native sessions are keyed by chat, provider, account, project and mode. Switching provider or account therefore always starts cold.

Fixed on 17 Dec 2026: **a resumed session missed what other models said.** Before this fix, a resumed Ask or worker session received only the new request. Suppose a chat went Antigravity, then Claude, then Antigravity again. The third turn never saw Claude's answer.

Now `native_sessions.catch_up` replays the turns since that provider's last reply in the chat: at most 8 messages and 6,000 characters, newest first. When nothing was missed it adds 0 tokens. Tests are in `backend/tests/test_resume_catch_up.py`.

Still missing, and handled by the layers below:

- No automatic project memory. Only the manual Memory text and saved decisions (≤ 3,000 chars) persist.
- Nothing builds a compact handoff summary. The unused `handoff.py` was removed on 17 Dec. The quota switch passes raw partial output instead.
- Worker results live in `task_queue`, not in chat. A provider switch sees only the last 4 completed runs, up to 3,500 chars each.
- ~~Assistant turns are sent as a bare `Assistant:`.~~ Fixed 17 Dec: each earlier reply is labelled with its model, for example `Assistant (gemini-4-carbon-medium):`, in CLI prompts and in worker history.
- The same instructions, digest and history are re-sent on every planner call and every cold start. Each Team division also stores its own copy of the history.

### Target design

Three layers. Together they answer "switch from Gemini to Claude without re-feeding everything".

| Layer | Scope | Contents | Size | Updated by |
| --- | --- | --- | --- | --- |
| **L1 Project memory** | Per project, persistent | Stack, commands to build and test, conventions, decisions, do and don't | ≤ 1,500 tokens | User (Memory tab) plus the memory keeper after each job, shown as a diff the user can undo |
| **L2 Session ledger** | Per chat | Goal, decisions in this chat, files touched, current step, open questions | ≤ 1,000 tokens | Memory keeper after each turn, or local extraction from handoff cards |
| **L3 Native session** | Per chat, provider and account | The provider's own conversation, reached with `--resume` | 0 extra tokens | Already implemented for Ask mode (`native_sessions.py`) |

What each model receives:

- **Same provider continues:** resume L3 and send only the new message. Never replay raw history on top of a resumed session.
- **Provider switch or a new worker:** L1 + L2 + the last 2 raw turns, about 2–3k tokens in total, against the whole history today.
- **Quota or account switch:** same as a provider switch, plus the interrupted step's partial card. `switching.py` already passes recorded progress.

Prompt order for cache hits: stable content first (system prompt, then L1), changing content last (L2, recent turns, request). Provider prompt caches then reuse the prefix across turns.

Secrets: the memory keeper redacts tokens, keys and `.env` values before writing L1 or L2. Both are stored in the local database, never in the project folder, unless the user exports them.

## 4. Speed plan

| # | Change | Effect | Where |
| --- | --- | --- | --- |
| S0 | **Done 17 Dec.** Return at each CLI's final event instead of waiting for it to exit. | 1–4 s off every call | `cli_llm.run_cli(finish_when=…)` |
| S1 | **Warm process pool.** Keep one long-lived CLI per provider, account and mode. Claude and Antigravity use `--input-format stream-json`, and Codex uses `codex app-server`. Send each turn over stdin. Restart on crash, idle out after 10 minutes. | Removes about 3.5 s from every call after the first | new `providers/warm_pool.py`, used by `cli_llm._run_prompt` |
| S2 | **Pre-warm** the quick and ask processes for the default provider when a project opens | First question is fast too | `api/routes/workspace.py` on project open |
| S3 | **Done 17 Dec.** **Never block on health checks.** Serve the cached status and refresh in the background. `agy models` takes 7.5 s. | Removes up to 7.5 s from the first Team or Auto request | `router.health_check_all`, `core.run` |
| S4 | **Show the route instantly.** Emit the lane and assignee before any model starts. | Feels immediate | `_stream_chat_events` |
| S5 | **Smallest tool set per lane.** No tools for quick answers, read-only tools for Ask, the full set only for edit workers | Fewer tokens, faster first token | `_build_argv` |
| S6 | **Parallel by default when it is safe.** Independent tasks in a playbook run together within the capacity limits. | Shorter wall time for lanes 4 and 5 | `workflow.py` |

Measured for S1: one Antigravity process answered a second turn in 5.3 s against about 16 s cold, and one Claude process reached first text in about 1 s on follow-ups. So S1 is the next speed step, starting with Antigravity.

Targets after S1–S4, on the same machine: quick answer under 1.5 s to first text and under 3 s in total. Ask project under 2.5 s to first text.

## 5. Token plan

- **T1** Turn tools off for lane 1 on every provider. For Codex, which loads about 14k tokens on every call, prefer Claude Haiku or Antigravity for quick answers when either is connected.
- **T2** Resume instead of replay (section 3).
- **T3** Send handoff cards, never transcripts, between steps.
- **T4** Give each lane a default budget: lane 1 at 8k, lane 2 at 20k, lane 3 at 80k, and lanes 4–5 at the project budget. Show the actual tokens on every message. The receipts already exist.
- **T5** Send the workspace digest once per chat and resend it only after the files change. Track this with the git status hash.

## 6. Quality gates before a public release

| Gate | Today | Needed |
| --- | --- | --- |
| Unit tests | 138 pass | Keep green, and add tests for the pool, the ledger and playbooks |
| Signed Windows installer | Unsigned, so SmartScreen warns | Code-signing certificate. The build already supports `ORCHESTRATOR_PUBLIC_RELEASE=1`. |
| Auto-update | Manual links | Signed update feed |
| Clean install on fresh Windows | CI workflow "Windows first run" passes | Also run it on the signed build |
| Speed targets (section 4) | Not met for lanes 1–3 | Measured p50 and p90 on a reference machine |
| Provider switch keeps context | Partial | Scripted test: decide something with Antigravity, switch to Claude, ask about it. It must answer within a 3k-token context. |
| Persona QA | None | Scripted runs as a new user, onboarding, a power user and a tester (below) |
| Latest code released | `dd88e91` is not pushed or released | Push, tag and release |

### QA personas (run by Sonnet worker agents)

1. **New user.** Installs, connects one account, asks a question, makes one edit, and reports every point where they got stuck.
2. **Onboarding.** Fresh profile with no CLIs installed. Must reach a working chat by following only the on-screen text.
3. **Power user.** Feature playbook on `examples/auto-routing`, a provider switch mid-task, a quota handoff and a budget stop.
4. **Tester.** Runs the unit tests, the latency script and the clean-install workflow, then compares the numbers with the targets.

## 7. Delivery order

| Phase | Scope | Done when |
| --- | --- | --- |
| 1 · Fast | S1–S5, T1, T5 | Quick and Ask targets met. No orphaned CLI processes after 50 requests. |
| 2 · Memory | L1 auto-update, L2 ledger, switch rules, T2 | Provider-switch test passes. Tokens sent on a switch are ≤ 3k. |
| 3 · Relay | Playbooks, handoff cards, bounded A2A questions, T3–T4 | Feature playbook passes the `examples/auto-routing` tasks with fewer tokens than the current Team mode |
| 4 · Release | Signing, update feed, persona QA, docs | All gates in section 6 are green |
