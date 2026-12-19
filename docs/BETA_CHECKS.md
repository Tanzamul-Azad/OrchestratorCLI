# Windows beta testing

The release targets Windows 10 and 11 on x64. Run the automated suite from the repository root in a test environment with the backend requirements and pytest installed.

```powershell
python -m pytest backend/tests -q
# After npm ci --prefix frontend and npm ci --prefix desktop
npm test
npm run desktop:build
```

The suite covers planning, worker cancellation, project boundaries, account selection, usage, studio interactions and the update feed. See the [RC.3 audit and RC.4 verification](RC3_AUDIT.md) for results and remaining checks.

### Test an unpacked Windows build

Run the following command from the repository root after packaging. Use the unpacked executable, never the installer. The script starts two instances in sequence with an isolated temporary profile and no provider accounts. It checks local chat, restart persistence, the desktop session header and a real terminal WebSocket. The terminal calculates a number and exits. The script stores and recovers a synthetic credential, with no provider login.

```powershell
python desktop/tests/packaged_windows.py "desktop/release/win-unpacked/AI Orchestrator.exe"
node desktop/tests/renderer.cjs "desktop/release/win-unpacked/AI Orchestrator.exe"
python -m backend.tests.benchmark_terminal_recovery
```

The renderer test needs Git on PATH and the desktop development dependencies. It opens Electron, uses a temporary project and profile, and commits only in that temporary repository. It checks keyboard navigation, chat, document upload, local preview, file conflicts, Git, deleting history, clearing cache and resetting setup. It uses simulated microphone denial and clipboard access. The benchmark runs separately with a temporary database.

To exercise a profile upgrade, pass an older unpacked app that supports the QA profile and session variables. The installer argument checks the local manifest, serves the same file as a future version on loopback and verifies the downloaded copy in a temporary cache. With `--verify-previous-update`, the previous app downloads the real, unmodified manifest and package before the new app reopens the profile. Use this option only with a previous app that supports the download-only QA feed. Neither script installs the app.

```powershell
$dir = "temp/windows-1.0.0-rc.4"
python desktop/tests/packaged_windows.py "$dir/win-unpacked/AI Orchestrator Beta.exe" --previous "temp/windows-1.0.0-rc.3/win-unpacked/AI Orchestrator Beta.exe" --installer "$dir/AI-Orchestrator-Setup-1.0.0-rc.4.exe" --verify-previous-update
```

The [Release checks workflow](../.github/workflows/release-checks.yml) runs offline regression tests on Windows, Ubuntu and macOS. Manual dispatch also builds the Windows candidate, tests the unpacked app and runs an upgrade from the checksum-pinned RC.3 installer, fresh Setup, CLI installation and uninstall on a disposable GitHub-hosted runner. The older Windows first-run workflow verifies a pinned public download separately.

## Unreleased · where the team's tokens go

The beta.16 two-feature team run (605,581 tokens, 43 tests, 11 of 11 behaviour checks, 151 s) was read back from the development database, one row per task:

| Task | Worker | Model | Brief | Tokens | Share |
| --- | --- | --- | ---: | ---: | ---: |
| Planner | Claude Code | Sonnet | | 8,940 | 1.5% |
| export.py | Codex | gpt-6-astra | 4,484 chars | 107,959 | 17.8% |
| report.py | Claude Code | Sonnet | 4,452 chars | 186,839 | 30.9% |
| test_export.py | Claude Code | Sonnet | 5,798 chars | 248,902 | 41.1% |
| test_report.py | Antigravity | CLI default | 6,344 chars | 38,613 | 6.4% |
| Final review | Claude Code | Sonnet, low effort | 13,783 chars | 14,328 | 2.4% |
| Retries | | | | 0 | |
| Total | | | | 605,581 | |

What this shows:

- Briefs are not the cost. Each is 4–6k characters, about 1.5k tokens, and the review's brief is under 14k characters. No file is sent twice.
- The planner and the review together are 4%. A cheaper model there would save little and risk the review.
- The two Claude tasks are 72%. Claude Code re-sends its whole context on every tool turn. The first turn alone wrote about 23–27k tokens to the cache (system prompt, every built-in tool definition and the brief), and test_export.py took about nine turns: 244,028 input tokens, 217,388 of them cached reads.
- Retries cost the most when they happen. In the run just before (message 174), Claude finished test_report.py, but its reply was not read as a report, so Antigravity redid the task: 255,595 tokens for nothing.

Changes:

- Claude Code edit workers get only `Read,Edit,Write,Glob,Grep,Bash,PowerShell`. Subagents, web, to-do and notebook tools are dropped from every turn, unless the task names the web, a URL, images, notebooks, MCP, plugins or skills, or the project turns on MCP for workers.
- A worker report on its own lines, with a note before or after it, is accepted. Two reports, a report inside a sentence, or other JSON next to it are still refused.

After: not measured yet. The live re-run of the same task needs Claude Code, and its sign-in on this machine had expired ("OAuth session expired"). The quality bar for the re-run is 43 or more tests and 11 of 11 behaviour checks.

## 19 December 2026 · 1.0.0-rc.3

Orchestrator now updates itself, and the panes can be resized and hidden. On Windows 10, 262 backend tests, 8 frontend tests, 3 updater tests and the type checks passed. The packaged app started in 2.4 s, refused requests without the session key, and kept chats after a restart. Given a local feed that offered its own installer as 1.0.0-rc.99, the unpacked rc.3 app found the update, downloaded it and checked its SHA-512. Running the downloaded installer after Restart to update has not been tested on this machine; builds before rc.3 need one manual download.

The unsigned installer is 169,592,338 bytes.

SHA-256 for the unsigned 1.0.0-rc.3 installer

```text
6fb79345411bd3bbc054d35c27e82291e7bb6f26d54d46adb0b8697a68065c64
```

## 19 December 2026 · 1.0.0-rc.2

A lead agent now runs every Auto request in a project, can hand tasks to teammates in parallel, and spends far fewer tokens. On Windows 10, 262 backend tests and the type checks passed. The packaged app started in 2.3 s, kept chats after a restart, refused lead tool calls without a live turn token, answered a project question from the files, started a site that kept running in the project's terminal panel, and read that panel. On a portfolio, a two-part audit ran on Antigravity and Codex at the same time; the lead used 123,921 tokens, down from 1,695,336, with the same findings. Claude Code as lead has not been tested live, because the Claude CLI on the test machine was signed out.

The unsigned installer is 169,589,791 bytes.

SHA-256 for the unsigned 1.0.0-rc.2 installer

```text
11d32138978e33de3907e802d546422f61a93c3ba2220b7c5634646adc00729e
```

## 18 December 2026 · 1.0.0-rc.1

The first release candidate merges the cleaner interface, Antigravity's live checklist, labels for runs saved before beta.17, fewer tokens for Claude edit workers, and patches kept for blocked worktree tasks. On Windows 10, 236 backend tests, 8 frontend tests and the type checks passed. A real Antigravity run in the app showed its four steps ticked as it finished them. The Claude Code tool limit and the token saving have not been measured in a live run yet, because the Claude CLI on the test machine was signed out.

The unsigned installer is 169,571,239 bytes.

SHA-256 for the unsigned 1.0.0-rc.1 installer

```text
a60436a2ddc745b5686597fabadafdaf3981a463e30d79393224309e67e5ea26
```

## 18 December 2026 · 0.9.2-beta.17

Beta.17 fixes how the live checklist shows steps that a worker writes as task-list boxes, and labels tasks that run in their own git worktree. On Windows 10, 221 backend tests, 5 frontend tests and the type checks passed, and the packaged app passed the same checks as beta.16.

The unsigned installer is 169,559,372 bytes.

SHA-256 for the unsigned 0.9.2-beta.17 installer

```text
b96917d6aac761d34dd55ae090cb26a413a314c76080d5f0fc5f6fddffcff8a2
```

### Hosted install test of beta.16

On a fresh GitHub-hosted Windows runner, the public beta.16 page and installer passed all 12 checks: download with the pinned checksum, per-user setup in a path with spaces, updater and project links, the session key, first launch without inherited sign-ins, folder and setup checks, settings and chat after a restart, in-app Codex setup with a private Node.js, and uninstall.

## 17 December 2026 · 0.9.2-beta.16 release checks

On Windows 10, these passed:

- 220 backend tests, including a 52-prompt routing table in English, Bangla and Banglish
- 5 frontend tests
- the type checks and production builds of the app, the desktop shell and the download site

The unsigned installer is 169,558,906 bytes.

SHA-256 for the unsigned 0.9.2-beta.16 installer

```text
345a8482d3c863530d4b6a04e67b0262d3ddea84ac5548bdd2281c721aeae90b
```

### Packaged app

The packaged app (`win-unpacked`) was started from a throwaway profile, with `PATH` limited to Windows system folders so it had to use its bundled Python. Nothing was installed. These passed:

- The app started in 2.5–2.6 s, and its backend reported healthy with version 0.9.2-beta.16.
- The API refused a request without the session key.
- A missing folder was rejected. A project and a chat were created.
- A team setup was saved, including a custom takeover map and "always ask" before handing off.
- A greeting was answered locally.
- After a restart, the chat, roles, budget and takeover map were all still there.

Claude Code and Antigravity reported as signed in, from this machine's own CLI logins. Codex reported as not signed in. Its launcher needs Node.js, which the limited `PATH` hid. The full install, uninstall and in-app Codex setup run in the GitHub-hosted first-run test after publishing.

### Live answers

These ran through the development app with Claude Code:

| Request | Lane | First text | Total |
| --- | --- | ---: | ---: |
| What is a closure in JavaScript? | Quick (Haiku) | 2.4 s | 2.5 s |
| Is Rust memory safe? One sentence. | Quick (Haiku) | 2.8 s | 3.1 s |
| What does this project do? | Ask project (Sonnet) | 2.0 s | 2.8 s |
| eta kivabe run korbo? (resumed session) | Ask project (Sonnet) | 2.6 s | 3.0 s |

Before the speed work, a quick question took 3.7 s and a project question 5.3 s.

"Is Rust memory safe? One sentence." used to reach the planner, which opened its answer with routing commentary. It now gets a quick answer. Read-only runs with Claude, Codex and Antigravity were each asked to edit a file, and all three left it unchanged.

### Building a project as a user

A small Python project (a budget tracker CLI) was built from an empty git folder through the development app, in English, Banglish and Bangla. Each problem found was fixed and checked again:

| Step | First result | After the fix |
| --- | --- | --- |
| "Build a budget tracker CLI with tests" | Antigravity stopped with no answer: headless mode denied it the command permission | Built in 38 s; 9 tests pass |
| "Add a --category filter" (Claude) | Edited both files but could not run pytest, so it reported blocked | Claude runs the tests; `git push` stays blocked |
| Token budget after that edit | 237,694 reported (200,150 cached) tripped the 200,000 budget | Cached input counts at a tenth: 57,559 |
| Two features plus tests, as a team | Codex's default model was refused by the ChatGPT plan, and all dependent tasks failed | Next listed model used and remembered |
| Same, second run | Final review "blocked: no evidence". The read-only reviewer could not run the suite | Orchestrator runs the tests (0.5 s) and the reviewer cites "23 passed" |
| Same, with Parallel copies | Test tasks still ran one after another | 127 s instead of 210 s |
| Same, in git worktrees | Cleanup removed the project's own `node_modules` through the dependency link | Links are recorded and removed first; cleanup stops if one remains |
| Same, second worktree run | The planner gave the review of everyone's work to nobody, and the request failed | The review goes to whoever built the least of it |
| Same, third worktree run | A read-only "run all tests" task could not start pytest in Codex's read-only sandbox, so the final check was skipped | Orchestrator runs the tests itself; such tasks are dropped |
| Same, fourth worktree run | Each test task waited for both features | Each waits only for the feature it tests |
| Quick question after a team run | Went to Codex (5.1 s, 16,612 tokens): one slow planner call made Claude look slow | Haiku again (2.0 s, 6,909 tokens) |
| "Python e decorator ki? Short e bolo" | Planner call (5.4 s); after that fix, a Hindi answer | Quick lane, Banglish answer, 3.0 s |
| Project question after a committed edit | Resumed session cited line numbers from before the edit | Re-reads changed files; correct lines |

### Against Claude Code and Codex used directly

The same request ("add export.py and report.py with tests, don't change budget.py, run all tests and review") ran from the same commit in separate copies of the project. Claude Code used the account's default model (Opus 5.5) with permission to run commands; Codex used gpt-6-astra, because this ChatGPT plan refuses the configured default. A script then ran 11 behaviour checks on each result: CSV quoting and decimals, exact totals, other months left out, clear errors for bad months, empty input, and that export never overwrites the data file.

| | `@claude`, before | `@claude`, Balanced (default) | `@claude`, Best | Team, default | Claude Code direct | Codex direct |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Time | 44.5 s | 45.3 s | 67.5 s | 151 s | 78 s | 112 s |
| Tests passing at the end (11 before) | 21 | 26 | 32 | 43 | 32 | 35 |
| Behaviour checks passed | 10 of 11 | 11 of 11 | 11 of 11 | 11 of 11 | 11 of 11 | 11 of 11 |
| budget.py unchanged | yes | yes | yes | yes | yes | yes |
| Tokens reported (most of them cached reads) | 276,154 | 183,983 | 229,823 | 605,581 over 3 accounts | 381,208 | 128,323 |

The answers come from the same CLIs, so the differences come from what Orchestrator asks for. Before, workers ran on Sonnet at low effort with a short brief, and the brief did not ask for invalid-input and data-safety tests, so one export overwrote the user's data file. Balanced keeps Sonnet only for small Claude tasks, keeps the CLI's own effort for edits, and asks every worker for clear errors, no data loss and edge-case tests. Best leaves the model and effort to the CLI, as in Claude Code direct, and matched its 32 tests in 67.5 s against 78 s. The team run used git worktrees by default: both features were built at the same time, and each test file started as soon as its own feature was done.

Everyday requests, timed end to end. Each direct Claude Code and Codex call was a new session, as with `claude -p` and `codex exec`:

| Request | Orchestrator | Claude Code direct | Codex direct |
| --- | --- | --- | --- |
| hi | 0.3 s, local, 0 tokens | 12.1 s, 55,848 tokens | 6.5 s, 16,102 tokens |
| Is Rust memory safe? One sentence. | 2.0 s, Haiku, 6,909 tokens | 10.8 s, 55,811 tokens | 8.4 s, 16,123 tokens |
| Where is the monthly total calculated? | 3.2 s, Sonnet (resumed), 11,347 tokens | 14.1 s, 172,764 tokens | 18.8 s, 69,678 tokens |

What this shows:

- For questions and small requests, Orchestrator is 4–40× faster and uses far fewer tokens, because it answers greetings locally, sends general questions to Haiku and resumes project sessions.
- For one mid-sized change in one folder, one agent is quickest. `@claude` on Balanced matched every behaviour check in 45 s with fewer tokens than Claude Code direct; Best matched Claude Code's test count in less time.
- A team run takes longer, because it pays for planning, handoffs and a final check on a fresh test run. It wrote the most tests and spread the work over three subscriptions.
- In a git project, independent edits now run at the same time in worktrees by default. Folders without git run one edit at a time unless single-file copies are allowed.

## 16 December 2026 · Source integration checks

On Windows 10, 138 backend tests and 10 frontend and game tests passed. The production frontend built successfully. In a disposable project, an unsaved draft survived switching files and tabs. An external edit then caused Save to show a conflict and keep both versions. Drafts are held in memory while the app stays open.

Regression checks cover scoped Git operations in a subfolder, staged files outside the project, concurrent saves, silent edits to already modified files, unrelated changes, partial writes and disposable workspace links.

### Live worker test

We supplied a three-step plan to the team scheduler using a temporary database and a separate checkout calculator project. Codex and Antigravity edited separate Python files in parallel. Claude started its read-only review after both tasks finished, verified both random file references and reported the expected result of BDT 375. Four local calculations passed. Elapsed time from dispatch through review was 28.39 seconds, excluding sign-in checks and planning.

| Worker | CLI tokens reported | Cached input included |
| --- | ---: | ---: |
| Codex | 45,852 | 41,487 |
| Antigravity | 29,501 | 11,449 |
| Claude | 18,020 | 11,845 |
| Total | 93,373 | 64,781 |

Providers count usage differently. These numbers cannot establish subscription deductions or savings. This run covered execution and handoff. Automatic plan generation and a packaged Windows upgrade require separate checks.

## Beta.15 Windows release

The final x64 installer passed a fresh per-user install on Windows 10 alongside the existing stable edition. We checked the installed files against the build, rejected an unauthenticated API request and an invalid path, and opened a folder with spaces from a blank profile. A single click on Review setup reached the confirmation screen. Selecting only ChatGPT opened a project with only Codex enabled.

Using an existing ChatGPT login, Ask project read a random reference and calculated the result of a deliberately incorrect Python function without changing the file. Auto dispatched one Codex worker to fix the function. We checked the syntax tree and reference independently, then restarted the app and reopened the session. These checks did not exercise a new OAuth login or other model providers.

The source suite passed 110 backend and 10 frontend and game tests. The unsigned installer is 164,483,867 bytes. Its SHA-256 is recorded below.

~~~text
a8127d090f539fcfceae38aa3b8b1a8fdc07727d01138b806edcb3d6d263343a
~~~

## Beta.14 standalone release

The Windows x64 build verifies the GitHub updater configuration and six destinations in the compiled desktop client. The first-run workflow checks them again after installing from the [public page](https://getorchestrator.tech/). The source tests passed 109 backend tests with 16 subtests and 10 frontend and game tests.

SHA-256 for the unsigned 0.9.2-beta.14 installer

~~~text
c409acae1932d726da6141e1e0215a9e9da38b181edeefc7219d5999eea4487f
~~~

## Beta.13 Auto routing

[Live paired trials and fixtures](AUTO_ROUTING.md) cover a shipping fix and a two-module retail tool. The suite passed 109 backend tests with 16 subtests, four ledger tests and six game tests. The Windows x64 build is unsigned.

SHA-256 for version 0.9.2-beta.13

~~~text
7539cc88537b9f9a0eee82c9f23cbeaeb4df0000da634af1adf6c618c541745e
~~~

## Beta.12 testing and review

The [paired Snake benchmark](SIGNAL_SNAKE_BENCHMARK.md) compares a new Team build with standalone Codex, including a separate source reuse experiment. For this small game, direct Codex was faster and used fewer reported tokens. The Team reviewer verified file measurements and eight passing tests without repeating a tool call. The backend suite passed 97 tests. Four ledger and six game tests also passed.

SHA-256 for the unsigned Windows x64 installer, version 0.9.2-beta.12

~~~text
01b39ac64d652d7cdad9267ff888e2e53c5022427fd70a636536498912ca4056
~~~

## Beta.11 token usage

Two isolated tasks were repeated with the same signed-in Codex CLI, requested gpt-6.2-sol at low effort and the project setting **Include small files to save a read** enabled. The earlier read measurement used the beta.10 development backend, and the earlier edit used the beta.8 Auto measurement below. The new measurements used the beta.11 development backend. Each task used a fresh project and chat. Elapsed time includes waiting for the queue. These are two examples, with different cache states and no guarantee of savings.

| Task | Reported before → after | Cached input before → after | Uncached input + output before → after | Seconds before → after |
| --- | ---: | ---: | ---: | ---: |
| Read one CSV and total paid less refunds | 33,191 → 14,559 | 29,696 → 11,648 | 3,495 → 2,911 | 11.22 → 7.72 |
| Fix the addition bug and run the original test | 59,986 → 44,590 | 29,696 → 38,016 | 30,290 → 6,574 | 17.92 → 13.35 |

The CSV task returned the expected total, preserved the project reference and left the input unchanged. The edit touched only sum.js with one patch, preserved the saved reference, ran node test.js once and passed the independent check. The two account receipts summed to 59,149 reported tokens. Neither worker issued a separate file read command. Total reported tokens fell by 56.1% for the CSV and 25.7% for the edit. CLI usage is not a provider bill.

A separate repeat on the packaged Windows beta.11 app finished the same edit in 15.52 seconds with 44,486 reported tokens. Of those, 20,992 were cached input and 23,494 were uncached input plus output. The agent issued one patch, no read command and one successful test command. The original test file, project reference and independent test all passed again. The substantially different cache mix is why the gross reduction cannot be translated into a promised quota saving.

The new setting is off by default. It allows the app to attach an explicitly named small file without a CLI access prompt. A size check, link check and simple filters reject unsuitable inputs. They cannot identify every secret. Use trusted projects only. Team review, quota handling and budget checks remain in place.

87 backend tests and 3 usage display tests passed. A browser test verified the opt-in, saved settings and the narrow layout.

The [beta.11 first-run test](https://github.com/Tanzamul-Azad/OrchestratorCLI/actions/runs/49296704774) passed on Windows Server 2022 in 1 minute 56 seconds. It verified the public download, fresh per-user setup, project and chat creation, restored small-file preference, role settings and budget after restart, private Node and Codex installation, and uninstall. It did not complete browser sign-in. A separate [site download](https://tanzamul-azad.github.io/OrchestratorCLI/) matched both SHA-256 and the local SHA-512 manifest. The installer is unsigned.

SHA-256 for 0.9.2-beta.11

~~~text
f087dfe27a4eae070145d32129a631d587f3b6c1bd69cd25aa77f14d0b780b41
~~~

## Beta.10 live checks

Three connected subscription CLIs advertised 34 selections. Each assignment read a local CSV and computed the paid amount less refunds, ignoring void rows. Each input had a different expected result. The project reference was supplied through saved instructions. Checks covered the result, reference, unchanged input, actual worker, selected model and a matching account receipt. An alias can be the requested CLI identifier when the provider does not return a model identifier. CLI counters include cached context and cannot establish subscription charges.

### Routing after a provider limit

**In-flight rejection.** A fresh app profile had no prior quota signal. One Team prompt asked for a Claude testing worker. Codex Sol planned the work (17,540 tokens). Claude Code Haiku returned a real quota rejection without a token count. The queue marked the next attempt running 10 ms later. That interval measures dispatch, not model latency. Antigravity Carbon recovered the task and saved reference, computed PEAR14 NET=2651 (15,124 tokens), and its separate review call confirmed the result (15,547 tokens). The three receipts summed to 48,211 reported tokens in 50.73 seconds. There was no second prompt or account change. This was a read-only task. The reviewer used the same model as the replacement worker, so the check was not independent.

**Known limit.**

The packaged app restored the original chat and the Claude Code quota signal after restart. The user action in this test was to request continuation in Team mode. The new prompt omitted the CSV name, calculation details and saved reference. Claude was still the preferred testing agent. The planner saw limited capacity and chose Codex without another Claude call. Codex computed MAPLE83 NET=2055. Antigravity verified the original file and arithmetic. Account receipts increased by 62,076 reported tokens, matching the planner (16,705), worker (29,862) and reviewer (15,509).

### Real team assignment

The Codex planner requested two parallel read-only tasks. Codex read orders.csv and calculated 3,203 cents. Antigravity read policy.txt and reported a ceiling of 3,700 cents. The two tasks started 86 ms apart. The automatic reviewer started after both finished, combined both results, retained the project reference and returned ALLOW. Files were unchanged.

| Stage | CLI selection | Reported tokens |
| --- | --- | ---: |
| Plan | Codex gpt-6.2-sol | 15,689 |
| Orders | Codex gpt-6.2-sol | 29,790 |
| Policy | Antigravity gemini-4-carbon-low | 15,077 |
| Final review | Codex gpt-6.2-sol | 15,320 |
| Total in 44.06 seconds | 4 calls | 75,876 |

The per-account totals matched the four stage records. Codex reported 60,799 across three calls and Antigravity reported 15,077 for one. This was a two-provider team. The real test used existing logins.

### What changed during testing

- In the initial beta.9 run two direct tasks went to Antigravity instead of the requested CLI. Those calls are excluded from the requested-model results. Direct mentions now stay on the chosen provider. Team mode retains capacity-based reassignment.
- Claude Code reported fresh input, cache reads and cache creation separately. The new total includes all three plus output. The Sonnet check had 4 fresh input, 53,732 cached reads, 27,764 cache writes and 372 output. Earlier receipts retain the original accounting.
- Some Antigravity responses reported more cache reads than input. The ledger preserves the CLI total and suppresses that breakdown. Three Sonnet effort variants returned correct arithmetic followed by a JSON report. The parser now accepts a single trailing report, including a fenced one. Conflicting reports are rejected.
- 82 backend tests and 3 usage display tests passed. Signed packaging was checked for rejection when the signing identity is missing. No trusted certificate was available for a positive signing test.

### Windows 10 Pro x64

Removed the previous QA installation using its uninstaller. A new per-user install of beta.10 started with a clean application profile and a separate home directory. Development tools were hidden from the app's PATH. The app detected no existing provider login or Node installation. Setup rejected an invalid folder, accepted a valid project without credentials and restored the test chat, roles, effort, memory and budget after restart. The desktop API rejected requests without its session key.

This used silent setup and the desktop API on an existing Windows 10 machine. It did not test an OS reinstall, consumer Windows 11, or first-time interactive browser sign-in. Provider tests used separate profiles with existing CLI logins.

The [hosted Windows first-run check](https://github.com/Tanzamul-Azad/OrchestratorCLI/actions/runs/49293761773) also passed in 1 minute 47 seconds on Windows Server 2022. It downloaded the linked installer, verified SHA-256, installed per user, checked the desktop API session requirement and restored chat and role settings after restart. With no global Node on PATH, in-app setup installed private Node.js 26.15.0 and Codex CLI 0.177.4. Both survived restart. Uninstall removed the app registration.

A separate [public download](https://tanzamul-azad.github.io/OrchestratorCLI/) returned 169,474,498 bytes. SHA-256 matched the published digest and SHA-512 matched the local beta.10 build manifest. Authenticode status was NotSigned.

SHA-256 for 0.9.2-beta.10

~~~text
ed3f3478555378300a2f99002dde83bc496490531dc2b090b7f5971f08e8b912
~~~

### Live selection checks

32 of 34 selections completed the task with matching receipts. Claude Code Opus and Haiku hit provider limits. The successful model checks below accounted for 736,915 CLI-reported tokens. Including diagnostic calls, retries and the three workflow checks, 49 local account receipts recorded 1,009,941 tokens. An independent database sum matched that total. These totals include cache hits, omit calls without counters and include one early Claude receipt under the older counting method. They are unsuitable for comparing bills or measuring account quota debits.

One result per selection across the beta.9 baseline, beta.10 development backend and packaged beta.10 retests. Failed pre-fix attempts and the team run above are excluded. A quota response has no reported token receipt. Access varies by account.

| CLI | Requested model | Outcome | Seconds | CLI tokens |
| --- | --- | --- | ---: | ---: |
| Claude Code | claude-sonnet-5-5 | Pass | 8.29 | 81,872 |
| Claude Code | claude-opus-5-5 | Quota limit | 7.25 | — |
| Claude Code | claude-haiku-5-5 | Quota limit | 5.33 | — |
| Antigravity | gemini-4-neon-high | Pass | 46.89 | 16,099 |
| Antigravity | gemini-4-neon-xhigh | Pass | 46.65 | 16,815 |
| Antigravity | gemini-4-neon-medium | Pass | 21.16 | 15,998 |
| Antigravity | gemini-4-neon-low | Pass | 17.09 | 15,688 |
| Antigravity | gemini-4-carbon-medium | Pass | 19.52 | 15,747 |
| Antigravity | gemini-4-carbon-high | Pass | 40.76 | 17,667 |
| Antigravity | gemini-4-carbon-low | Pass | 17.94 | 14,899 |
| Antigravity | gemini-4-hydrogen-high | Pass | 16.09 | 16,324 |
| Antigravity | gemini-4-hydrogen-xhigh | Pass | 23.72 | 18,267 |
| Antigravity | gemini-4-hydrogen-medium | Pass | 14.95 | 16,633 |
| Antigravity | gemini-4-hydrogen-low | Pass | 13.01 | 16,170 |
| Antigravity | gemini-pro-orchestrator-neon | Pass | 21.08 | 17,747 |
| Antigravity | gemini-pro-orchestrator | Pass | 21.71 | 17,713 |
| Antigravity | gemini-pro-orchestrator-argon | Pass | 21.08 | 17,328 |
| Antigravity | claude-opus-5-5-low | Pass | 14.95 | 20,388 |
| Antigravity | claude-opus-5-5-medium | Pass | 15.04 | 11,284 |
| Antigravity | claude-opus-5-5-high | Pass | 15.99 | 11,331 |
| Antigravity | claude-sonnet-5-5-low | Pass | 14.38 | 20,420 |
| Antigravity | claude-sonnet-5-5-medium | Pass | 14.55 | 11,310 |
| Antigravity | claude-sonnet-5-5-high | Pass | 13.60 | 11,291 |
| Codex | gpt-6.3-astra | Pass | 13.40 | 29,276 |
| Codex | gpt-6.2-sol | Pass | 11.22 | 33,191 |
| Codex | gpt-6.2-astra | Pass | 14.89 | 33,082 |
| Codex | gpt-6.1-terra | Pass | 10.74 | 31,009 |
| Codex | gpt-6.1-sol | Pass | 10.88 | 31,187 |
| Codex | gpt-6-astra | Pass | 10.84 | 31,045 |
| Codex | gpt-6-sol | Pass | 10.85 | 30,201 |
| Codex | gpt-6-luna | Pass | 11.78 | 29,806 |
| Codex | gpt-5.6-sol | Pass | 11.26 | 29,890 |
| Codex | gpt-5.6-terra | Pass | 12.85 | 29,936 |
| Codex | gpt-5.6-luna | Pass | 11.24 | 27,301 |

## Beta.9 for Windows

Beta.9 updates the desktop About screen and uses the same orchestration engine as beta.8. The measurements below were taken during beta.8 development.

The [Windows first-run check](https://github.com/Tanzamul-Azad/OrchestratorCLI/actions/runs/49286858228) passed in 1 minute 41 seconds on a GitHub-hosted Windows Server 2022 runner. It used silent per-user installation in a fresh profile and checked the packaged app through its local API.

- The [public page](https://tanzamul-azad.github.io/OrchestratorCLI/) linked to the [beta.9 installer](https://github.com/Tanzamul-Azad/OrchestratorCLI/releases/tag/v0.9.2-beta.9). A separate download returned 169,473,664 bytes. SHA-256 matched the pinned value below. SHA-512 matched the local beta.9 build manifest.
- Setup started with no signed-in providers. The app rejected a missing project folder, created a project and chat without an account, then restored the chat, role, effort, instructions, decisions and budget after restart.
- With global development tools absent from the app's PATH, the app installed private Node.js 26.15.0 and Codex CLI 0.177.4. Both survived a restart. Uninstall removed the app registration.
- A Windows 10 x64 upgrade test also verified the saved debugging model, refusal of missing session keys and foreign origins, and a budget pause followed by Stop before a worker ran.
- The installer is unsigned. These tests did not complete a new browser sign-in or an interactive Windows 11 installation. Use a disposable project for feedback.

SHA-256 for 0.9.2-beta.9

~~~text
5d6454b1e690eb878690d1e0a76961cfb8c536c8e5a414a47c9fa7a0b8f0ca2c
~~~

## Beta.8 vs Direct Codex on 14 December 2026

**Result.** Both tools fixed the same addition bug and passed the unchanged test independently. In the final pair, Auto used 7,371 fewer total tokens (10.9%) but took 2.06 seconds longer and used 19,253 more uncached input plus output tokens. Cache hits changed substantially between runs. There is no evidence of reduced subscription quota or a consistent speed advantage.

| Final pair | Direct Codex | Orchestrator Auto |
| --- | ---: | ---: |
| Elapsed | 15.86 s | 17.92 s |
| Input including cached | 67,140 | 59,762 |
| Cached input | 56,320 | 29,696 |
| Output | 217 | 224 |
| Uncached input plus output | 11,037 | 30,290 |
| Total reported | 67,357 | 59,986 |
| Project reference in summary | Yes | Yes |

### Method

Fresh copies of the same two JavaScript files, same signed-in ChatGPT account, same Codex CLI 0.177.4 executable, requested gpt-6.2-sol, low effort and workspace-write sandbox. Direct used codex exec with JSON reporting and an ephemeral session. Orchestrator used the local backend with the debugging role set to that model, a 90,000-token budget and a single Auto assignment. Explicit offline requests use a narrower tool catalogue. Neither side ran an extra AI reviewer. Full Team workflow is a different comparison.

The task was “Fix sum.js in this project so it adds two numbers. Change only sum.js. Run node test.js once and report the result. No network, packages, git, or changes outside this project.” A shared reference instruction was appended to Direct and saved in the app's project instructions. Both results were checked against the corrected source, original tests and a separate test run. Timings exclude setup and independent verification, and include up to 250 ms of polling in Auto.

In an earlier pair, Direct ran first and took 13.94 s with 49,276 total tokens and 6,652 uncached input plus output. Auto used 60,190 total and 10,782 uncached input plus output. It fixed the file but omitted the saved reference, so the timing harness stopped before recording the final elapsed value. The app now separates instructions from historical evidence. In the final pair Auto ran first. These are individual observations, not a statistical benchmark.

### Verification

- 79 backend tests passed. Tests with simulated workers covered multi-provider role routing, learned preferences, isolated parallel edits, conflict refusal, budget reservations, repeated failures and one-use approval. Real model testing here covered Codex only.
- The installed Windows 10 x64 app saved a role and project memory. A one-token budget paused the queue and Stop cancelled pending work before a model call. Missing session keys and foreign origins were denied.
- A browser component test with a sample catalogue covered template selection, memory, limits and save payload. The installation site passed a layout and interaction check at 320, 390, 768, 1024 and 1366 pixels.
- The installer remains unsigned. First-time browser authentication on a new account and a clean Windows 11 desktop still need manual verification.

## Beta.7 measurements on 14 December 2026

The same addition bug was submitted through the local app API in a new project with the same prompt, Team workflow, one parallel slot, Codex CLI default and low effort. The CLI did not return an exact model ID. A saved project instruction supplied a reference that was absent from the chat prompt. The worker reported it, changed only the addition function and ran the test once. The final reviewer passed the work. After the run, the original test file matched its checksum and passed independently. Total elapsed time including polling was 40.4 seconds.

| CLI report | Beta.6 | Beta.7 |
| --- | ---: | ---: |
| Planner | 15,572 | 12,822 |
| Worker | 61,707 | 52,826 |
| Reviewer | 15,244 | 26,431 |
| Total | 92,523 | 92,079 |
| Of which cached input | 75,008 | 81,792 |
| Uncached input | 16,874 | 9,801 |
| Output | 641 | 486 |
| Uncached input plus output | 17,515 | 10,287 |

The final run used 41.3% fewer uncached input plus output tokens and 0.5% fewer total tokens. The reviewer made one extra read. Cache hits vary, so this single comparison cannot establish a typical saving or a reduction in billed usage. Two earlier development runs used 90,455 and 91,907 reported tokens. Both were blocked at review for incomplete evidence. The new receipts distinguish simple file reads, recorded patches and supported test commands without saving raw shell commands or output. Small flat projects also get a before and after metadata comparison. These checks do not prove the absence of every possible side effect.

### Windows and package checks

The public [beta.7 installer](https://github.com/Tanzamul-Azad/OrchestratorCLI/releases/tag/v0.9.2-beta.7) downloaded without sign-in. The 169,463,669-byte file matched the local setup build and published SHA-256.

~~~text
26d7620a3978e4d08c5aeead9f6e28505e9c465c9490d6164904558c975d2dd6
~~~

- The [clean Windows Server 2022 run](https://github.com/Tanzamul-Azad/OrchestratorCLI/actions/runs/49278776322) passed in 1m34s. It used silent per-user setup, with global Node and npm off PATH. It checked the session key, rejected an invalid project, completed setup without a login and restored a chat. The app installed private Node 26.15.0 and Codex 0.177.4. After restart Codex still required a real login. Uninstall removed the app registration.
- The backend suite passed 71 tests. A React render test checked the token breakdown, partial results and retries. Production builds passed for the desktop app and download site.
- On Windows 10 x64, per-user setup upgraded the test install. The packaged app reached the account status API. Requests missing the desktop session key or carrying a foreign origin were denied. Both HTTP and WebSocket session checks have local automated tests.
- npm audit reported zero known production dependency findings for desktop, frontend and website at test time. This does not cover bundled Python, third-party CLI downloads or publisher identity.
- The installer remains unsigned. First-time browser authentication, SmartScreen and a clean Windows 11 desktop still need manual testing.

## Windows beta.6 verification on 14 December 2026

The [public download page](https://tanzamul-azad.github.io/OrchestratorCLI/) served the [beta.6 installer](https://github.com/Tanzamul-Azad/OrchestratorCLI/releases/tag/v0.9.2-beta.6) without a GitHub login. The 169,458,605-byte download matched the published SHA-256 and the local build.

~~~text
e42e2dd233b431430904cc218742e5652c44d2fe34fdef95a04ca4fb81816617
~~~

| Environment | Checks passed |
| --- | --- |
| [Fresh Windows Server 2022 runner](https://github.com/Tanzamul-Azad/OrchestratorCLI/actions/runs/49274645568) | Silent per-user installation in a path with spaces, working backend and UI endpoint, no inherited sign-ins, invalid folder rejected, setup without accounts, chat restored after restart |
| Same runner with global Node and npm off PATH | The app installed private Node.js 26.15.0 and Codex CLI 0.177.4. Both survived restart. Codex correctly required sign-in. Uninstall removed the app registration. |
| Windows 10 Pro x64, build 19045 | The exact public download upgraded a beta.5 test installation. Setup exited with code 0. The registration, packaged files and running app passed verification. |
| Installed beta.6 with an existing ChatGPT login | A real Codex planner assigned an addition fix. The worker changed only sum.js and included a reference supplied through saved project instructions alone. A separate Codex review completed. The original test file matched its checksum and an independent run returned PASS sum. |

The planner, worker and review reported 15,572, 61,707 and 15,244 CLI tokens respectively. This is high for a small edit. The counts do not establish provider billing or quota deductions. The three stages used one provider.

The installer is unsigned. First-time OAuth completion, interactive setup prompts, Windows SmartScreen and a clean Windows 11 desktop still need manual verification. The hosted test uses silent installation and local app endpoints.

## Earlier checks on 14 December 2026 · First-run checks

A [fresh hosted Windows run](https://github.com/Tanzamul-Azad/OrchestratorCLI/actions/runs/49272438264) on Windows Server 2022 installed the public beta.5, rejected a missing project folder, completed onboarding without accounts, restored a chat on restart, installed the Codex CLI and uninstalled successfully. This runner already had Node.js. An earlier run failed the combined CLI check and could not identify which condition failed.

Locally, an isolated profile with no CLI accounts installed Codex and started its browser login. Completing a new identity login is still unverified. A separate, already signed-in ChatGPT session planned an addition fix, changed only the requested JavaScript file and completed a separate review using the same provider. An independent run of the unchanged test passed.

The first sample folder failed Windows sandbox startup. Beta.6 checks local access before requesting a worker response. A check with a user-owned project passed and the restricted test folder was rejected. Planner usage can still occur. A test without Node.js on PATH installed and verified a private Node.js runtime, then installed and launched Codex.

## Public download verification · 14 December 2026

Tested [0.9.2-beta.5](https://github.com/Tanzamul-Azad/OrchestratorCLI/releases/tag/v0.9.2-beta.5) on Windows x64.

| Check | Observed result |
| --- | --- |
| Public page | HTTP 200 for the page, image, icon, script, stylesheet and font |
| Download without GitHub login | HTTP 200 and 169,457,357 bytes via the installer link in the page |
| Integrity | The downloaded file matched the local build, website and published checksum |
| Windows Setup | Upgraded a backed-up per-user test install from beta.4. Exit code 0. Windows registered beta.5 |
| Installed files | Verified the executable, app archive, frontend entry, icon, license, account switching module and Python executable against the packaged build |
| Installed app | The bundled Python backend reported healthy and the UI served HTTP 200 |
| Terminal | A real PowerShell session returned 2135 for 1700 + 435 and the correct project directory |
| CLI panel component | React test with test doubles verified lazy start, agent vs. shell status, preserved panels, arrow navigation, grid view, context drawer and the open-all limit |
| Website source | A clean npm install and production build completed from the published source |

The SHA-256 of the downloaded installer was

~~~text
495f0f19748e43f60715c8e774e38628963dd19ae985ea38d69345d43ac1d98d
~~~

The installer has no Authenticode signature. A matching checksum confirms file integrity only. This run used a machine with existing provider logins. It did not establish the first-time sign-in experience on a new PC.

## Manual checks for each build

- Compare the installer on GitHub with the locally staged file using SHA-256. Compare the update manifest with the installer using SHA-512.
- Run Setup in an isolated Windows test environment. Check the shortcut, version, startup, embedded backend and app window.
- Open a disposable project. Connect one CLI, choose Plan only and verify no editing job starts. Review the task in Monitor.
- For account tests use accounts you control. Simulate a quota signal and verify that declining a proposed switch never calls the other account. Approve once and check the context and usage of the resumed assignment.

## Scope

An earlier Windows beta exercised sign-in with existing CLI sessions and a simulated quota interruption followed by a real approved account handoff. That test did not measure provider billing. Model eligibility and quota depend on the provider.

This installer is unsigned. A signed upgrade, first sign-in on a new account, and interactive setup on consumer Windows 10 and 11 still need independent verification. Report issues without credentials, project content or private paths.
