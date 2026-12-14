AI Orchestrator for Windows | 0.9.2-beta.7 | Public beta · Tanzamul-Azad/OrchestratorCLI

1. Check that Windows is x64. Compare the installer SHA-256 with the checksum from the distributor. This build is unsigned. If Windows blocks setup, wait for a signed build.
2. Run Setup, select a folder, then open AI Orchestrator Beta. Start with a disposable copy of a project.
3. Choose ChatGPT or Claude. Select Install & sign in if prompted, or sign in directly. Google uses the separate Antigravity installer. Codex and Claude setup can download a verified Node.js runtime without a system-wide install. Finish sign-in in your browser. Use Restart sign-in if the page expires. Settings > Providers shows the selected login. Access to models and quotas depends on the provider.
4. Use Instructions once per project for conventions and test commands. Never add secrets. The project instructions and task context are shared with participating providers.
5. Start with Plan only. Use Team workflow when ready for agents to edit files and run commands. Open the status row in chat to compare stages and reported usage. Checks and attempts shows available test results, file metadata changes and retries. Cached input counts toward Codex totals. This is not a bill. Review changes before merging.
6. To add a second ChatGPT or Claude login use Settings > Providers > Add account. If an active login reaches quota, review the proposed account and project. Resume approves that request only. Stop cancels the task. Browser chat requests expire after 90 seconds waiting for approval. Background assignments retain their approval request. Google uses one active CLI login.
7. Updates are manual. Use Windows Installed apps to uninstall. Removing the app does not revoke provider sessions or delete installed CLI tools and the private runtime under your home folder (.ai-clis). Do not share login files, project folders, local databases or logs when reporting issues.

Tester feedback should include Windows version, CLI version, selected model, task mode and steps to reproduce. Redact emails, tokens, file paths and project details.
