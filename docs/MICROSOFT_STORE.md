# Microsoft Store submission

Orchestrator coordinates Codex, Claude Code and Antigravity from one Windows project. At least one supported CLI and an applicable provider account are needed to run agent tasks. Onboarding detects sign-ins on this PC, shows masked identities when available and lets the user select which accounts to use. Provider accounts and quotas are managed by the respective providers.

## Package and test

Use the [Windows build prerequisites](../packaging/README.md). Build a local x64 preview with the command below. The preview uses a temporary package identity and cannot be uploaded with that identity.

~~~powershell
npm run dist:store --prefix desktop -- --preview
~~~

The package is written to temp/windows-store-preview. This build is unsigned. Use a disposable Windows profile and a trusted test signature to verify installation, first launch, onboarding with a signed-in CLI, switching profiles, a read-only task and uninstall. Verify that the app uses its writable user-data directory and that Store builds avoid GitHub auto-update.

## Developer registration

Start at [Microsoft Store Developer](https://storedeveloper.microsoft.com/). Sign in with your personal Microsoft account for individual enrollment. Review [account eligibility and verification](https://learn.microsoft.com/en-us/windows/apps/publish/partner-center/open-a-developer-account) before selecting an account type. Complete verification and agreements directly with Microsoft. Do not put identification documents or credentials in this repository.

## Prepare Partner Center

1. Use your verified developer account and reserve the app name in [Partner Center](https://partner.microsoft.com/dashboard).
2. Open **Product identity** and set the environment variables below from the reserved app's identity. Use the exact publisher distinguished name, including the CN= prefix. Choose a four-part package version beginning at 1 and ending in .0.
3. Build the submission package. Upload the resulting x64 MSIX under **Packages**. Microsoft handles the Store signature after certification.

~~~powershell
$env:ORCHESTRATOR_STORE_PACKAGE_NAME = '<Package/Identity/Name>'
$env:ORCHESTRATOR_STORE_PUBLISHER = '<Package/Identity/Publisher>'
$env:ORCHESTRATOR_STORE_PUBLISHER_NAME = '<Publisher display name>'
$env:ORCHESTRATOR_STORE_VERSION = '1.0.0.0'
npm run dist:store --prefix desktop
~~~

## Listing and certification

Use the description at the top of this page to disclose dependencies. Add screenshots of onboarding and an active task, a public privacy policy URL and the [GitHub support page](https://github.com/Tanzamul-Azad/Orchestrator/issues). In the certification notes, explain why the Electron desktop app uses full trust to launch the selected local CLI, how to test with a provider account and how the opt-in dependency setup works. Supply test access through the supported Partner Center process if needed. Review Microsoft's [Store policies](https://learn.microsoft.com/en-us/windows/apps/publish/store-policies) before submission.
