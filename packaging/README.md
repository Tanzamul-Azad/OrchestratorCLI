# Orchestrator desktop packaging

## Windows beta

Use Windows x64, Python 3.12, Node.js 22.12 or newer and npm. From the repository root run

```powershell
npm ci --prefix frontend
npm ci --prefix desktop
npm ci --prefix downloader_page
python packaging/fetch_python.py
.\desktop\resources\python\python.exe -I -m pip install --no-compile --only-binary=:all: -r backend/requirements.txt
.\desktop\resources\python\python.exe -I -B -m pip check
npm run dist:beta --prefix desktop
```

A successful run stages the installer, checksum and local website together under `release/1.0.0-rc.4/site`. The default beta script creates an unsigned installer. It never publishes. Keep the signed release checks enabled for stable builds.

The desktop npm configuration omits auto-installed peers. This excludes Squirrel.Windows, which the NSIS and AppX targets do not use. Run `npm audit --prefix desktop --include=peer` to review those additional dependencies before changing installer targets.

The candidate site uses the staged package version, size and SHA-256. The ordinary website build keeps its previously published version, checksum and size until release. Update those values, the public redirect and the public download checks together when promoting a verified build.

## Other packaging targets


Builds the production desktop installers using **electron-builder**. Python
backend source and the built frontend are bundled via `extraResources` — there
is no PyInstaller step.

> The legacy PyInstaller + Inno Setup pipeline (`setup.iss`, `create_dmg.sh`,
> `build_windows.py`, `launcher/`) was removed (audit C-HIGH-02). `build.py` is
> the single source of truth.

## What gets built

| Platform | Target | Artifact |
|----------|--------|----------|
| Windows  | NSIS   | `AI-Orchestrator-Setup-${version}.exe` (Windows 10 or 11 x64) |
| macOS    | DMG + update ZIP | `AI-Orchestrator-${version}-${arch}.dmg`, `.zip` (macOS 13 and later, one architecture per build) |
| Linux    | AppImage + deb | `AI-Orchestrator-${version}-${arch}.AppImage`, `.deb` |

Output lands in `desktop/release/`. Configuration lives in
[`desktop/package.json`](../desktop/package.json) under `build`.

## Quick start

```bash
python packaging/fetch_python.py
python packaging/build.py
```

`build.py` prepares the backend and frontend, installs backend dependencies into the
bundled runtime, and builds the installer without publishing it. Run it on each
target operating system and architecture.

On Windows, a local build without a signing certificate retains the product icon
and version information. Its installer is unsigned.

## Prerequisites

- Node.js 22.12 or newer and npm
- Python 3.12 or newer to prepare the runtime and build
- Native Windows x64, Apple silicon, or Intel Mac build host for each supported target

## Bundled Python

The package check requires the pinned Python build and checks its architecture
and backend imports against the pinned requirements. Run the [packaged checks](../docs/BETA_CHECKS.md#test-an-unpacked-windows-build) on each candidate. The fetch script verifies the release archive with a pinned
SHA-256 digest.

```bash
python packaging/fetch_python.py
python packaging/build.py
```

## Public release verification

Set `ORCHESTRATOR_PUBLIC_RELEASE=1` for a release build. The verification hook
requires valid Authenticode signatures on the Windows installer and app. It
requires a Developer ID Application signature, a stapled notarization ticket, a
DMG, and an update ZIP on macOS.

**macOS** — provide a Developer ID cert (keychain or `CSC_LINK`/`CSC_KEY_PASSWORD`)
and export, then build:

```bash
export APPLE_ID="you@example.com"
export APPLE_APP_SPECIFIC_PASSWORD="abcd-efgh-ijkl-mnop"
export APPLE_TEAM_ID="XXXXXXXXXX"
export ORCHESTRATOR_PUBLIC_RELEASE=1
python packaging/build.py
```

Electron Builder uses the supplied Apple credentials for notarization. The app
uses the [hardened runtime entitlements](../desktop/build/entitlements.mac.plist).

On Windows, configure the publisher’s Authenticode signer in Electron Builder
and set `$env:ORCHESTRATOR_PUBLIC_RELEASE = '1'` before running the build.

Before publishing, install the signed EXE in a clean Windows account and verify
launch, shortcuts, and uninstall. On each Mac architecture, mount the DMG,
copy the app to Applications, and verify first launch with Gatekeeper enabled.
Complete onboarding from a clean profile with and without an eligible CLI
account. Verify a signed update from the previous version preserves the workspace.

## Auto-update

`desktop/src/updater.ts` checks GitHub Releases (`Tanzamul-Azad/OrchestratorCLI`). Use a
new version and publish the installer, matching update manifest, and blockmaps
together. Verify the public release feed, each asset URL, and the public download
page before changing the download links. Keep the macOS `.zip` with the `.dmg`.

## Directory layout

| Path | Purpose |
|------|---------|
| `build.py` | Top-level build orchestration (electron-builder) |
| `fetch_python.py` | Fetch and verify the relocatable Python runtime |
| `backend/build_backend.py` | Creates `backend/venv` from `backend/requirements.txt` |
| `bootstrapper/cli_registry.json` | AI CLI install definitions used by the installer service |
| `windows/README.txt` | Windows installation and troubleshooting guide |
| `version.json` | Release version + minimum requirements |

## Related

- [docs/QUICK_START.md](../docs/QUICK_START.md) — run from source
- [docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md) — system architecture

## Certificate-backed Windows beta

Use a Windows x64 release machine with PowerShell 7 on PATH and a trusted code-signing identity in CurrentUser\\My. Keep the signing key in the approved certificate store or token. Set ORCHESTRATOR_CERT_THUMBPRINT to the publisher certificate's 40-character thumbprint and run npm run dist:beta:signed --prefix desktop from the repository root.

The thumbprint identifies the certificate. The build requires the private key to be accessible, rejects missing or self-issued certificates and verifies timestamped Authenticode signatures against the selected thumbprint on the app and installer. This check uses the build machine's trust store. Verify the publisher on a separate stock Windows installation before distribution. The signed output uses a separate version-signed directory and is never published automatically.

The public beta uses dist:beta. Never replace an uploaded installer in place. Bump the version, recompute the public checksum, and run the first-run test for the new release.
