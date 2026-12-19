# OrchestratorCLI RC.3 audit and RC.4 verification

**Release decision** — RC.4 is a Windows x64 pre-release for manual testing through GitHub Releases. The main download site stays on RC.3. RC.4 has no public auto-update manifest. Hold stable release until signed installs and upgrades, live account handoff and target-platform checks pass.

### RC.4 candidate

- The Windows x64 NSIS package is unsigned and contains 169,834,266 bytes. Its SHA-256 is `84ba99442309146778c5c2e98eb9642bcd93af8a0bf73ae0dcdee679d6a69cda`.
- The RC.3 updater downloaded this candidate using the original RC.4 manifest on loopback. The download matched the SHA-512 digest. Running RC.4 against the RC.3 profile preserved the session, preferences and encrypted test credential. The test did not run Setup.
- All eight local links in the staged download page resolved. The public build continued to reference the published RC.3 installer and its checksum, even with candidate environment variables present.
- An unsigned MSIX preview built with a test identity. All 5,963 ZIP entries passed the integrity check. The preview has not been installed or submitted to Microsoft.
- The new hosted installation and upgrade jobs were syntax-checked locally. Execution on hosted runners is outstanding.

This review began at commit `4ee6d11`, which matched the requested repository's default branch. The working tree already contained edits to 75 tracked files. The review preserved that work and tested the combined result. The supplied progress notes described a previous audit in progress. Its issue counts were not treated as independently verified defects.

Three parallel reviewers covered orchestration and providers, studio and chat, and navigation and state. The integration review covered backend routes, persistence, terminals, packaging and cross-component behavior. The findings below group related defects by user impact. The evidence column distinguishes automated checks from code review and temporary interaction tests.

## Highest-impact findings

| Priority | What could go wrong | Change in the reviewed working tree | Evidence |
|---|---|---|---|
| Release blocker | The frontend type checker rejected the custom CLI filter in the store. | Corrected the type narrowing for registered CLIs. | Production TypeScript and Vite build |
| Release blocker | Desktop packaging required a missing tenth migration. A legacy runtime table could also fail during index creation before migration. | Added migration 010, preflighted the legacy column and checked the packaged SQL inventory and worker module. | Fresh database, upgrade, replay, foreign keys and Windows afterPack checks |
| High | Switching projects during a terminal run could write output or mark a task complete in the wrong folder. A failed process could appear successful. | Pinned completions to the terminal directory, checked dispatch against the selected project and propagated nonzero exit status. | Terminal integration tests and an actual Windows shell through the packaged proxy |
| High | A stale Git action, shared upload or delete could affect the newly selected folder. | UI sends its expected workspace. Mutation routes reject a mismatch with HTTP 409 before executing Git or writing files. | Tests for stage, discard, commit, upload and delete |
| High | Clearing chats could remove a worker's queue record while it continued editing. | Check for queued and running work in the deletion transaction and explain how to stop active tasks. | Both individual and bulk deletion tests |
| High | Resetting app preferences could erase saved project rules and team settings. | Preserve project preferences on reset and serialize overlapping client writes. | Settings reset and write-order tests |
| High | A shared file could shadow an uploaded screenshot with the same name. | Carry upload IDs through chat submissions. Verify the ID, user, session and filename. Reject stale uploads and persist file labels in history. | Multipart upload, streamed response, stale ID and history tests |
| High | Concurrent workers could commit each other's transactions or lose quota increments. | Give file-backed workers separate SQLite connections. Apply a reset and usage increment in one SQL statement. | Rollback isolation test and 12 concurrent increments against an expired quota |
| High | Cancellation could outlive a lead turn, leave a test process running or allow multiple answers to resume one task. | Drain lead tasks, terminate interrupted checks and conditionally update the queued job. | Cancellation, timeout and competing-answer tests |
| High | Automatic routing could ignore an explicit provider or retry with a model from another provider. | Respect explicit destinations and failover choices, expire negative health results and select the fallback's own model. | Mocked provider, 429 and routing tests |

## Other findings and fixes

### Chat, project context and history

- Graph dispatch now records the prompt and returns the resulting chat ID. The graph can navigate to that conversation and resolve dependency edges within the relevant plan.
- Chat distinguishes partial streamed text, final content, failure and interrupted delivery. The reader handles split Unicode sequences, multiline SSE data, comments, CRLF and a final event with no trailing separator.
- A rejected skill no longer leaves a prompt in chat history or changes an existing chat title. Reopened chats retain labels for text uploads and image previews.
- The composer limits the number of attachments. Same-name screenshots receive distinct labels. A failed chat upload stays out of the project-wide shared folder.
- Copy and retry controls, jump-to-latest, deduplicated final reviews, and file references with line numbers reduce manual navigation. Dictation callbacks ignore canceled or superseded recordings.

### Editor, Git and previews

- The editor normalizes textarea line endings, preserves Windows line endings on save and uses a revision tied to the original file and directory. Conflicts leave the draft available.
- The Git panel handles partial staging, refreshes after mutations and distinguishes diff metadata from changed lines that begin with plus or minus signs. Untracked previews read at most 200,001 bytes before formatting.
- File publishing uses temporary siblings and replacement. Shared folder walks prune linked directories, Windows junctions and hidden paths. Artifact downloads check the workspace boundary.
- Preview navigation checks the local development URL and excludes the app's own port. File references open at the cited line and clamp to the current file length.

### Engine, CLIs and terminal lifecycle

- Custom CLI dispatch now awaits the async registry lookup, converts the stored record to a command configuration and refuses disabled entries. Building a preview no longer marks a command as running on the server.
- Node and CLI probes run outside the API event loop. An empty install selection returns a clear result without installing Node. Installer cancellation no longer yields an event from a closing generator.
- Terminal subscription and history capture share a lock to avoid duplicating live output. Exit is a typed status event. PTY writes and resizes run outside the event loop. A late spawn is cleaned up after timeout or cancellation.
- Usage parsing handles relative resets, time zones, next-day clock times and malformed counters. Weak quota mentions no longer renew expired limits. Individual and bulk reads use the same reset rules.
- Windows path output, virtual environment prompts, unexpected CLI JSON and health probe failures have focused regression coverage.

### Navigation, accessibility and reliability

- Project and chat changes invalidate stale loads. The session list remains available if usage analytics fail. Shared polling coalesces refreshes, ignores stale results and pauses without visible subscribers.
- Settings and onboarding have more consistent selection, credential scope, error handling and retry behavior. Keyboard navigation, focus restoration and shortcut hints were reviewed. Native assistive-technology testing is outstanding.
- Markdown dependencies now have a separate vendor chunk. The main JavaScript chunk went from 537.51 kB to 369.28 kB minified in local builds. The separate Markdown chunk is 168.94 kB. This measures chunk size only.

### Local API and desktop

- Mutating browser requests and terminal WebSockets use a shared origin policy. The packaged app still requires its per-launch desktop session. Standalone operation remains a trusted local, single-user workflow.
- Validation failures omit rejected input values from error details and logs. Gemini uses a request header for the API key. HTTP errors retain the structured format and expose the detail field older clients expect.
- Desktop development selects an available Vite port, requires it at startup and keeps the backend target aligned. The launcher leaves a legacy SQLite database and its WAL sidecars together.
- The updater chooses a platform-specific manifest. Startup failure logging and the Windows process shutdown path were reviewed. A loopback test serves an unchanged installer with a simulated higher version. The desktop downloads it into an isolated cache and verifies its digest. QA profiles cannot trigger installer execution through the update button.

## Follow-up review

Three additional agents covered document extraction, provider recovery and terminal lifecycle. The integration review added packaged UI, upgrade, accessibility, dependency and delivery checks.

**Provider handoff.** A subprocess fixture wrote step one and hit a simulated quota limit. The queue paused for approval. The second profile received the first worker's checkpoint, chat history and files. It finished step two without changing the first file. Duplicate approval returned HTTP 409. The test verified one completed receipt and no change to the selected account. A model can still choose to repeat actions. A vendor could charge for a partial attempt.

**Live smoke.** A synthetic Codex request returned `OK` with usage. Antigravity reported a signed-in account but its synthetic prompt exited with code 3 and a permission error under additional sandbox and no-server flags. Claude reported API-key authentication on recheck. No subscription session was available and no API-key request was made. CLI fixtures tested login status, switching for supported profiles, cancellation, session resume, approval and usage recording. Actual provider billing and live transfer between two accounts remain unverified.

**Documents.** Uploads of readable PDF and DOCX files now show extracted or partial status and character counts, including on reopened chats. Text extraction runs in at most two parser subprocesses with a seven-second timeout, a 10 MiB input limit and an 8,000-character cutoff. PDF processing covers up to 32 pages. The main DOCX XML is capped at 8 MiB. Unreadable documents receive an error. Scans and embedded images require screenshots or pasted text.

**Processes and data.** Terminal replay is bounded. The UI reports gaps on overload. Native tests cover input, resize, disconnect, token refresh, replay, exit, pause and process cleanup. POSIX terminals start in a new session and acquire their controlling terminal in a fresh interpreter. A receipt write used to leave a database thread alive after cancellation. Connection creation, commit and close now run together on one thread.

**Load sample.** The Windows harness processed 32 MiB across 8,192 simulated frames without losing a frame. Peak traced Python allocations were 2.11 MiB. Reattaching after offline writes returned the last 2,097,152 characters in 0.38 ms. Eight concurrent writers added 16,000 rows to 100,000 existing log records. The 95th percentile read took 0.90 ms across 1,826 reads. This is a local synthetic sample. It excludes Electron process memory, vendor delays and multi-day offline operation.

**Dependencies.** Updated FastAPI, email-validator, the HTTP proxy and packaging dependencies. The launcher, desktop bootstrap and package verifier now share an interpreter and pinned-dependency check. The desktop lockfile no longer points outside the repository. The archive tool now uses glob 14.0.9. The desktop npm configuration omits auto-installed peer packages for the unused Squirrel.Windows target. The installed dependency audit reported zero findings. Explicitly including omitted peers reports eight moderate entries from the Squirrel.Windows chain through rimraf and glob. Reassess these before enabling that target. The bundled runtime passed pip check.

## Verification record

| Check | Result |
|---|---|
| Windows, Python 3.12.16 | 319 tests and 122 subtests passed. One POSIX-only terminal test skipped. |
| Ubuntu under WSL, Python 3.12.3 | 320 tests and 122 subtests passed. The process exited cleanly. |
| Frontend | 23 tests passed. The production build passed without the previous large-chunk warning. |
| Desktop | Five updater tests passed. Electron main-process TypeScript compiled. |
| Static API comparison | 126 frontend call expressions or branches matched 88 distinct OpenAPI method and path combinations. Three generic wrappers required separate handling. Static matching does not verify all payloads. |
| Windows x64 unpacked build | Electron Builder found the required backend, migrations, assets and bundled Python 3.12.16. Signing and publishing were disabled. |
| Packaged runtime | Two launches under a fresh profile passed health, UI document delivery, session enforcement, onboarding in a path with spaces, local chat, restart persistence, SSE and terminal WebSocket input, resize, output and exit. |
| Additional interaction checks | A temporary jsdom harness exercised canceled dictation, delayed uploads, drafts, terminal reconnects, Git actions and preview navigation. These checks used simulated browser APIs. |
| Repository hygiene | Git whitespace check passed. No commit, push, release or installer replacement was performed. |

The packaged app reopened an RC.2 profile and retained chat history, settings and a decryptable synthetic credential. Local update download and SHA-512 checks passed against the newly built NSIS installer. The installer and generated download page agreed on SHA-256. The stable release check rejected an unsigned app.

The Electron UI test exercised onboarding, invalid folder handling, chat drafts, command palette, guide, settings, monitor, local chat, reload, document attachment, editor conflict recovery and a real Git stage, unstage and commit in a disposable project. The same test loaded a local preview, canceled and confirmed chat deletion, cleared cache and returned to setup after a preference reset. Twelve automated accessibility scans reported zero violations in the tested states, including a theme change and forced colors at 150% zoom. Clipboard writes and microphone denial were simulated.

### Regression files

- [API and database integration](../backend/tests/test_api_contracts.py)
- [Worker and provider lifecycle](../backend/tests/test_engine_lifecycle.py)
- [Navigation, persistence and streaming](../frontend/tests/navigation-state.test.mjs)
- [Studio, editor and chat](../frontend/tests/studio.test.mjs)
- [Updater](../desktop/tests/updater.test.cjs)
- [Packaged Windows smoke test](../desktop/tests/packaged_windows.py)
- [Electron UI and accessibility](../desktop/tests/renderer.cjs)
- [Account and worker handoff](../backend/tests/test_provider_flows.py)
- [Document parsing and history](../backend/tests/test_document_context.py)
- [Terminal recovery](../backend/tests/test_terminal_recovery.py) and [load benchmark](../backend/tests/benchmark_terminal_recovery.py)
- [Cross-platform release checks](../.github/workflows/release-checks.yml)

See [local verification](../README.md#local-verification) and [Windows package checks](BETA_CHECKS.md#test-an-unpacked-windows-build) for repeatable commands.

## Remaining work before a stable release

| Scope | Acceptance check |
|---|---|
| Real providers | Complete Claude sign-in and Antigravity prompt verification. Observe a live approved handoff between authorized accounts, including the partially completed work and provider receipts. |
| Distribution | Sign and install in clean profiles, verify a real in-place update, restart and uninstall. Run the new hosted Windows candidate workflow. This review did not change installed applications. |
| Platform coverage | Run the macOS job and test notarized DMG and ZIP updates on supported architectures. Exercise Linux packages on native hosts. Verify Store delivery separately if offered. |
| Accessibility | Test system microphone and clipboard permissions, screen readers and high-contrast themes on physical devices. |
| Operations | Monitor the unused Squirrel.Windows dependency advisory and repeat long-duration offline, crash and recovery tests on representative projects. |

These results describe the local working tree. They do not establish complete defect coverage, accessibility conformance or independent security certification.
