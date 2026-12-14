# Archived Windows beta.4 release audit

This report covers earlier builds. See [beta checks](BETA_CHECKS.md) for later release results.

## 14 December 2026 · Windows x64 0.9.2-beta.4

**Private testing only.** Run `npm run dist:beta` from desktop on a prepared Windows x64 build machine. This stages the beta site in `release/0.9.2-beta.4/site`. Serve this directory at the web root. The regular public build retains the previous preview. No upload is part of this build.

- Downloaded 169,540,370 bytes over loopback from the beta site. The setup SHA-256 was `5694573cf9fd54f5b3537143fc2b36185440fe07689bdfaf64185941f2e77d85` and the SHA-512 matched the local manifest. The installer is unsigned. The [tester instructions](WINDOWS_BETA.md) accompany the EXE and checksum in the Windows tester ZIP.
- Verified the extracted executable, app.asar, backend and UI against the local build. The archive reader reported one warning. The packaged engine served a working UI. A PowerShell command returned the expected calculation and project path. The UI was checked at 1280 px with no horizontal overflow.
- The downloaded installer upgraded the registered QA copy of beta.1 in place after a backup. Setup ran silently for the current user and returned exit code 0. Windows registered 0.9.2-beta.4, created separate desktop and Start menu shortcuts, and preserved both original application shortcuts byte for byte. Installed app files matched the staged payload. With a fresh app data directory the installed executable started a healthy backend, served HTTP 200, verified three existing CLI logins and passed a PowerShell arithmetic and working-directory test.
- Completed first-run setup with blank application data and three existing CLI sessions. Saved a unique project instruction. The Plan only shortcut and menu worked. Claude Haiku 5.5 followed the saved instruction in a real plan and queued zero worker jobs.
- Simulated a Codex quota interruption in a separate queue. The approval survived a restart, with zero model calls before consent. After a one-time approval in the packaged UI, the actual second ChatGPT login ran the same read-only task. GPT-6.3 Astra returned the exact three references from project instructions, conversation and partial output in 7.53 seconds. Monitor showed a single call on the second profile, 13,281 CLI tokens including 9,600 cached input, and zero calls on the original profile. The default remained selected. Provider billing was not measured.
- 61 backend tests passed including duplicate identities, stale or replayed approval, refusal, parallel profile isolation, and project context. App and downloader npm audits and the production desktop npm audit returned zero advisories after the UI build dependency update.
- Each approval is scoped to one interrupted request or individual worker assignment. Streamed answers and plans wait up to 90 seconds. Background approvals remain queued. A new assignment requires a fresh decision. Google currently supports one active CLI login. Free-tier model access, a second real Claude login, actual provider exhaustion, a clean-machine installation, uninstall, signing and public distribution remain unverified. CLI sessions have their own context overhead. The app limits repeated history and cannot reconstruct unreported progress.

## Earlier Windows beta.3 checks

**Public release remains on hold.** The local build is for a small, trusted Windows test group. No package was published.

### What works on this machine

- All 34 menu selections responded in a fresh Quick answer chat, including the 26 remaining checks. Each request used one signed-in CLI. The [model report](MODEL_CHECKS_2026-12-14.md) records times, outputs, usage and limitations. The separate QA database keeps the test prompts and receipts out of the main project history.
- Team workflow ran two independent tasks concurrently for 6.5 seconds of overlap. The leader checked both results. A separate file-writing test passed after the independent reviewer retried an empty response. Team work can take over a minute. The local status response took 40 ms.
- Project navigation, chat titles, switching during work and draft isolation were exercised. Two simultaneous Codex terminals in different folders had distinct process IDs. A terminal being open only indicates a running shell. Account verification and successful requests are tracked separately.
- All 54 backend tests passed. Coverage includes quota handoff, project scoping, account activation, usage separation and removal of conflicting key overrides in worker terminals.

### Windows beta 0.9.2-beta.3

- AI-Orchestrator-Setup-0.9.2-beta.3.exe is an unsigned x64 installer, 169,488,031 bytes. SHA-256 is `3768094EAB048905382E251C02541CCB00F1CEE7425D064F6EF997EBFA0B6B1F`. SHA-512 matched the local update manifest.
- Extracted 5,908 files. The archive tool reported one warning. The desktop executable, app.asar, Python and account module hashes matched the unpacked build. The extracted app launched with a fresh test data folder, reached healthy status using bundled Python 3.12.16, served the UI over loopback and verified the three existing CLI logins. A WebSocket command returned the expected PowerShell calculation and project path. This tested the extracted payload. The installation wizard remains untested.
- This build skips background update checks. Only share the installer with trusted testers. Keep local databases, CLI profiles and logs private.

### How to test accounts

1. Pick a test folder and sign in using the provider window during onboarding. Start with Quick answer. Check the selected identity in Settings → Providers.
2. For ChatGPT or Claude choose Add account, finish the provider sign-in, then choose Use account. The app checks the profile and blocks activating unsigned profiles. Existing terminals must be closed and reopened. Google uses the current Antigravity login and supports changing it through the CLI.
3. Refresh accounts and expand Usage by account and model after a completed request. Compare the masked identity and calls. Provider quota, subscription charges and reset windows can differ from CLI token counts. Unreported usage is unknown.
4. Try Team workflow on a disposable project. Ask two workers to perform independent checks, then inspect the leader's verification. Check the actual files before accepting changes.

### Open release checks

- Two distinct ChatGPT team logins passed live switching, context continuity and usage separation in the Windows source app. A simulated quota interruption also passed with a live Claude successor. See the [account checks](MODEL_CHECKS_2026-12-14.md#account-switching). Repeat in a clean installed build, test a genuinely free login and verify a second Claude identity. Switching email profiles remains manual.
- The public website timed out during the latest check. GitHub returned HTTP 200 for the older v0.9.1 Windows x64 and Apple silicon assets. The public Windows update manifest returned 404. Preview builds now skip automatic update checks and installation. Confirm the canonical release repository and validate a signed update before general availability.
- Verify a signed installation, shortcut creation, upgrades and uninstall in a clean Windows VM. Verify both macOS architectures on Mac hardware with signatures and notarization. Repeat the dependency checks for the exact signed release.

## Historical baseline · 2 December 2026

The following results describe the earlier build and its dependency audit. The 14 December account and packaging results supersede this baseline.

This audit covers the download page, desktop packaging, first-run setup, provider accounts, orchestration, and dependency checks. The public downloads still serve the earlier 0.9.1 artifacts.

## Public download and updates

- `orchestrator.ahbab.dev` timed out from the test connection. Check production DNS, TLS, and hosting before pointing users at the new page.
- The GitHub Windows x64 `.exe` and Apple silicon `.dmg` for 0.9.1 downloaded in full at 126,870,079 and 134,685,978 bytes. The Windows SHA-512 matched the existing local release manifest and Windows reported `NotSigned`. The Intel `.dmg` and public Windows `latest.yml` returned HTTP 404. The desktop updater also reported that it could not find a published version. Settings now distinguishes an update check failure from an up-to-date result.
- The download page shows the verified availability of existing assets. It labels 0.9.1 as a preview and uses the same application icon as the desktop package. Browser checks covered the mobile download list, its anchor, the actual asset link targets, and the two-column desktop breakpoint. The older interactive prototype loads on a separate route. Initial landing-page JavaScript dropped from about 282 KB to 64 KB gzip.
- The release destination is `MdAhbab/OrchestratorCLI`. The local checkout remote is `MdAhbab/IBMbob`, and the original project link used `Tanzamul-Azad/OrchestratorCLI`. Confirm the canonical public repository before publishing a new version.

## Windows packaging and launch

- Built a branded x64 NSIS setup, blockmap, and update manifest. Extracted the new setup and launched its executable. The local engine reported healthy using bundled Python, and the package created a writable workspace and database in its QA profile. The installer SHA-256 is `4EF97CF67B11C5ABED18E71CCE179BD74BE81B20287A1EB6C29AC5E201684A60`.
- Tested the first-run sequence with a fresh desktop data directory. The packaged UI detected the three existing CLI account sessions. An empty selection led to a functioning workspace with the local engine ready and no agents enabled. A second run saved Codex as the preferred planner and displayed the manual model controls for the three enabled providers. Settings exposes account management after launch.
- Startup testing found two Windows services responding on the same default backend port. The packaged app now takes a system-assigned loopback port and verifies an instance marker and healthy database before opening its window.
- The local build is unsigned. The public-release check rejected that signature status. A signed Setup run, Start Menu and desktop shortcut verification, and uninstall remain open on a separate Windows account or VM. The test machine already has Orchestrator shortcuts.

## macOS packaging and launch

- macOS packages use a `.dmg` for installation and a `.zip` for updates. The build verifies the bundled Python architecture and requires a separate native build for each target. Electron 45 requires macOS 13 or newer. [Electron platform requirements](https://www.electronjs.org/blog/electron-44-0)
- The public release check requires a Developer ID Application signature and a stapled notarization ticket. Signed installation and Gatekeeper checks remain open on Apple silicon and Intel. Only an Apple silicon download was found on the existing public release.

## Accounts, models, and orchestration

- Onboarding lets users select eligible CLI accounts, choose a preferred planner, or finish without an account. The provider settings distinguish CLI account limits from API-key spending caps. Model choice remains available in chat.
- Codex and Antigravity offer eligible free account access. Individual Claude Code subscription access is offered through eligible paid plans. Each provider determines its session identity, eligible models, effort settings, and quota. [Codex plans](https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan), [Antigravity plans](https://antigravity.google/docs/plans), [Claude Code plans](https://support.claude.com/en/articles/11145838-use-claude-code-with-your-pro-max-or-ultra-plan)
- Earlier live checks exercised a Claude quota failure followed by a Codex and Antigravity workflow, with retained context and visible handoffs. The release test suite also covers orchestration behavior. First-run account discovery confirmed CLI sign-in. A separate, genuinely free account run must still verify inference and provider-reported usage.
- Account management uses the provider's own sign-in flow. Storing several provider logins inside the app and switching between them with approval are outside the current implementation. Work can move to another enabled provider when one reaches quota and an eligible agent is available.

## Dependencies and release approval

- The bundled CPython runtime is 3.12.16. The fetch script verifies SHA-256 before extraction, and the package check verifies imports and architecture. The test suite passed all 37 tests under the bundled runtime. `pip check` passed and `pip-audit` found zero known advisories across the 35 bundled Python distributions at test time.
- The application UI and downloader npm audits reported zero known advisories. The desktop production dependency audit reported zero. The complete desktop audit still reported six moderate findings in Electron Builder's build-time dependency chain. Electron was updated to 45.5.0 and Electron Builder to 26.18.0.
- Release approval requires the canonical public domain and feed to serve working links, signed desktop artifacts to pass clean installation and upgrade checks, and live free-account verification. Run the signing checks with `ORCHESTRATOR_PUBLIC_RELEASE=1`. [Packaging guide](../packaging/README.md)
