# Signal Snake · Team mode benchmark

14 December 2026 · Windows 10 · local Orchestrator backend · signed-in subscription CLIs

[Open the game folder](../examples/signal-snake). Open `index.html` with `engine.js` beside it. No install, server, network, or account is needed to play. Use the arrow keys, WASD, a swipe, or the on-screen buttons. Space pauses or resumes. To run the engine checks from the repository root, use `node --test examples/signal-snake/game.test.js`.

## Beta.12 comparison with direct Codex

For a game this small, the single Codex run finished **91.71 seconds sooner** and reported **123,063 fewer tokens** than Team mode. Use Auto with an explicit `@codex` request for a similar one-worker path inside Orchestrator. The direct measurement below used the standalone CLI.

| New build from an empty folder | Elapsed | CLI tokens | Input | Output | Own tests | Same external suite |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Direct Codex | 108.90 s | 92,466 | 87,798 | 4,668 | 6/6 | 6/6 |
| Orchestrator Team | 200.61 s | 215,529 | 202,502 | 13,027 | 8/8 | 6/6 |

These were two fresh builds using the same game specification and offline restrictions. The three deliverables were a 20×20 engine, an HTML interface under 180 lines, and deterministic tests. The comparison used Codex CLI 0.177.4, requested Sol at low effort, the same signed-in Codex account and the same offline tool settings. Team ran first through the local backend. Direct ran second with a single ephemeral Codex process. Timings cover prompt to completion, including Team dispatch and polling. Independent validation time is excluded from both. The browser pass checked start, movement, pause, resume and game over at 1366×768, 360×640 and 390×844 in Chrome. The linked example above remains the earlier game.

Team also had role instructions and separate calls for planning, UI, testing and review. Codex handled testing from the start because the previous Claude attempt hit a limit. The comparison captures the cost of this arrangement, including the different UI provider and cache state. It is a single pair, with no claim about typical performance.

| Team stage | Seconds | CLI tokens |
| --- | ---: | ---: |
| Sol plan | 24.07 | 16,553 |
| Sol engine | 29.36 | 32,617 |
| Gemini Carbon Low interface | 122.32 | 68,273 |
| Sol testing | 43.63 | 81,525 |
| Sol review | 10.19 | 16,561 |

The two writers ran in parallel. The UI branch determined when testing could begin. The leader used the file measurements and the test command's numeric receipt without rerunning any tools. Combined testing and review went from 141,998 reported tokens in the earlier run below to 98,086, down 30.9%. Review alone dropped 72.3%. The slower UI branch was enough to outweigh that improvement across the full build.

Direct Codex reported 71,936 cached input tokens. The four Team Codex calls reported 98,432 cached input tokens in total. Antigravity reported 89,415 cache reads against 58,560 input tokens, so a combined uncached figure would be unreliable. Gross CLI counts include repeated context. These numbers cannot establish subscription debits or money saved.

### Separate experiment with new file reuse

The Team prompt told the two writers to do “no reads”. Orchestrator conservatively withheld direct source sharing for the entire request. To check this setting separately, the testing worker ran once more through the backend on copies of the same two files, with that writer-specific phrase removed. Both hashes matched. The tester received both sources, skipped a file read, wrote one patch and ran one test command. The suite passed 6/6, with different test grouping from the initial 8/8.

This additional call took 35.62 s and reported 65,997 tokens, outside the two full-run totals. Compared with 81,525 tokens and 43.63 s, the tester used 19.0% fewer reported tokens and finished 8.01 s sooner. Uncached input plus output rose from 11,125 to 21,069. The option stays off by default. The two builds and this extra experiment together reported 373,992 tokens.

## Earlier handoff benchmark

The task started in an empty workspace. The operator specified roles, models, a shared JavaScript interface and two independent files. The model wrote a plan. Orchestrator validated dependencies, ran the two writers concurrently in isolated folders, applied each checked output, and scheduled testing followed by review. This tests dispatch and handoff under explicit role preferences. It cannot establish the quality of unconstrained model selection.

The team used an estimated 380,000-token admission budget, automatic provider fallback and project instructions including a short project reference. Project learning was off. No account switch was approved or needed. The integration tester ran after both writers finished. The preferred tester received a real provider quota or rate-limit response. Sol picked up testing 0.06 seconds after that response without another user message.

| Stage | CLI model | Seconds | Reported tokens | Cached input |
| --- | --- | ---: | ---: | ---: |
| Plan | gpt-6.2-sol | 20.90 | 16,500 | 11,648 |
| Game engine | gpt-6.2-sol | 26.01 | 32,412 | 16,000 |
| UI and controls | gemini-4-carbon-low | 53.44 | 21,264 | 13,179 |
| Test assignment | claude-haiku-5-5 | 4.74 | Unknown | Unknown |
| Test handoff | gpt-6.2-sol | 37.34 | 82,270 | 66,560 |
| Leader review | gpt-6.2-sol | 15.18 | 59,728 | 51,840 |
| **Team run** | **Blocked at review** | **132.99** | **212,174** | **159,227** |
| Follow-up after a manual UI fix | gpt-6.2-sol | 11.60 | 30,842 | 19,968 |

Both writers started within 4 ms and overlapped for 26 seconds. The total includes dispatch and polling. The follow-up timing excludes editing, browser checks and backend restart. The reviewer used the same model as the engine author and tester. It was a separate review call, without provider independence.

The six engine tests passed. The leader still blocked completion because the UI worker reported 176 lines and the file contained 185. This exceeded a benchmark-specific limit of fewer than 180 lines. A separate browser check found score overflow on a small screen. The operator corrected the layout, added a visible board preview, and reduced the file to 175 lines. After restarting the backend, a read-only follow-up in the same session recovered the original line constraint, six-test count and project reference without restating those values. It confirmed the correction. The original blocked verdict remains in the history.

Chrome automation checked 1366×768, 390×844, 360×640, 844×390 and 320×568. The checks covered keyboard and touch controls, score and best-score persistence, pause, resume, restart, collision and play again. The touch sizes were emulated. One run disabled storage. The engine tests also exercise rapid reversals, spawning, a vacating tail, self-collision and a full board.

## Usage and limitations

The Team run and follow-up reported **243,016** tokens across five Codex calls (221,752) and one Antigravity call (21,264). That is 56,460 uncached input, 179,195 cached input and 7,361 output. Claude supplied no count for the failed attempt. CLI totals include repeated context and tool turns. Provider quotas, cache discounts and charges cannot be inferred from these counters.

Two earlier troubleshooting runs are excluded from that table. Two rejected plans used 36,619 tokens. In another run Windows denied access to the staged engine and the UI CLI returned no final report. That run reported 130,895 tokens, with the missing UI usage unknown. **All benchmark attempts together reported 410,530 tokens**, including the follow-up and the two earlier runs. This excludes development of Orchestrator itself. There was no matched single-agent control run.

## Changes prompted by the benchmark

- Distinguish test authorship from independent read-only review. Count rejected plans once.
- Create an empty placeholder inside the isolated folder so the desktop can read a new file written by the Windows sandbox. Publish complete new files without replacing a concurrent creation.
- Preserve reported usage on an empty worker response. Allow a discarded isolated result to be routed again under the budget and fallback rules.
- Supply actual line counts for small declared source outputs to later testing and review. This last improvement was added after the live benchmark and covered by a regression test.
