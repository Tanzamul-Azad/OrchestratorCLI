# Windows beta testing

The release targets Windows 10 and 11 on x64. Run the automated suite from the repository root in a test environment with the backend requirements and pytest installed.

```powershell
python -m pytest backend/tests -q
```

The suite covers workflow planning, handoffs, permission checks, account selection and local usage. The release preparation run passed 67 tests.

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
