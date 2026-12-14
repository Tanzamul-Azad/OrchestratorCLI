# Windows beta testing

The release targets Windows 10 and 11 on x64. Run the automated suite from the repository root in a test environment with the backend requirements and pytest installed.

```powershell
python -m pytest backend/tests -q
```

The suite covers workflow planning, handoffs, permission checks, account selection and local usage. The release preparation run passed 61 tests.

## Manual checks for each build

- Compare the installer on GitHub with the locally staged file using SHA-256. Compare the update manifest with the installer using SHA-512.
- Run Setup in an isolated Windows test environment. Check the shortcut, version, startup, embedded backend and app window.
- Open a disposable project. Connect one CLI, choose Plan only and verify no editing job starts. Review the task in Monitor.
- For account tests use accounts you control. Simulate a quota signal and verify that declining a proposed switch never calls the other account. Approve once and check the context and usage of the resumed assignment.

## Scope

An earlier Windows beta exercised sign-in with existing CLI sessions and a simulated quota interruption followed by a real approved account handoff. That test did not measure provider billing. Model eligibility and quota depend on the provider.

This installer is unsigned. A clean-machine install, a signed upgrade and uninstall on a fresh Windows VM still need independent verification. Report issues without credentials, project content or private paths.
